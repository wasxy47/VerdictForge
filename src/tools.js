/**
 * VerdictForge MCP tools (rovo:mcp actions).
 *
 * This file only turns evaluator results into the plain-text answers that MCP
 * clients receive. The text format is a public contract: stub tests compare it
 * byte for byte against the previous release. All checks live in compiler.js
 * (evidence) and evaluate.js (verdict, findings, verification log).
 *
 * Every fetch here uses asApp(); see the comment on requestersFor() in
 * compiler.js for why.
 */
import api, { route } from '@forge/api';
import { compileConstraints } from './compiler';
import {
  assessDecisions,
  conflictText,
  evaluateChange,
  findingText,
  freshnessOf,
  gapText,
  hasGap,
  readVerificationLog,
  sourceLabel,
  writeVerificationLog,
} from './evaluate';

// Records written by the MCP tools are tagged with this caller.
const CALLER = 'mcp';

// ---------- helpers ----------

// Used only by getChangeImpact, which deliberately does not use the compiler.
async function fetchIssue(issueKey) {
  const res = await api
    .asApp()
    .requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,description,issuelinks,comment,labels`
    );
  if (!res.ok) {
    return null;
  }
  return res.json();
}

// ---------- tools ----------

export async function analyzeChange(payload) {
  const { issueKey } = payload;
  const compiled = await compileConstraints(issueKey);
  if (!compiled.issue) {
    return `Could not fetch issue ${issueKey}. Check the key and that the app can read it.`;
  }
  const { summary, status } = compiled.issue;
  const { verdict, findings } = evaluateChange(compiled);
  const lines = findings.map(findingText);

  // Record the result. A failed write adds one Unverified finding but never
  // changes the verdict.
  const log = await writeVerificationLog(compiled.issue.key, verdict, compiled.fingerprint, { caller: CALLER });
  if (!log.ok) {
    lines.push(`[Unverified] Verification log: not recorded (${log.detail}).`);
  }

  return [
    `VerdictForge analysis for ${compiled.issue.key}: "${summary}" (status: ${status})`,
    `Verdict: ${verdict}`,
    '',
    'Findings:',
    ...lines.map((f) => `- ${f}`),
  ].join('\n');
}

export async function getChangeImpact(payload) {
  const { issueKey } = payload;
  const issue = await fetchIssue(issueKey);
  if (!issue) {
    return `Could not fetch issue ${issueKey}. Check the key and that the app can read it.`;
  }
  const links = issue.fields.issuelinks || [];
  if (links.length === 0) {
    return `${issueKey} has no linked issues. Nothing blocks it and it blocks nothing.`;
  }
  const lines = [`Linked issues for ${issueKey}:`];
  for (const link of links) {
    if (link.inwardIssue) {
      lines.push(`- ${link.type.inward}: ${link.inwardIssue.key} "${link.inwardIssue.fields.summary}" (status: ${link.inwardIssue.fields.status.name})`);
    }
    if (link.outwardIssue) {
      lines.push(`- ${link.type.outward}: ${link.outwardIssue.key} "${link.outwardIssue.fields.summary}" (status: ${link.outwardIssue.fields.status.name})`);
    }
  }
  return lines.join('\n');
}

export async function verifyRequirements(payload) {
  const { issueKey } = payload;
  const compiled = await compileConstraints(issueKey);
  if (!compiled.issue) {
    return `Could not fetch issue ${issueKey}. Check the key and that the app can read it.`;
  }
  const key = compiled.issue.key;
  const criteria = compiled.constraints.filter((c) => c.kind === 'acceptance-criterion');

  if (criteria.length === 0) {
    if (hasGap(compiled, 'no-description')) {
      return `${key} has no description, so its requirements are Unverified. Add a description with an acceptance criteria section.`;
    }
    if (hasGap(compiled, 'empty-ac-section')) {
      return `${key} has an acceptance criteria heading but no criteria listed under it, so its requirements are Unverified.`;
    }
    return `${key} has a description but no acceptance criteria section, so its requirements are Unverified.`;
  }

  const lines = [`${key} states ${criteria.length} acceptance criteria:`];
  criteria.forEach((c, i) => lines.push(`${i + 1}. ${c.statement} [source: ${sourceLabel(c)}]`));
  for (const g of compiled.gaps.filter((gap) => gap.area === 'comments')) {
    lines.push(`Note (Unverified): ${gapText(g)}`);
  }
  return lines.join('\n');
}

export async function detectDecisionConflicts(payload) {
  const { issueKey } = payload;
  const compiled = await compileConstraints(issueKey);
  if (!compiled.issue) {
    return `Could not fetch issue ${issueKey}. Check the key and that the app can read it.`;
  }
  const key = compiled.issue.key;
  const result = assessDecisions(compiled);

  const lines = [`Decision consistency for ${key}: ${result.state}. ${result.summary}`];
  if (result.pages.length > 0) {
    lines.push('', 'Linked decision pages read:');
    for (const p of result.pages) {
      lines.push(`- ${p.title} (${p.version}): ${p.ref}`);
    }
  }
  if (result.decisions.length > 0) {
    lines.push('', 'Decisions found:');
    for (const d of result.decisions) {
      lines.push(`- ${d.statement} [source: ${sourceLabel(d)}]`);
    }
  }
  if (result.conflicts.length > 0) {
    lines.push('', 'Conflicts:');
    for (const c of result.conflicts) {
      lines.push(`- ${conflictText(c)}`);
    }
  }
  // Only list gaps here when they were not already the whole summary.
  if (result.gaps.length > 0 && result.decisions.length > 0) {
    lines.push('', 'Unverified evidence:');
    for (const g of result.gaps) {
      lines.push(`- ${gapText(g)}`);
    }
  }
  return lines.join('\n');
}

export async function getReadinessReport(payload) {
  const { issueKey } = payload;
  const log = await readVerificationLog(issueKey);
  if (log.state === 'none') {
    return `No verification has been recorded for ${issueKey} yet. Run analyze_change to verify it.`;
  }
  if (log.state === 'error') {
    return `Could not read the verification state of ${issueKey} (status ${log.httpStatus}).`;
  }
  const v = log.record || {};
  const recorded = [
    `- Verdict: ${v.verdict || 'unknown'}`,
    `- Verified at: ${v.timestamp || 'unknown'}`,
    `- Verified by: ${v.caller || 'unknown'}`,
  ];

  // Recompute the fingerprint from the current inputs and compare it with the
  // one stored at verification time.
  const compiled = await compileConstraints(issueKey);
  const freshness = freshnessOf(v, compiled);

  if (freshness === 'unverified') {
    // We cannot tell whether the inputs changed, so we never claim "Current".
    const err = compiled.error || {};
    const detail = [err.status ? `HTTP ${err.status}` : null, err.message || null].filter(Boolean).join(': ');
    return [
      `Readiness report for ${issueKey}:`,
      ...recorded,
      `- Freshness: Unverified (could not recompute: ${detail || 'unknown error'})`,
    ].join('\n');
  }

  // A record without a fingerprint cannot be shown to be current, so it is STALE.
  if (freshness === 'stale') {
    return [
      `Readiness report for ${issueKey}:`,
      '- Status: STALE',
      ...recorded,
      '- Inputs changed since this verification. Re-run analyze_change.',
    ].join('\n');
  }

  return [
    `Readiness report for ${issueKey}:`,
    ...recorded,
    '- Freshness: Current. Inputs are unchanged since this verification.',
  ].join('\n');
}
