/**
 * VerdictForge evaluator
 * ======================
 *
 * Shared by the MCP tools (src/tools.js) and the issue panel resolver
 * (src/index.js). It turns the compiler output into:
 *   - a verdict: READY, AT RISK or CONFLICT
 *   - structured findings: { status, rule, message, summary, sources }
 * and it reads and writes the verification log (the "verdictforge" issue property).
 *
 * The MCP tools print each finding as "[status] rule: message". That text is
 * the public MCP contract and must not change, so `message` holds exactly the
 * text the tools printed before this module existed. `summary` is an optional
 * shorter wording for the panel (used where `message` repeats the sources,
 * which the panel shows as links instead).
 *
 * Honesty rules (do not relax):
 *   - Deterministic only. No LLM calls.
 *   - Missing or unreadable evidence is Unverified and never a pass. READY is
 *     only possible when every finding is Verified.
 *   - Only masked text leaves this module. The verification log stores only
 *     verdict, timestamp, fingerprint, caller and history.
 */
import api, { route } from '@forge/api';
import { scanSecrets, maskSecrets } from './compiler';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** True if the compiler reported a gap with this code. */
export function hasGap(compiled, code) {
  return compiled.gaps.some((g) => g.code === code);
}

/** "source-type ref, version" label used in MCP text for a constraint's origin. */
export function sourceLabel(constraint) {
  const s = constraint.source;
  return `${s.type} ${s.ref}, ${s.version}`;
}

/** Gap text including the HTTP status and error body when there is one. */
export function gapText(gap) {
  const extra = [];
  if (gap.httpStatus) {
    extra.push(`HTTP ${gap.httpStatus}`);
  }
  if (gap.error) {
    extra.push(gap.error);
  }
  return extra.length > 0 ? `${gap.reason} (${extra.join(': ')})` : gap.reason;
}

// ---------------------------------------------------------------------------
// Evidence references for the panel: { label, href }
// href is either a site-relative Jira path ("/browse/FT-2") or an absolute
// Confluence URL. The panel opens them with router.open().
// ---------------------------------------------------------------------------

function issueRef(key, label) {
  return { label: label || key, href: `/browse/${encodeURIComponent(key)}` };
}

/** Evidence reference for the source a constraint came from. */
function constraintRef(constraint) {
  const s = constraint.source;
  switch (s.type) {
    case 'confluence-page':
      // Label with the version marker (e.g. confluence:1998849@v1), link to the page.
      return { label: s.version, href: s.ref };
    case 'jira-comment': {
      // ref looks like "FT-2#comment-10010".
      const [key, comment] = s.ref.split('#comment-');
      return {
        label: s.ref,
        href: `/browse/${encodeURIComponent(key)}?focusedCommentId=${encodeURIComponent(comment || '')}`,
      };
    }
    case 'jira-description':
      return issueRef(s.ref, `${s.ref} description`);
    default:
      return issueRef(s.ref);
  }
}

/** Evidence reference for a gap (a page URL or an issue key). */
function gapRef(gap) {
  if (!gap.ref) {
    return null;
  }
  return /^https?:\/\//i.test(gap.ref) ? { label: gap.ref, href: gap.ref } : issueRef(gap.ref);
}

/** Removes duplicate references (same href), keeping the first. */
function uniqueRefs(refs) {
  const seen = new Set();
  return refs.filter((r) => {
    if (!r || seen.has(r.href)) {
      return false;
    }
    seen.add(r.href);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Assertion comparison
// ---------------------------------------------------------------------------
// Two assertions are compared only when they have the same key and the same
// value type (and, for numbers, the same unit). Anything else is "not
// comparable" and is never reported as a conflict or as a pass.

/** Converts a numeric assertion into an interval { lo, loIn, hi, hiIn }. */
function toInterval(a) {
  switch (a.op) {
    case '=':
      return { lo: a.value, loIn: true, hi: a.value, hiIn: true };
    case '<=':
      return { lo: -Infinity, loIn: false, hi: a.value, hiIn: true };
    case '<':
      return { lo: -Infinity, loIn: false, hi: a.value, hiIn: false };
    case '>=':
      return { lo: a.value, loIn: true, hi: Infinity, hiIn: false };
    case '>':
      return { lo: a.value, loIn: false, hi: Infinity, hiIn: false };
    default:
      return null;
  }
}

/** True when no value can satisfy both intervals. */
function intervalsDisjoint(x, y) {
  let lo;
  let loIn;
  if (x.lo !== y.lo) {
    ({ lo, loIn } = x.lo > y.lo ? x : y);
  } else {
    lo = x.lo;
    loIn = x.loIn && y.loIn;
  }
  let hi;
  let hiIn;
  if (x.hi !== y.hi) {
    ({ hi, hiIn } = x.hi < y.hi ? x : y);
  } else {
    hi = x.hi;
    hiIn = x.hiIn && y.hiIn;
  }
  return lo > hi || (lo === hi && !(loIn && hiIn));
}

/** Returns { comparable, conflict } for two assertions. */
function compareAssertions(a, b) {
  if (!a || !b || a.key !== b.key || a.valueType !== b.valueType) {
    return { comparable: false, conflict: false };
  }
  if (a.valueType === 'number') {
    const x = toInterval(a);
    const y = toInterval(b);
    if (a.unit !== b.unit || !x || !y) {
      return { comparable: false, conflict: false };
    }
    return { comparable: true, conflict: intervalsDisjoint(x, y) };
  }
  // Strings are compared only as exact "key: value" statements.
  if (a.op !== '=' || b.op !== '=') {
    return { comparable: false, conflict: false };
  }
  return { comparable: true, conflict: a.value !== b.value };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/**
 * Compares every decision with every other constraint from a different source.
 * Returns { state: 'Conflict' | 'Unverified' | 'Verified', summary, conflicts,
 *           comparedPairs, decisions, pages, gaps }.
 */
export function assessDecisions(compiled) {
  const decisions = compiled.constraints.filter((c) => c.kind === 'decision');
  const others = compiled.constraints.filter((c) => c.kind !== 'dependency');
  const pages = compiled.sources.filter((s) => s.type === 'confluence-page');
  const gaps = compiled.gaps.filter((g) => g.area === 'decisions');

  const conflicts = [];
  const seenPairs = new Set();
  let comparedPairs = 0;
  for (const d of decisions) {
    for (const o of others) {
      if (o.id === d.id || o.source.version === d.source.version) {
        continue;
      }
      // Avoid counting decision-vs-decision pairs twice.
      const pairKey = [d.id, o.id].sort().join('|');
      if (seenPairs.has(pairKey)) {
        continue;
      }
      seenPairs.add(pairKey);
      const result = compareAssertions(d.assertion, o.assertion);
      if (result.comparable) {
        comparedPairs += 1;
        if (result.conflict) {
          // Print the non-decision side first when there is one.
          conflicts.push(o.kind === 'decision' ? { a: d, b: o } : { a: o, b: d });
        }
      }
    }
  }

  let state;
  let summary;
  if (conflicts.length > 0) {
    state = 'Conflict';
    summary = `${conflicts.length} conflict(s) found between decisions and this issue's constraints.`;
  } else if (decisions.length === 0) {
    state = 'Unverified';
    summary = gaps.length > 0 ? gaps.map(gapText).join(' ') : 'no decisions were found to compare against.';
  } else if (comparedPairs === 0) {
    state = 'Unverified';
    summary = `${decisions.length} decision(s) found, but none state a value that can be compared with this issue's constraints.`;
  } else if (gaps.length > 0) {
    state = 'Unverified';
    summary = `no conflicts in ${comparedPairs} compared value(s), but some decision evidence could not be checked: ${gaps.map(gapText).join(' ')}`;
  } else {
    state = 'Verified';
    summary = `no conflicts in ${comparedPairs} compared value(s) across ${pages.length} linked decision page(s).`;
  }
  return { state, summary, conflicts, comparedPairs, decisions, pages, gaps };
}

/** MCP wording of one conflict (includes both sources inline). */
export function conflictText(conflict) {
  return `"${conflict.a.statement}" (${sourceLabel(conflict.a)}) conflicts with decision "${conflict.b.statement}" (${sourceLabel(conflict.b)}).`;
}

// ---------------------------------------------------------------------------
// Full evaluation (analyze_change and the panel)
// ---------------------------------------------------------------------------

/**
 * Evaluates a compiled issue. Returns { verdict, findings, decisions } where
 * each finding is { status, rule, message, summary, sources }:
 *   status:  'Verified' | 'At risk' | 'Conflict' | 'Unverified'
 *   rule:    'Dependency' | 'Requirements' | 'Comments' | 'Secret exposure' | 'Decisions'
 *   message: exact MCP text after "[status] rule: "
 *   summary: shorter panel wording, or null to use message
 *   sources: [{ label, href }] evidence references for the panel
 * Must only be called when compiled.issue is not null.
 */
export function evaluateChange(compiled) {
  const issueKey = compiled.issue.key;
  const findings = [];
  const add = (status, rule, message, sources = [], summary = null) => {
    findings.push({ status, rule, message, summary, sources: uniqueRefs(sources) });
  };

  // Dependencies: every "is blocked by" issue must be in the Done category.
  // A missing status category counts as not done, so unknown is never a pass.
  const dependencies = compiled.constraints.filter((c) => c.kind === 'dependency');
  const openBlockers = dependencies.filter((c) => c.observed.statusCategoryKey !== 'done');

  // Requirements: acceptance criteria from the description or AC:/Constraint: comments.
  const criteria = compiled.constraints.filter((c) => c.kind === 'acceptance-criterion');
  const commentGaps = compiled.gaps.filter((g) => g.area === 'comments');

  // Secrets: scan the raw Jira text (description and comments). Only masked
  // values are ever returned.
  const jiraText = compiled.sources
    .filter((s) => s.type === 'jira-description' || s.type === 'jira-comment')
    .map((s) => s.rawText)
    .join('\n');
  const secrets = scanSecrets(jiraText);

  const decisions = assessDecisions(compiled);

  if (openBlockers.length > 0) {
    for (const b of openBlockers) {
      add(
        'At risk',
        'Dependency',
        `blocked by ${b.source.ref} "${b.observed.summary}" (status: ${b.observed.statusName}), which is not Done.`,
        [constraintRef(b)]
      );
    }
  } else {
    add('Verified', 'Dependency', 'no open blockers.', dependencies.map(constraintRef));
  }

  const requirementsUnverified = criteria.length === 0;
  if (criteria.length > 0) {
    add('Verified', 'Requirements', `${criteria.length} acceptance criteria stated.`, criteria.map(constraintRef));
  } else if (hasGap(compiled, 'empty-ac-section')) {
    add('Unverified', 'Requirements', 'acceptance criteria section is present but lists no criteria.', [issueRef(issueKey, `${issueKey} description`)]);
  } else {
    add('Unverified', 'Requirements', 'no acceptance criteria section found in the description.', [issueRef(issueKey, `${issueKey} description`)]);
  }
  for (const g of commentGaps) {
    add('Unverified', 'Comments', gapText(g), [gapRef(g)]);
  }

  if (secrets.length > 0) {
    for (const s of secrets) {
      add('Conflict', 'Secret exposure', `likely ${s.type} found (${s.masked}). Remove it and rotate the credential.`, [issueRef(issueKey)]);
    }
  } else {
    add('Verified', 'Secret exposure', 'no likely secrets found in the description or comments.', [issueRef(issueKey)]);
  }

  if (decisions.state === 'Conflict') {
    for (const c of decisions.conflicts) {
      add(
        'Conflict',
        'Decisions',
        conflictText(c),
        [constraintRef(c.a), constraintRef(c.b)],
        `"${c.a.statement}" conflicts with decision "${c.b.statement}".`
      );
    }
  } else {
    const refs = decisions.decisions.length > 0 ? decisions.decisions.map(constraintRef) : decisions.gaps.map(gapRef);
    add(decisions.state, 'Decisions', decisions.summary, refs);
  }

  // Verdict order: any conflict wins, then any risk or unverified evidence.
  // READY is only possible when every finding above is Verified.
  let verdict = 'READY';
  if (secrets.length > 0 || decisions.state === 'Conflict') {
    verdict = 'CONFLICT';
  } else if (openBlockers.length > 0 || requirementsUnverified || commentGaps.length > 0 || decisions.state !== 'Verified') {
    verdict = 'AT RISK';
  }

  return { verdict, findings, decisions };
}

/** MCP text for one finding. */
export function findingText(finding) {
  return `[${finding.status}] ${finding.rule}: ${finding.message}`;
}

// ---------------------------------------------------------------------------
// Verification log (issue property "verdictforge")
// ---------------------------------------------------------------------------
//
// The property holds ONLY these fields, so no issue text (and therefore no
// secret) is ever stored:
//   { verdict, timestamp, fingerprint, caller, history: [{ verdict, timestamp, fingerprint, caller }] }
// The top-level fields are the latest record; history is newest first and
// capped at HISTORY_LIMIT entries (the latest record included).
//
// Limits, accepted on purpose:
//   - Any user who can edit the issue can also edit issue properties via the
//     REST API, so this is a log, not tamper-proof evidence.
//   - The update is read-then-write. Two analyses at the same moment can drop
//     one history entry; the latest record is still correct.
export const PROPERTY_KEY = 'verdictforge';
const HISTORY_LIMIT = 5;
const MAX_ERROR_TEXT = 300;

function actor(as) {
  return as === 'user' ? api.asUser() : api.asApp();
}

/**
 * Copies only the allowed fields out of a stored record. Stored data is
 * treated as untrusted (users can edit issue properties), so anything that is
 * not a string is dropped. Returns null if nothing usable is left.
 */
export function cleanRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = {};
  for (const field of ['verdict', 'timestamp', 'fingerprint', 'caller']) {
    if (typeof raw[field] === 'string') {
      record[field] = raw[field];
    }
  }
  return record.verdict && record.timestamp ? record : null;
}

/** Reads an error body from a failed response, truncated and masked. */
async function errorDetail(res) {
  let body = '';
  try {
    body = await res.text();
  } catch (e) {
    body = '';
  }
  const text = body.length > MAX_ERROR_TEXT ? body.slice(0, MAX_ERROR_TEXT) + '...' : body;
  return maskSecrets(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
}

/**
 * Reads the verification log. Never throws. Returns one of:
 *   { state: 'none' }                              no record yet (404)
 *   { state: 'ok', record, history }               record is the cleaned latest record (may be null)
 *   { state: 'error', httpStatus, detail }         could not be read
 */
export async function readVerificationLog(issueKey, options = {}) {
  try {
    const res = await actor(options.as).requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`);
    if (res.status === 404) {
      return { state: 'none' };
    }
    if (!res.ok) {
      return { state: 'error', httpStatus: res.status, detail: await errorDetail(res) };
    }
    const data = await res.json();
    const value = data && data.value;
    const history = value && Array.isArray(value.history) ? value.history.map(cleanRecord).filter(Boolean) : [];
    return { state: 'ok', record: cleanRecord(value), history };
  } catch (err) {
    return { state: 'error', httpStatus: null, detail: maskSecrets(String(err && err.message ? err.message : err)) };
  }
}

/**
 * Appends one verification record to the issue property.
 * options.caller is stored as-is ("mcp" for the MCP tools, "panel" for the
 * panel's Re-verify button). options.as picks whose permissions are used.
 * Returns { ok: true } or { ok: false, detail } and never throws, so a logging
 * problem can never change or hide the verdict.
 */
export async function writeVerificationLog(issueKey, verdict, fingerprint, options = {}) {
  try {
    const record = { verdict, timestamp: new Date().toISOString(), fingerprint, caller: options.caller };

    // Read the existing history first. A 404 just means "no record yet".
    // Any other failure stops the write, so we never overwrite history we
    // could not read.
    const getRes = await actor(options.as).requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`);
    let history = [];
    if (getRes.ok) {
      const data = await getRes.json();
      const stored = data && data.value && Array.isArray(data.value.history) ? data.value.history : [];
      history = stored.map(cleanRecord).filter(Boolean);
    } else if (getRes.status !== 404) {
      return { ok: false, detail: await errorDetail(getRes) };
    }

    const value = { ...record, history: [record, ...history].slice(0, HISTORY_LIMIT) };
    const putRes = await actor(options.as).requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(value),
    });
    if (!putRes.ok) {
      return { ok: false, detail: await errorDetail(putRes) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: maskSecrets(String(err && err.message ? err.message : err)) };
  }
}

/**
 * Freshness of a stored record against a fresh compile:
 *   'unverified'  the current inputs could not be compiled, so we cannot tell
 *   'stale'       fingerprints differ, or the record has no fingerprint
 *   'current'     fingerprints match
 */
export function freshnessOf(record, compiled) {
  if (!compiled.issue) {
    return 'unverified';
  }
  if (!record || !record.fingerprint || record.fingerprint !== compiled.fingerprint) {
    return 'stale';
  }
  return 'current';
}
