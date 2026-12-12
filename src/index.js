/**
 * Resolver for the VerdictForge issue panel (Custom UI).
 *
 * Two functions are exposed to the panel frontend through @forge/bridge invoke():
 *   getPanelData  Read-only. Compiles and evaluates the issue live, reads the
 *                 verification log and works out freshness. It NEVER writes,
 *                 so opening or refreshing the panel never adds a record and a
 *                 STALE verdict stays visible until someone re-verifies.
 *   reverify      The panel's Re-verify button. Same evaluation, then writes
 *                 one record to the log with caller "panel".
 *   seedDemo      The panel's Seed demo button. Creates or finds the labelled
 *                 demo scenario in this issue's project (src/seed.js).
 *
 * Permissions: the panel always has a signed-in user, so every fetch here runs
 * with asUser(). Jira and Confluence then apply that user's permissions: a
 * Confluence page they cannot open becomes an Unverified gap instead of
 * leaking its decisions, and Re-verify only writes if they can edit the issue.
 * (The MCP tools in tools.js use asApp(); see compiler.js for why.)
 */
import Resolver from '@forge/resolver';
import { compileConstraints } from './compiler';
import { evaluateChange, freshnessOf, readVerificationLog, writeVerificationLog } from './evaluate';
import { seedDemo } from './seed';

const resolver = new Resolver();
const AS = { as: 'user' };
const CALLER = 'panel';

/** The issue key of the issue the panel is shown on. Comes from Jira, not the browser. */
function issueKeyFrom(req) {
  return req.context.extension.issue.key;
}

/** The project key of that issue (used by Seed demo and shown in the panel). */
function projectKeyFrom(req) {
  const project = req.context.extension.project;
  return project && typeof project.key === 'string' ? project.key : null;
}

/**
 * Builds everything the panel renders. Shape:
 * {
 *   issueKey, summary,
 *   stamp:      'READY' | 'AT RISK' | 'CONFLICT' | 'STALE' | 'NOT VERIFIED',
 *   freshness:  'current' | 'stale' | 'none' | 'unreadable',
 *   liveVerdict,                       verdict of the evaluation just run (not stored)
 *   record:     { verdict, timestamp, caller } | null,
 *   logError:   string | null,         why the log could not be read
 *   findings:   [{ status, rule, text, sources: [{ label, href }] }],
 *   history:    [{ verdict, timestamp, caller }],   newest first, at most 5
 *   error:      string | null          set only when the issue itself could not be read
 * }
 */
async function buildPanelData(issueKey, compiled) {
  if (!compiled.issue) {
    const err = compiled.error || {};
    return {
      issueKey,
      error: `The issue could not be read${err.status ? ` (HTTP ${err.status})` : ''}. No verdict can be given.`,
    };
  }

  const evaluation = evaluateChange(compiled);
  const log = await readVerificationLog(compiled.issue.key, AS);

  let stamp;
  let freshness;
  let record = null;
  let history = [];
  let logError = null;

  if (log.state === 'ok' && log.record) {
    record = { verdict: log.record.verdict, timestamp: log.record.timestamp, caller: log.record.caller || 'unknown' };
    history = log.history.map((h) => ({ verdict: h.verdict, timestamp: h.timestamp, caller: h.caller || 'unknown' }));
    freshness = freshnessOf(log.record, compiled); // 'current' or 'stale' here, compiled.issue is set
    stamp = freshness === 'current' ? log.record.verdict : 'STALE';
  } else if (log.state === 'error') {
    // We cannot show a recorded verdict we could not read.
    freshness = 'unreadable';
    stamp = 'NOT VERIFIED';
    logError = log.detail;
  } else {
    // No record yet (or a record with no usable fields).
    freshness = 'none';
    stamp = 'NOT VERIFIED';
  }

  return {
    issueKey: compiled.issue.key,
    summary: compiled.issue.summary || '',
    stamp,
    freshness,
    liveVerdict: evaluation.verdict,
    record,
    logError,
    // The panel shows the short wording when there is one; sources are links.
    findings: evaluation.findings.map((f) => ({
      status: f.status,
      rule: f.rule,
      text: f.summary || f.message,
      sources: f.sources,
    })),
    history,
    error: null,
  };
}

resolver.define('getPanelData', async (req) => {
  const issueKey = issueKeyFrom(req);
  const compiled = await compileConstraints(issueKey, AS);
  const data = await buildPanelData(issueKey, compiled);
  data.projectKey = projectKeyFrom(req);
  return data;
});

resolver.define('reverify', async (req) => {
  const issueKey = issueKeyFrom(req);
  const compiled = await compileConstraints(issueKey, AS);
  if (!compiled.issue) {
    return buildPanelData(issueKey, compiled);
  }
  const { verdict } = evaluateChange(compiled);
  const write = await writeVerificationLog(compiled.issue.key, verdict, compiled.fingerprint, { ...AS, caller: CALLER });
  const data = await buildPanelData(issueKey, compiled);
  data.projectKey = projectKeyFrom(req);
  // Tell the panel if the record could not be written; the verdict is unaffected.
  data.writeError = write.ok ? null : write.detail;
  return data;
});

// The panel's "Seed demo" button. Creates (or finds) the labelled demo
// scenario in this issue's project, entirely as the signed-in user. It does
// not verify anything and does not write the verification log; the user opens
// the seeded main issue and verifies it there. See src/seed.js.
resolver.define('seedDemo', async (req) => seedDemo(projectKeyFrom(req)));

export const handler = resolver.getDefinitions();
