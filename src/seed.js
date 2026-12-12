/**
 * VerdictForge "Seed demo" scenario.
 *
 * Creates (or finds) a small, labelled demo scenario in one Jira project:
 *   1. blocker issue   "[VerdictForge demo] Payment gateway sandbox credentials"
 *   2. main issue      "[VerdictForge demo] Add retry logic to payment webhook handler"
 *                      with three acceptance criteria and a clearly fake secret
 *   3. issue link      main issue "is blocked by" the blocker
 *   4. Confluence page "[VerdictForge demo] Payment webhook retry policy"
 *                      stating "Decision: Retry limit: 5 attempts"
 *   5. web link        from the main issue to the page
 *
 * The first verdict on the main issue is designed to be CONFLICT: the
 * criterion "3 attempts" conflicts with the decision "5 attempts", the Notes
 * section contains a fake key the secret scanner flags, and the dependency is
 * At risk because the blocker is not Done.
 *
 * Rules this module follows:
 *   - Every request runs with asUser(), so the seed can only do what the
 *     clicking user could do by hand in Jira and Confluence.
 *   - Idempotent: each step looks for its object first and reuses it. Running
 *     the seed twice creates nothing new. A run that failed half-way resumes.
 *   - Honest results: a step is "created" only after the API confirmed it.
 *     Every step reports one of created, existing, skipped or failed, with the
 *     real reason. A failure in one step never turns into a success elsewhere.
 *   - If we cannot check whether something already exists, we do not create it
 *     (that is how duplicates happen).
 *
 * Known limit: Jira's JQL search is eventually consistent, so issues created a
 * few seconds ago can be missing from search results. The panel disables the
 * button while a seed runs; two quick runs from different browser tabs could
 * still create a second copy. Later runs then reuse the oldest copy.
 */
import api, { route } from '@forge/api';

export const DEMO_LABEL = 'verdictforge-demo';
export const BLOCKER_TITLE = '[VerdictForge demo] Payment gateway sandbox credentials';
export const MAIN_TITLE = '[VerdictForge demo] Add retry logic to payment webhook handler';
export const PAGE_TITLE = '[VerdictForge demo] Payment webhook retry policy';
export const CRITERIA = [
  'Retry limit: 3 attempts before giving up',
  'Failed attempts are logged with the error message',
  'No customer data appears in logs',
];
// Deliberately fake and labelled as such. It matches the scanner's
// "Generic secret assignment" pattern (api_key=<8+ characters>).
export const FAKE_SECRET_LINE = 'FAKE DEMO KEY, not a real credential: api_key=VFDEMO-FAKE-0000-NOT-REAL';
export const DECISION_LINE = 'Decision: Retry limit: 5 attempts';

// The web link's globalId. Jira treats a remote link with the same globalId
// as the same link (it updates instead of adding a second one). The
// "?pageId=" part lets the compiler find the page id directly.
const GLOBAL_ID_PREFIX = 'verdictforge-demo-decision-page';

// How many Confluence spaces to try before giving up on creating the page.
const MAX_SPACE_ATTEMPTS = 5;
const MAX_ERROR_TEXT = 300;

// Jira project keys: an uppercase letter, then uppercase letters, digits or "_".
// Checked before the key goes into JQL.
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

// ---------------------------------------------------------------------------
// Request helper
// ---------------------------------------------------------------------------

const jira = (r, opts) => api.asUser().requestJira(r, opts);
const confluence = (r, opts) => api.asUser().requestConfluence(r, opts);

/**
 * Runs one request and never throws. Returns
 *   { ok: true, status, data }        data is parsed JSON, or null for an empty body
 *   { ok: false, status, detail }     detail is "HTTP <status>: <body>" (truncated)
 */
async function call(requester, routeValue, opts) {
  try {
    const res = await requester(routeValue, opts);
    let text = '';
    try {
      text = await res.text();
    } catch (e) {
      text = '';
    }
    if (!res.ok) {
      const body = text.length > MAX_ERROR_TEXT ? text.slice(0, MAX_ERROR_TEXT) + '...' : text;
      return { ok: false, status: res.status, detail: `HTTP ${res.status}${body ? `: ${body}` : ''}` };
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = null;
      }
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: null, detail: String(err && err.message ? err.message : err) };
  }
}

const post = (requester, r, body) => call(requester, r, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });

// ---------------------------------------------------------------------------
// Content builders (ADF for Jira, storage format for Confluence)
// ---------------------------------------------------------------------------

const text = (t) => ({ type: 'text', text: t });
const paragraph = (t) => ({ type: 'paragraph', content: [text(t)] });
const heading = (t) => ({ type: 'heading', attrs: { level: 3 }, content: [text(t)] });

function mainDescription() {
  return {
    type: 'doc',
    version: 1,
    content: [
      paragraph('Demo issue created by the VerdictForge "Seed demo" button.'),
      heading('Acceptance Criteria'),
      {
        type: 'bulletList',
        content: CRITERIA.map((c) => ({ type: 'listItem', content: [paragraph(c)] })),
      },
      heading('Notes'),
      paragraph(FAKE_SECRET_LINE),
    ],
  };
}

function blockerDescription() {
  return {
    type: 'doc',
    version: 1,
    content: [
      paragraph('Demo blocker created by the VerdictForge "Seed demo" button.'),
      paragraph('Leave it in To Do to see the dependency check report At risk on the main demo issue.'),
    ],
  };
}

function pageBody() {
  return (
    '<p>Demo decision page created by the VerdictForge "Seed demo" button.</p>' +
    `<p>${DECISION_LINE}</p>`
  );
}

// ---------------------------------------------------------------------------
// Step helpers
// ---------------------------------------------------------------------------

const issueRef = (key) => ({ label: key, href: `/browse/${encodeURIComponent(key)}` });

/** True if `links` (issuelinks of the main issue) say "main is blocked by blockerKey". */
function findBlockedBy(links, blockerKey) {
  return (links || []).find(
    (l) => l.type && l.type.inward === 'is blocked by' && l.inwardIssue && l.inwardIssue.key === blockerKey
  );
}

/** The reverse, "main blocks blockerKey", which we must never leave in place. */
function findBlocks(links, blockerKey) {
  return (links || []).find(
    (l) => l.type && l.type.inward === 'is blocked by' && l.outwardIssue && l.outwardIssue.key === blockerKey
  );
}

async function readLinks(issueKey) {
  const res = await call(jira, route`/rest/api/3/issue/${issueKey}?fields=issuelinks`);
  return res.ok ? { ok: true, links: (res.data.fields && res.data.fields.issuelinks) || [] } : { ok: false, detail: res.detail };
}

/** Builds an absolute page URL from a Confluence response's _links. */
function pageUrl(links, base) {
  const webui = links && links.webui;
  const b = (links && links.base) || base;
  return webui && b ? `${b}${webui}` : null;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Seeds the demo scenario in `projectKey`. Returns:
 * {
 *   ok:         true when no step failed (skipped steps are not failures),
 *   projectKey,
 *   mainKey:    key of the main demo issue, or null,
 *   existing:   true when every object already existed (nothing was created),
 *   error:      set when seeding could not start at all,
 *   steps:      [{ id, title, status: 'created'|'existing'|'skipped'|'failed', detail, ref: { label, href } | null }]
 * }
 */
export async function seedDemo(projectKey) {
  const steps = [];
  const addStep = (id, title) => {
    const s = { id, title, status: 'failed', detail: '', ref: null };
    steps.push(s);
    return s;
  };
  const done = (mainKey, error = null) => ({
    ok: !error && steps.every((s) => s.status !== 'failed'),
    projectKey,
    mainKey,
    existing: !error && steps.length > 0 && steps.every((s) => s.status === 'existing'),
    error,
    steps,
  });

  if (typeof projectKey !== 'string' || !PROJECT_KEY_RE.test(projectKey)) {
    return done(null, 'The project key of this issue could not be read, so nothing was created.');
  }

  // ---- 0. Look for an existing scenario -----------------------------------
  // If this search fails we stop: creating without checking would duplicate.
  const search = await post(jira, route`/rest/api/3/search/jql`, {
    jql: `project = "${projectKey}" AND labels = "${DEMO_LABEL}" ORDER BY created ASC`,
    fields: ['summary', 'status'],
    maxResults: 50,
  });
  if (!search.ok) {
    return done(null, `Could not search for existing demo issues (${search.detail}). Nothing was created, to avoid duplicates.`);
  }
  const found = (search.data && search.data.issues) || [];
  const withTitle = (title) => found.filter((i) => i.fields && i.fields.summary === title);

  // Issue type for new issues: "Task" if the project has it, otherwise the
  // first standard (non-subtask) type. Looked up only if we need to create.
  let issueType = null;
  const getIssueType = async () => {
    if (issueType) {
      return issueType;
    }
    const res = await call(jira, route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
    if (!res.ok) {
      return { error: `could not read the project's issue types (${res.detail})` };
    }
    const types = (res.data && (res.data.issueTypes || res.data.values)) || [];
    const standard = types.filter((t) => !t.subtask);
    const chosen = standard.find((t) => t.name === 'Task') || standard[0];
    if (!chosen) {
      return { error: 'the project has no standard issue type to create issues with' };
    }
    issueType = { id: chosen.id, name: chosen.name };
    return issueType;
  };

  /** Finds or creates one labelled issue. Returns its key, or null on failure. */
  const ensureIssue = async (step, title, description) => {
    const matches = withTitle(title);
    if (matches.length > 0) {
      const issue = matches[0];
      const status = issue.fields.status ? issue.fields.status.name : 'unknown';
      step.status = 'existing';
      step.ref = issueRef(issue.key);
      step.detail = `Already exists (status: ${status}).${matches.length > 1 ? ` ${matches.length} copies found; using the oldest.` : ''}`;
      return issue.key;
    }
    const type = await getIssueType();
    if (type.error) {
      step.detail = `Not created: ${type.error}.`;
      return null;
    }
    const created = await post(jira, route`/rest/api/3/issue`, {
      fields: {
        project: { key: projectKey },
        issuetype: { id: type.id },
        summary: title,
        labels: [DEMO_LABEL],
        description,
      },
    });
    if (!created.ok || !created.data || !created.data.key) {
      step.detail = `Not created: ${created.ok ? 'Jira returned no issue key' : created.detail}.`;
      return null;
    }
    const key = created.data.key;
    const read = await call(jira, route`/rest/api/3/issue/${key}?fields=status`);
    const status = read.ok && read.data.fields && read.data.fields.status ? read.data.fields.status.name : 'unknown';
    step.status = 'created';
    step.ref = issueRef(key);
    step.detail = `Created as a ${type.name} (status: ${status}).`;
    return key;
  };

  // ---- 1. Blocker issue ----------------------------------------------------
  const blockerStep = addStep('blocker', 'Blocker issue');
  const blockerKey = await ensureIssue(blockerStep, BLOCKER_TITLE, blockerDescription());

  // ---- 2. Main issue -------------------------------------------------------
  const mainStep = addStep('main', 'Main issue');
  const mainKey = await ensureIssue(mainStep, MAIN_TITLE, mainDescription());

  // ---- 3. "is blocked by" link ---------------------------------------------
  const linkStep = addStep('link', 'Blocked-by link');
  if (!blockerKey || !mainKey) {
    linkStep.status = 'skipped';
    linkStep.detail = 'Skipped: needs both the blocker and the main issue.';
  } else {
    await ensureBlockedBy(linkStep, mainKey, blockerKey);
  }

  // ---- 4 + 5. Decision page and web link ------------------------------------
  const pageStep = addStep('page', 'Decision page');
  const webLinkStep = addStep('weblink', 'Web link to page');
  if (!mainKey) {
    pageStep.status = 'skipped';
    pageStep.detail = 'Skipped: the main issue is missing, so the page would have nothing to link to.';
    webLinkStep.status = 'skipped';
    webLinkStep.detail = 'Skipped: the main issue is missing.';
  } else {
    await ensurePageAndLink(pageStep, webLinkStep, mainKey, projectKey);
  }

  return done(mainKey);
}

/** Makes sure the main issue "is blocked by" the blocker, with the right direction. */
async function ensureBlockedBy(step, mainKey, blockerKey) {
  const before = await readLinks(mainKey);
  if (!before.ok) {
    step.detail = `Not checked: could not read the main issue's links (${before.detail}).`;
    return;
  }
  if (findBlockedBy(before.links, blockerKey)) {
    step.status = 'existing';
    step.ref = issueRef(blockerKey);
    step.detail = `${mainKey} is already blocked by ${blockerKey}.`;
    return;
  }

  // Use the site's link type whose inward phrase is "is blocked by" (the
  // standard "Blocks" type), because that is the phrase the compiler checks.
  const types = await call(jira, route`/rest/api/3/issueLinkType`);
  if (!types.ok) {
    step.detail = `Not created: could not read link types (${types.detail}).`;
    return;
  }
  const blocks = ((types.data && types.data.issueLinkTypes) || []).find((t) => t.inward === 'is blocked by');
  if (!blocks) {
    step.detail = 'Not created: this site has no link type with the phrase "is blocked by".';
    return;
  }

  // In POST /issueLink, the "inwardIssue" is the issue the outward phrase
  // applies to (blocker "blocks" main). Because this mapping is easy to get
  // backwards, we read the links again and correct the direction if needed.
  const createLink = (inwardKey, outwardKey) =>
    post(jira, route`/rest/api/3/issueLink`, {
      type: { name: blocks.name },
      inwardIssue: { key: inwardKey },
      outwardIssue: { key: outwardKey },
    });

  const created = await createLink(blockerKey, mainKey);
  if (!created.ok) {
    step.detail = `Not created: ${created.detail}.`;
    return;
  }
  let after = await readLinks(mainKey);
  if (after.ok && findBlockedBy(after.links, blockerKey)) {
    step.status = 'created';
    step.ref = issueRef(blockerKey);
    step.detail = `${mainKey} is now blocked by ${blockerKey}.`;
    return;
  }

  // The link came out reversed ("main blocks blocker"): remove it and create
  // the opposite direction, then check again.
  const reversed = after.ok ? findBlocks(after.links, blockerKey) : null;
  if (reversed && reversed.id) {
    const removed = await call(jira, route`/rest/api/3/issueLink/${reversed.id}`, { method: 'DELETE' });
    if (!removed.ok) {
      step.detail = `Created in the wrong direction and could not be corrected (${removed.detail}). Remove the link "${mainKey} blocks ${blockerKey}" by hand.`;
      return;
    }
    const swapped = await createLink(mainKey, blockerKey);
    if (!swapped.ok) {
      step.detail = `Not created: ${swapped.detail}.`;
      return;
    }
    after = await readLinks(mainKey);
    if (after.ok && findBlockedBy(after.links, blockerKey)) {
      step.status = 'created';
      step.ref = issueRef(blockerKey);
      step.detail = `${mainKey} is now blocked by ${blockerKey}.`;
      return;
    }
  }
  step.detail = `Jira accepted the link, but ${mainKey} does not show "is blocked by ${blockerKey}"${after.ok ? '' : ` (${after.detail})`}.`;
}

/** Finds or creates the decision page, then makes sure the main issue links to it. */
async function ensurePageAndLink(pageStep, webLinkStep, mainKey, projectKey) {
  // a) Already linked from the main issue? Then both steps are done.
  const remote = await call(jira, route`/rest/api/3/issue/${mainKey}/remotelink`);
  if (!remote.ok) {
    pageStep.detail = `Not checked: could not read the main issue's web links (${remote.detail}).`;
    webLinkStep.status = 'skipped';
    webLinkStep.detail = 'Skipped: the decision page step did not complete.';
    return;
  }
  const existingLink = (Array.isArray(remote.data) ? remote.data : []).find(
    (l) => typeof l.globalId === 'string' && l.globalId.startsWith(GLOBAL_ID_PREFIX) && l.object && l.object.url
  );
  if (existingLink) {
    pageStep.status = 'existing';
    pageStep.ref = { label: PAGE_TITLE, href: existingLink.object.url };
    pageStep.detail = 'Already exists and is linked from the main issue.';
    webLinkStep.status = 'existing';
    webLinkStep.ref = { label: existingLink.object.url, href: existingLink.object.url };
    webLinkStep.detail = `${mainKey} already links to the decision page.`;
    return;
  }

  // b) Find or create the page.
  const page = await findOrCreatePage(pageStep, projectKey);
  if (!page) {
    webLinkStep.status = 'skipped';
    webLinkStep.detail = 'Skipped: there is no decision page to link.';
    return;
  }

  // c) Link it. Same globalId means Jira updates instead of duplicating.
  const linked = await post(jira, route`/rest/api/3/issue/${mainKey}/remotelink`, {
    globalId: `${GLOBAL_ID_PREFIX}?pageId=${page.id}`,
    object: { url: page.url, title: PAGE_TITLE },
  });
  if (!linked.ok) {
    webLinkStep.detail = `Not created: ${linked.detail}.`;
    return;
  }
  webLinkStep.status = 'created';
  webLinkStep.ref = { label: page.url, href: page.url };
  webLinkStep.detail = `${mainKey} now links to the decision page.`;
}

/** Returns { id, url } of the demo page (existing or new), or null and fills in the step. */
async function findOrCreatePage(step, projectKey) {
  // Reuse a page with the exact title if the user can see one.
  const existing = await call(confluence, route`/wiki/api/v2/pages?title=${PAGE_TITLE}&status=current&limit=5`);
  if (!existing.ok) {
    step.detail = `Not created: could not check for an existing page (${existing.detail}).`;
    return null;
  }
  const listBase = existing.data && existing.data._links && existing.data._links.base;
  const match = ((existing.data && existing.data.results) || []).find((p) => p.title === PAGE_TITLE);
  if (match) {
    const url = pageUrl(match._links, listBase);
    if (!url) {
      step.detail = 'Found an existing page but could not work out its URL.';
      return null;
    }
    step.status = 'existing';
    step.ref = { label: PAGE_TITLE, href: url };
    step.detail = 'Already exists.';
    return { id: String(match.id), url };
  }

  // Find a space. Prefer the one whose key matches the Jira project.
  const spaces = await call(confluence, route`/wiki/api/v2/spaces?type=global&status=current&limit=25`);
  if (!spaces.ok) {
    step.detail = `Not created: could not list Confluence spaces (${spaces.detail}).`;
    return null;
  }
  const all = (spaces.data && spaces.data.results) || [];
  if (all.length === 0) {
    step.status = 'skipped';
    step.detail = 'Skipped: no Confluence space is visible to you, so the decision page was not created.';
    return null;
  }
  const ordered = [...all.filter((s) => s.key === projectKey), ...all.filter((s) => s.key !== projectKey)];
  const spaceBase = spaces.data._links && spaces.data._links.base;

  // Try spaces in order until one accepts the page. The API has no
  // "can I create here?" check, so a create attempt is the check.
  const attempts = [];
  for (const space of ordered.slice(0, MAX_SPACE_ATTEMPTS)) {
    const created = await post(confluence, route`/wiki/api/v2/pages`, {
      spaceId: String(space.id),
      status: 'current',
      title: PAGE_TITLE,
      body: { representation: 'storage', value: pageBody() },
    });
    if (created.ok && created.data && created.data.id) {
      const url = pageUrl(created.data._links, spaceBase || listBase);
      if (!url) {
        step.status = 'created';
        step.detail = `Created in space ${space.key}, but its URL could not be worked out, so it cannot be linked.`;
        return null;
      }
      step.status = 'created';
      step.ref = { label: PAGE_TITLE, href: url };
      step.detail = `Created in space ${space.key}.`;
      return { id: String(created.data.id), url };
    }
    attempts.push({ key: space.key, status: created.status, detail: created.detail });
  }

  const tried = attempts.map((a) => `${a.key} (${a.status ? `HTTP ${a.status}` : a.detail})`).join(', ');
  if (attempts.every((a) => a.status === 401 || a.status === 403)) {
    step.status = 'skipped';
    step.detail = `Skipped: you cannot create pages in any space tried: ${tried}.`;
  } else {
    step.detail = `Not created. Spaces tried: ${tried}. First error: ${attempts[0].detail}`;
  }
  return null;
}
