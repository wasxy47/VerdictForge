/**
 * VerdictForge constraint compiler
 * ================================
 *
 * Reads one Jira issue and the evidence around it, and turns that evidence into
 * a list of "constraints": small statements that can be checked, each tied to
 * the exact source text it came from.
 *
 * Evidence sources:
 *   1. The issue description: the items under an "Acceptance criteria" heading.
 *   2. Issue comments: only lines that start with "AC:", "Constraint:" or "Decision:".
 *   3. Linked Jira issues: an "is blocked by" link becomes a dependency constraint.
 *   4. Linked Confluence pages (Jira remote links): ADF decision items in the
 *      DECIDED state, and lines that start with "Decision:".
 *
 * Design rules (these are deliberate, do not relax them):
 *   - Deterministic only. Everything is regex or ADF structure. No LLM calls.
 *   - The compiler only collects evidence. Every constraint it returns has
 *     status "Unverified". Deciding a verdict is the job of the tools in tools.js.
 *   - Missing or unreadable evidence is never silently dropped. It is recorded
 *     in `gaps`, and the tools must treat a gap as Unverified, never as a pass.
 *   - Secrets are masked in every statement and excerpt the compiler returns.
 *     Only `sources[].rawText` is left unmasked, because the secret scanner
 *     needs the original text. rawText must never be shown to a user.
 *
 * Return shape of compileConstraints(issueKey):
 *   {
 *     issueKey, compilerVersion, compiledAt,
 *     issue:       { key, summary, status, updated } or null if it could not be read,
 *     error:       null, or { status, message } when the issue itself could not be read,
 *     fingerprint: content-based sha256 of every verdict input (see computeFingerprint),
 *     sources:     [{ type, ref, title, version, rawText, ...type-specific fields }],
 *     constraints: [{ id, kind, statement, assertion, source, status, observed? }],
 *     gaps:        [{ area, code, ref, reason, httpStatus, error }]
 *   }
 */
import api, { route } from '@forge/api';
import { createHash } from 'node:crypto';

// Bump this when the extraction rules change, so stored results can be told apart.
export const COMPILER_VERSION = '2';

// Upper bound on Confluence pages fetched per run, to keep each run fast and
// within Forge invocation limits. Extra pages are reported as a gap.
const MAX_CONFLUENCE_PAGES = 5;

// Error bodies from failed requests are kept (for diagnosis) but truncated.
const MAX_ERROR_TEXT = 300;

// ---------------------------------------------------------------------------
// Secret detection and masking (shared with tools.js)
// ---------------------------------------------------------------------------

// Patterns for credentials that should never appear in a Jira issue.
export const SECRET_PATTERNS = [
  { name: 'OpenAI-style API key', re: /sk-[A-Za-z0-9]{16,}/ },
  { name: 'GitHub token', re: /ghp_[A-Za-z0-9]{20,}/ },
  { name: 'AWS access key id', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'Generic secret assignment', re: /(api[_-]?key|secret|token|password)\s*[:=]\s*[^\s]{8,}/i },
];

/**
 * Returns one hit per pattern that matches, with the value masked
 * (first 4 characters followed by ***). The raw secret is never returned.
 */
export function scanSecrets(text) {
  const hits = [];
  for (const p of SECRET_PATTERNS) {
    const m = text.match(p.re);
    if (m) {
      hits.push({ type: p.name, masked: m[0].slice(0, 4) + '***' });
    }
  }
  return hits;
}

/**
 * Replaces every secret-looking value in `text` with its masked form.
 * Used on every statement and excerpt before it leaves the compiler.
 */
export function maskSecrets(text) {
  let out = String(text || '');
  for (const p of SECRET_PATTERNS) {
    // The shared patterns are not global; build a global copy so that
    // replace() masks every occurrence, not just the first.
    const flags = p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g';
    out = out.replace(new RegExp(p.re.source, flags), (m) => m.slice(0, 4) + '***');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/*
 * Why asApp() and not asUser() for the MCP tools:
 * The rovo:mcp tools are called by external MCP clients that do not always
 * carry a user context that Jira or Confluence accepts, and asUser() calls can
 * fail with 403 there. asApp() is the path that has been verified live. The
 * tradeoff is that the app's own permissions apply, not the caller's, so a
 * caller may see summaries of issues or pages they could not open themselves.
 *
 * The issue panel always has a real signed-in user, so it compiles with
 * { as: 'user' }. Then Jira and Confluence enforce that user's permissions and
 * the panel never shows decision text the viewer is not allowed to read. A
 * page the user cannot open simply becomes an Unverified gap.
 */
function requestersFor(mode) {
  const actor = () => (mode === 'user' ? api.asUser() : api.asApp());
  return {
    jira: (r) => actor().requestJira(r),
    confluence: (r) => actor().requestConfluence(r),
  };
}

function truncate(text) {
  const s = String(text || '');
  return s.length > MAX_ERROR_TEXT ? s.slice(0, MAX_ERROR_TEXT) + '...' : s;
}

/**
 * Runs one request and never throws. Returns either
 *   { ok: true, status, data }               on success, or
 *   { ok: false, status, errorText }         on an HTTP error or network failure.
 * This keeps every caller simple: a failure becomes a gap, not a crash.
 */
async function safeRequest(requester, routeValue) {
  try {
    const res = await requester(routeValue);
    if (!res.ok) {
      let body = '';
      try {
        body = await res.text();
      } catch (e) {
        body = '';
      }
      return { ok: false, status: res.status, errorText: maskSecrets(truncate(body)) };
    }
    return { ok: true, status: res.status, data: await res.json() };
  } catch (err) {
    return { ok: false, status: null, errorText: maskSecrets(truncate(err && err.message ? err.message : err)) };
  }
}

// ---------------------------------------------------------------------------
// ADF (Atlassian Document Format) helpers
// ---------------------------------------------------------------------------

// ADF nodes that hold text directly. Everything else (lists, tables, panels,
// the doc root) is a container that we walk through.
const LEAF_BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'decisionItem', 'taskItem']);

/** Joins the text inside one leaf block. hardBreak becomes a newline. */
function inlineText(node) {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const attrs = node.attrs || {};
  switch (node.type) {
    case 'text':
      return node.text || '';
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'status':
      return attrs.text || '';
    case 'inlineCard':
      return attrs.url || '';
    default:
      return Array.isArray(node.content) ? node.content.map(inlineText).join('') : '';
  }
}

/**
 * Flattens an ADF document into an ordered list of non-empty lines:
 *   [{ text, blockType, inList, state }]
 * blockType is the leaf block it came from (e.g. "heading"), inList is true for
 * lines inside a bullet or numbered list, and state is set for decision items.
 */
export function adfLines(adf) {
  const lines = [];
  const walk = (node, inList) => {
    if (!node || typeof node !== 'object') {
      return;
    }
    if (LEAF_BLOCKS.has(node.type)) {
      const state = node.attrs ? node.attrs.state : undefined;
      for (const raw of inlineText(node).split('\n')) {
        const text = raw.trim();
        if (text) {
          lines.push({ text, blockType: node.type, inList, state });
        }
      }
      return;
    }
    const childInList = inList || node.type === 'listItem';
    if (Array.isArray(node.content)) {
      node.content.forEach((child) => walk(child, childInList));
    }
  };
  walk(adf, false);
  return lines;
}

// ---------------------------------------------------------------------------
// Extraction rules
// ---------------------------------------------------------------------------

// A line that opens the acceptance criteria section, e.g. "Acceptance Criteria",
// "Acceptance criteria:" or "Acceptance criteria: the export finishes in 5s".
// Group 1 holds any criterion written on the same line after the colon.
const AC_HEADING_RE = /^(?:#+\s*)?acceptance criteria\b[^:]*?(?::\s*(.*))?$/i;

// A short "Label:" line (e.g. "Notes:") ends the section, as does any heading.
const SECTION_LABEL_RE = /^[A-Za-z][A-Za-z ]{2,40}:$/;

// Leading bullet markers typed as plain text: "-", "*", "•", "1.", "1)", "[ ]", "[x]".
const BULLET_RE = /^(?:[-*\u2022]|\d+[.)]|\[[ xX]?\])\s+/;

// Approved comment markers. The prefix decides the kind of constraint.
const COMMENT_MARKER_RE = /^(AC|Constraint|Decision)\s*:\s*(.+)$/i;

// "Decision: ..." lines on Confluence pages (outside native decision items).
const DECISION_LINE_RE = /^Decision\s*:\s*(.+)$/i;

function stripBullet(text) {
  return text.replace(BULLET_RE, '').trim();
}

/**
 * Finds the acceptance criteria section in description lines.
 * Returns { found, items: [{ excerpt, statement }] }.
 */
function extractAcceptanceCriteria(lines) {
  const start = lines.findIndex((l) => AC_HEADING_RE.test(l.text));
  if (start === -1) {
    return { found: false, items: [] };
  }
  const items = [];
  const sameLine = (lines[start].text.match(AC_HEADING_RE)[1] || '').trim();
  if (sameLine) {
    items.push({ excerpt: lines[start].text, statement: sameLine });
  }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.blockType === 'heading' || SECTION_LABEL_RE.test(line.text)) {
      break;
    }
    const statement = stripBullet(line.text);
    if (statement) {
      items.push({ excerpt: line.text, statement });
    }
  }
  return { found: true, items };
}

// ---------------------------------------------------------------------------
// Assertion grammar
// ---------------------------------------------------------------------------
// Turns a statement into a machine-comparable { key, op, value, unit } when it
// matches one of two small, explicit forms. Anything else gets assertion: null
// and is never compared, so free text can never produce a false conflict.
//
//   Form 1: "<key> must|shall be <value>"
//   Form 2: "<key>: <value>" or "<key> = <value>"
//
// A numeric <value> is read left to right:
//   [operator phrase] <first number> [unit word] [trailing prose, ignored]
// e.g. "3 attempts before giving up"  -> = 3 attempt
//      "at most 30 seconds"           -> <= 30 s
//      "3 attempts or more"           -> >= 3 attempt
//
// Trailing prose is ignored EXCEPT when it would change the meaning of the
// number. These cases return null (not comparable) instead of guessing:
//   - ranges:     "3-5 attempts", "3 to 5 attempts"
//   - rates:      "3 per minute", "3 attempts/hour"
//   - negations:  "3 attempts is not allowed", "never 3"
//   - unknown words before the number: "we allow 3 attempts"
//
// A non-numeric value (Form 2 only) is compared as a string only when it is a
// short name of at most 3 words, e.g. "Database: Postgres". Longer prose is
// not comparable, because "Postgres for all services" vs "Postgres" is not a
// real conflict.

// Operator phrases allowed directly before the number. Order matters: longer
// and two-character operators are tried before their prefixes ("<=" before "<").
const OPERATOR_PREFIXES = [
  { re: /^(?:at most|no more than|up to|a maximum of|maximum of|maximum|max\.?|<=|\u2264)\s*/i, op: '<=' },
  { re: /^(?:at least|no less than|no fewer than|a minimum of|minimum of|minimum|min\.?|>=|\u2265)\s*/i, op: '>=' },
  { re: /^(?:less than|fewer than|under|below|<)\s*/i, op: '<' },
  { re: /^(?:more than|greater than|over|above|>)\s*/i, op: '>' },
  { re: /^(?:exactly|=)\s*/i, op: '=' },
];

// Trailing modifiers that turn "= n" into a bound, e.g. "3 attempts or more".
const TRAILING_AT_LEAST_RE = /^(?:or|and)\s+(?:more|greater|higher|above|over|longer)\b/i;
const TRAILING_AT_MOST_RE = /^(?:or|and)\s+(?:less|fewer|lower|below|under|shorter)\b/i;

// The first number: "1,000", "3", "2.5", "-1".
const NUMBER_RE = /^(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)/;

// A range right after the first number makes the value ambiguous.
const RANGE_RE = /^\s*(?:-|\u2013|\u2014|to|and|or)\s*-?\d/i;

// "per" or "/" right after the number or unit means a rate.
const RATE_RE = /^\s*(?:per\b|\/)/i;

// Words that negate the statement anywhere in the trailing prose.
const NEGATION_RE = /\b(?:not|never|no longer|isn't|aren't|cannot|can't|unless|except)\b/i;

// The word after the number is the unit, unless it is one of these filler
// words ("3 before giving up" has no unit).
const UNIT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'so', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by',
  'before', 'after', 'until', 'if', 'when', 'then', 'is', 'are', 'was', 'be', 'per',
]);

// Unit spellings mapped to one canonical form. Units are never converted
// (5 min is not compared with 300 s); different units mean "not comparable".
const UNIT_ALIASES = {
  ms: 'ms', msec: 'ms', msecs: 'ms', millisecond: 'ms', milliseconds: 'ms',
  s: 's', sec: 's', secs: 's', second: 's', seconds: 's',
  m: 'min', min: 'min', mins: 'min', minute: 'min', minutes: 'min',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd',
  '%': '%', percent: '%', pct: '%',
};

const MUST_BE_RE = /^(?:the\s+)?(.{1,60}?)\s+(?:must|shall)\s+be\s+(.+)$/i;
const KEY_VALUE_RE = /^([A-Za-z][A-Za-z0-9 _.-]{0,39}?)\s*[:=]\s*(.+)$/;
// A short name: 1 to 3 words, starting with a letter. A value that starts with
// a digit but failed numeric parsing (e.g. a range "3-5 attempts") is never
// treated as a string, so it stays not comparable.
const SHORT_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*(?: [A-Za-z0-9][A-Za-z0-9._-]*){0,2}$/;

function normalizeKey(key) {
  return key.toLowerCase().replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
}

/**
 * Lower-cases a unit, applies known aliases, then folds plurals to singular
 * so "attempt" and "attempts" (or "retry" and "retries") compare as equal.
 */
export function normalizeUnit(unit) {
  if (!unit) {
    return null;
  }
  const u = unit.toLowerCase();
  if (UNIT_ALIASES[u]) {
    return UNIT_ALIASES[u];
  }
  if (u.length > 4 && u.endsWith('ies')) {
    return u.slice(0, -3) + 'y';
  }
  if (u.length > 4 && /(?:ses|xes|ches|shes)$/.test(u)) {
    return u.slice(0, -2);
  }
  if (u.length > 3 && u.endsWith('s') && !u.endsWith('ss')) {
    return u.slice(0, -1);
  }
  return u;
}

/**
 * Parses a numeric value such as "at most 3 attempts before giving up".
 * Returns { op, value, unit } or null when the text is not a clean number.
 */
function parseNumericValue(rawValue) {
  let rest = rawValue.trim();

  // 1. Optional operator phrase. Anything else before the number is unknown
  //    prose, which is not comparable (rest must start with the number).
  let op = '=';
  for (const prefix of OPERATOR_PREFIXES) {
    const m = rest.match(prefix.re);
    if (m) {
      op = prefix.op;
      rest = rest.slice(m[0].length);
      break;
    }
  }

  // 2. The first number.
  const num = rest.match(NUMBER_RE);
  if (!num) {
    return null;
  }
  const value = Number(num[1].replace(/,/g, ''));
  rest = rest.slice(num[0].length);
  if (!Number.isFinite(value) || RANGE_RE.test(rest) || RATE_RE.test(rest)) {
    return null;
  }

  // "3+ attempts" means at least 3.
  if (rest.startsWith('+')) {
    if (op !== '=') {
      return null;
    }
    op = '>=';
    rest = rest.slice(1);
  }

  // 3. The unit: "%" or the next word, unless it is a filler word.
  let unit = null;
  const unitMatch = rest.match(/^\s*(%|[A-Za-z]+)/);
  if (unitMatch && !UNIT_STOP_WORDS.has(unitMatch[1].toLowerCase())) {
    unit = normalizeUnit(unitMatch[1]);
    rest = rest.slice(unitMatch[0].length);
  }
  if (RATE_RE.test(rest)) {
    return null;
  }

  // 4. Trailing prose is ignored, unless it negates or bounds the number.
  const trailing = rest.replace(/^[\s,.;:)]+/, '');
  if (NEGATION_RE.test(trailing)) {
    return null;
  }
  if (TRAILING_AT_LEAST_RE.test(trailing) || TRAILING_AT_MOST_RE.test(trailing)) {
    if (op !== '=') {
      return null; // "at most 3 or more" contradicts itself
    }
    op = TRAILING_AT_LEAST_RE.test(trailing) ? '>=' : '<=';
  }

  return { op, value, unit };
}

export function parseAssertion(statement) {
  const text = String(statement || '').trim();

  // Form 1: "<key> must|shall be <value>". Only numeric values are accepted.
  const must = text.match(MUST_BE_RE);
  if (must && !NEGATION_RE.test(must[1])) {
    const parsed = parseNumericValue(must[2]);
    if (parsed) {
      return { key: normalizeKey(must[1]), ...parsed, valueType: 'number' };
    }
  }

  // Form 2: "<key>: <value>" or "<key> = <value>".
  const kv = text.match(KEY_VALUE_RE);
  if (kv && !kv[2].startsWith('//')) {
    const key = normalizeKey(kv[1]);
    const parsed = parseNumericValue(kv[2]);
    if (parsed) {
      return { key, ...parsed, valueType: 'number' };
    }
    // Only a short name is compared as a string; prose is not comparable.
    const rawValue = kv[2].trim().replace(/\.$/, '');
    if (SHORT_NAME_RE.test(rawValue) && !NEGATION_RE.test(rawValue)) {
      return { key, op: '=', value: rawValue.toLowerCase(), unit: null, valueType: 'string' };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Confluence page link parsing
// ---------------------------------------------------------------------------

function isConfluenceLink(link) {
  return Boolean(
    (link.application && link.application.type === 'com.atlassian.confluence') ||
      (link.object && link.object.url && link.object.url.includes('/wiki/'))
  );
}

/** Pulls a numeric page id from a remote link, or returns null. */
function confluencePageId(link) {
  const candidates = [link.globalId || '', (link.object && link.object.url) || ''];
  for (const c of candidates) {
    const m = c.match(/[?&]pageId=(\d+)/) || c.match(/\/pages\/(\d+)/);
    if (m) {
      return m[1];
    }
  }
  return null;
}

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

// Jira keys look like ABC-123. Rejecting anything else up front keeps junk
// input from becoming an API call.
const ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/**
 * @param {string} issueKey  Jira issue key, e.g. "FT-2".
 * @param {object} [options]
 * @param {'app'|'user'} [options.as='app']  Whose permissions to use for every
 *   fetch. MCP tools use 'app'; the issue panel uses 'user' (see requestersFor).
 */
export async function compileConstraints(issueKey, options = {}) {
  const { jira, confluence } = requestersFor(options.as === 'user' ? 'user' : 'app');
  const result = {
    issueKey,
    compilerVersion: COMPILER_VERSION,
    compiledAt: new Date().toISOString(),
    issue: null,
    error: null,
    fingerprint: null,
    sources: [],
    constraints: [],
    gaps: [],
  };

  // Small helpers that add to the result, so every entry has the same shape.
  const addGap = (area, code, reason, extra = {}) => {
    result.gaps.push({ area, code, reason, ref: extra.ref || null, httpStatus: extra.httpStatus || null, error: extra.error || null });
  };
  const addConstraint = (id, kind, statement, excerpt, source, observed) => {
    const masked = maskSecrets(statement);
    const constraint = {
      id,
      kind,
      statement: masked,
      assertion: kind === 'dependency' ? null : parseAssertion(masked),
      source: { ...source, excerpt: maskSecrets(excerpt) },
      status: 'Unverified',
    };
    if (observed) {
      constraint.observed = observed;
    }
    result.constraints.push(constraint);
  };

  if (typeof issueKey !== 'string' || !ISSUE_KEY_RE.test(issueKey.trim())) {
    result.error = { status: null, message: `"${issueKey}" is not a valid Jira issue key.` };
    return result;
  }
  const key = issueKey.trim();

  // ---- 1. The issue itself ------------------------------------------------
  const issueRes = await safeRequest(
    jira,
    route`/rest/api/3/issue/${key}?fields=summary,status,description,issuelinks,comment,updated`
  );
  if (!issueRes.ok) {
    result.error = { status: issueRes.status, message: issueRes.errorText };
    return result;
  }
  const fields = issueRes.data.fields || {};
  const issueKeyFromJira = issueRes.data.key || key;
  result.issue = {
    key: issueKeyFromJira,
    summary: fields.summary,
    status: fields.status ? fields.status.name : 'unknown',
    updated: fields.updated || null,
  };

  // ---- 2. Description: acceptance criteria -------------------------------
  const descLines = adfLines(fields.description);
  const descSource = {
    type: 'jira-description',
    ref: issueKeyFromJira,
    title: fields.summary || null,
    version: `issue:${issueKeyFromJira}@updated=${fields.updated || 'unknown'}`,
  };
  result.sources.push({ ...descSource, rawText: descLines.map((l) => l.text).join('\n') });

  if (descLines.length === 0) {
    addGap('requirements', 'no-description', 'the issue has no description.', { ref: issueKeyFromJira });
  } else {
    const ac = extractAcceptanceCriteria(descLines);
    if (!ac.found) {
      addGap('requirements', 'no-ac-section', 'no acceptance criteria section found in the description.', { ref: issueKeyFromJira });
    } else if (ac.items.length === 0) {
      addGap('requirements', 'empty-ac-section', 'acceptance criteria section is present but lists no criteria.', { ref: issueKeyFromJira });
    }
    ac.items.forEach((item, i) => {
      addConstraint(`${issueKeyFromJira}:desc#ac-${i + 1}`, 'acceptance-criterion', item.statement, item.excerpt, descSource);
    });
  }

  // ---- 3. Comments with approved markers ---------------------------------
  const commentField = fields.comment || {};
  const comments = Array.isArray(commentField.comments) ? commentField.comments : [];
  if (typeof commentField.total === 'number' && commentField.total > comments.length) {
    addGap(
      'comments',
      'comments-truncated',
      `only ${comments.length} of ${commentField.total} comments were read, so markers in the rest were not checked.`,
      { ref: issueKeyFromJira }
    );
  }
  for (const comment of comments) {
    const lines = adfLines(comment.body);
    const source = {
      type: 'jira-comment',
      ref: `${issueKeyFromJira}#comment-${comment.id}`,
      title: null,
      version: `comment:${comment.id}@updated=${comment.updated || 'unknown'}`,
    };
    result.sources.push({ ...source, rawText: lines.map((l) => l.text).join('\n') });

    let n = 0;
    for (const line of lines) {
      const m = stripBullet(line.text).match(COMMENT_MARKER_RE);
      if (!m) {
        continue;
      }
      n += 1;
      const kind = m[1].toLowerCase() === 'decision' ? 'decision' : 'acceptance-criterion';
      addConstraint(`${issueKeyFromJira}:comment-${comment.id}#${n}`, kind, m[2].trim(), line.text, source);
    }
  }

  // ---- 4. Linked Jira issues ----------------------------------------------
  for (const link of fields.issuelinks || []) {
    const linkType = link.type || {};
    const pairs = [
      { other: link.inwardIssue, phrase: linkType.inward, isBlocker: linkType.inward === 'is blocked by' },
      { other: link.outwardIssue, phrase: linkType.outward, isBlocker: false },
    ];
    for (const { other, phrase, isBlocker } of pairs) {
      if (!other) {
        continue;
      }
      const otherFields = other.fields || {};
      const status = otherFields.status || {};
      const statusName = status.name || 'unknown';
      const source = {
        type: 'jira-issue-link',
        ref: other.key,
        title: otherFields.summary || null,
        // The issuelinks payload has no "updated" field, so the status is the marker.
        version: `issue:${other.key}@status=${statusName}`,
      };
      result.sources.push({ ...source, rawText: '', linkPhrase: phrase || '', statusName, statusCategoryKey: status.statusCategory ? status.statusCategory.key : null });

      if (isBlocker) {
        addConstraint(
          `${issueKeyFromJira}:link#${other.key}`,
          'dependency',
          `${other.key} must be Done`,
          `${phrase} ${other.key} "${otherFields.summary || ''}"`,
          source,
          {
            statusName,
            // Unknown category is treated as not done by the tools (fail safe).
            statusCategoryKey: status.statusCategory ? status.statusCategory.key : null,
            summary: maskSecrets(otherFields.summary || ''),
          }
        );
      }
    }
  }

  // ---- 5. Linked Confluence decision pages -------------------------------
  const remoteRes = await safeRequest(jira, route`/rest/api/3/issue/${issueKeyFromJira}/remotelink`);
  if (!remoteRes.ok) {
    addGap('decisions', 'remotelinks-unreadable', 'the remote links of the issue could not be read.', {
      ref: issueKeyFromJira,
      httpStatus: remoteRes.status,
      error: remoteRes.errorText,
    });
  } else {
    const pageLinks = (Array.isArray(remoteRes.data) ? remoteRes.data : []).filter(isConfluenceLink);
    if (pageLinks.length === 0) {
      addGap('decisions', 'no-decision-pages', 'no Confluence decision pages are linked to this issue.', { ref: issueKeyFromJira });
    }
    if (pageLinks.length > MAX_CONFLUENCE_PAGES) {
      addGap(
        'decisions',
        'page-limit',
        `${pageLinks.length - MAX_CONFLUENCE_PAGES} linked page(s) were not read (limit is ${MAX_CONFLUENCE_PAGES} per run).`,
        { ref: issueKeyFromJira }
      );
    }

    // Fetch pages in parallel. Promise.all keeps the original order, so the
    // output stays deterministic.
    const pageResults = await Promise.all(
      pageLinks.slice(0, MAX_CONFLUENCE_PAGES).map(async (link) => {
        const url = (link.object && link.object.url) || null;
        const pageId = confluencePageId(link);
        if (!pageId) {
          return { link, url, pageId: null, res: null };
        }
        const res = await safeRequest(confluence, route`/wiki/api/v2/pages/${pageId}?body-format=atlas_doc_format`);
        return { link, url, pageId, res };
      })
    );

    for (const { link, url, pageId, res } of pageResults) {
      const linkTitle = (link.object && link.object.title) || url || 'untitled link';
      const ref = url || `confluence-page-${pageId}`;
      if (!pageId) {
        addGap('decisions', 'page-id-unknown', `could not find a page id in the link "${linkTitle}".`, { ref });
        continue;
      }
      if (!res.ok) {
        addGap('decisions', 'page-unreadable', `the linked page "${linkTitle}" could not be read.`, {
          ref,
          httpStatus: res.status,
          error: res.errorText,
        });
        continue;
      }

      // Guard against a link that points at a different Atlassian site. The
      // page id would then refer to some other page on this site.
      const base = res.data._links && res.data._links.base;
      if (base && url && hostOf(base) && hostOf(url) && hostOf(base) !== hostOf(url)) {
        addGap('decisions', 'page-other-site', `the linked page "${linkTitle}" is on another site (${hostOf(url)}).`, { ref });
        continue;
      }

      let doc = null;
      try {
        const body = res.data.body && res.data.body.atlas_doc_format;
        doc = body && body.value ? JSON.parse(body.value) : null;
      } catch (e) {
        doc = null;
      }
      if (!doc) {
        addGap('decisions', 'page-body-unparseable', `the body of the linked page "${linkTitle}" could not be parsed.`, { ref });
        continue;
      }

      const title = res.data.title || linkTitle;
      const versionNumber = res.data.version ? res.data.version.number : 'unknown';
      const source = { type: 'confluence-page', ref, title, version: `confluence:${pageId}@v${versionNumber}` };
      const lines = adfLines(doc);
      result.sources.push({ ...source, rawText: lines.map((l) => l.text).join('\n'), pageId, versionNumber });

      let n = 0;
      for (const line of lines) {
        let statement = null;
        if (line.blockType === 'decisionItem') {
          // Native decision items only count once they are marked DECIDED.
          statement = line.state === 'DECIDED' ? line.text : null;
        } else {
          const m = stripBullet(line.text).match(DECISION_LINE_RE);
          statement = m ? m[1].trim() : null;
        }
        if (statement) {
          n += 1;
          addConstraint(`confluence-${pageId}#decision-${n}`, 'decision', statement, line.text, source);
        }
      }
      if (n === 0) {
        addGap('decisions', 'page-no-decisions', `the linked page "${title}" has no decided decisions.`, { ref });
      }
    }
  }

  // ---- 6. Fingerprint -------------------------------------------------------
  // A content-based hash of every input that can change a verdict. It is
  // compared with the fingerprint stored by analyze_change to detect STALE
  // verifications. See computeFingerprint() for exactly what goes in.
  result.fingerprint = computeFingerprint(result.sources, result.gaps);

  return result;
}

function sha256(text) {
  return createHash('sha256').update(String(text || '')).digest('hex');
}

/**
 * Content-based fingerprint (sha256 of a sorted, canonical list of parts):
 *   - the compiler version, so an extraction-rule change makes old records STALE
 *   - the description: sha256 of its text
 *   - each comment: its id plus sha256 of its text
 *   - each linked issue: link phrase, key, status name and status category
 *   - each Confluence page: page id and version number
 *   - each gap: code, ref and HTTP status (not the error text, which can vary)
 *
 * Jira's "updated" timestamp is deliberately NOT used: it changes on unrelated
 * edits (assignee, labels) and possibly when the app writes its own issue
 * property, which would make every record STALE immediately.
 *
 * Only hashes of text are included, never the text itself, so the fingerprint
 * that gets stored in the issue property cannot leak a secret.
 */
function computeFingerprint(sources, gaps) {
  const parts = [`compiler:${COMPILER_VERSION}`];
  for (const s of sources) {
    switch (s.type) {
      case 'jira-description':
        parts.push(`description:${s.ref}:${sha256(s.rawText)}`);
        break;
      case 'jira-comment':
        parts.push(`comment:${s.ref}:${sha256(s.rawText)}`);
        break;
      case 'jira-issue-link':
        parts.push(`link:${s.linkPhrase}:${s.ref}:${s.statusName}:${s.statusCategoryKey}`);
        break;
      case 'confluence-page':
        parts.push(`page:${s.pageId}:v${s.versionNumber}`);
        break;
      default:
        parts.push(`source:${s.type}:${s.ref}:${s.version}`);
    }
  }
  for (const g of gaps) {
    parts.push(`gap:${g.code}:${g.ref || ''}:${g.httpStatus || ''}`);
  }
  return sha256(parts.sort().join('\n'));
}
