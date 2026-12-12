# VerdictForge

VerdictForge is an Atlassian Forge app for Jira Cloud. It checks one Jira issue against the evidence around it (its acceptance criteria, its blocking issues, the Confluence decision pages linked to it, and its text) and returns a verdict with the findings behind it.

It has two entry points that share the same rules:

- An issue panel in Jira, for people.
- A `rovo:mcp` module with five tools, for MCP clients and Rovo agents.

There are no LLM calls. Every verdict comes from fixed rules, so the same inputs always give the same verdict.

## Verdicts

| Verdict | Meaning |
| --- | --- |
| `READY` | Every check is verified. |
| `AT RISK` | No conflict was found, but something is open or could not be verified: a blocker is not Done, there are no acceptance criteria, a linked page could not be read, or no decision page is linked. |
| `CONFLICT` | A criterion contradicts a linked decision, or a likely secret appears in the issue text. A conflict outranks everything else. |
| `STALE` | A verdict was recorded earlier, but the issue or its evidence has changed since. The old verdict is shown as stale until someone re-verifies. |

The panel can also show `NOT VERIFIED` when an issue has never been checked. `STALE` is a freshness state computed by the panel and the readiness report. The verdict stored by a run is always `READY`, `AT RISK` or `CONFLICT`.

## Checks

1. **Dependency.** Every issue linked with "is blocked by" must be in the Done status category. Any other blocker gives `AT RISK`.
2. **Requirements.** The issue description must have an acceptance criteria section with at least one criterion. Criteria can also come from comments that start with `AC:` or `Constraint:`. Missing criteria are reported as Unverified and give `AT RISK`.
3. **Decisions.** Confluence pages linked to the issue are read for lines such as `Decision: Retry limit: 5 attempts`. A criterion that states a different value for the same subject gives `CONFLICT`. If no decision page is linked, or a page cannot be read, the result is Unverified.
4. **Secret exposure.** The description and comments are scanned for likely secrets (for example `api_key=...`, `password=...`, GitHub tokens). A match gives `CONFLICT`. Matches are masked in every output, and only the first four characters are shown.

## MCP tools

Declared in `manifest.yml` under `rovo:mcp` and implemented in `src/tools.js`. Each tool takes one input, `issueKey`.

| Tool | What it returns |
| --- | --- |
| `analyze_change` | Runs all four checks, returns the verdict and findings, and records the result on the issue. |
| `get_change_impact` | Lists the issues linked to the issue, with each one's status. |
| `verify_requirements` | Lists the acceptance criteria found on the issue. |
| `detect_decision_conflicts` | Reports whether the linked decision pages agree with the issue. |
| `get_readiness_report` | Returns the last recorded verdict and whether it is still current. It does not re-run the checks. |

The MCP tools call Jira and Confluence as the app (`asApp()`).

## The panel

The panel appears on a Jira issue. It shows:

- The current stamp (`READY`, `AT RISK`, `CONFLICT`, `STALE` or `NOT VERIFIED`), with a freshness line.
- The findings, each linked to the evidence it is based on.
- The last few recorded verdicts.
- A **Re-verify** button, and a **Seed demo** button.

Opening or refreshing the panel only reads. It never writes a record, so a `STALE` verdict stays visible until someone presses **Re-verify**. Re-verify records the verdict and a fingerprint (a SHA-256 hash of the verdict inputs) in an issue property named `verdictforge`. No issue text is stored in it. Freshness is decided by comparing the stored fingerprint with one computed from the current evidence.

The panel calls Jira and Confluence as the signed-in user (`asUser()`), so it only sees what that user can see. Re-verify only writes if the user can edit the issue.

## Seed demo

**Seed demo** creates a small, labelled scenario in the current issue's project, using the clicking user's permissions:

1. A blocker issue, `[VerdictForge demo] Payment gateway sandbox credentials`.
2. A main issue, `[VerdictForge demo] Add retry logic to payment webhook handler`, with three acceptance criteria. One of them says `Retry limit: 3 attempts before giving up`. Its notes contain a clearly fake key (`api_key=VFDEMO-FAKE-0000-NOT-REAL`).
3. An "is blocked by" link from the main issue to the blocker.
4. A Confluence page, `[VerdictForge demo] Payment webhook retry policy`, stating `Decision: Retry limit: 5 attempts`.
5. A web link from the main issue to that page.

The seed is idempotent. It looks for each object first and reuses it, and it reports each step as created, existing, skipped or failed. Jira search is eventually consistent, so two runs started at nearly the same time (for example from two tabs) could create duplicates.

The decision page goes into the first visible Confluence space that accepts it, preferring the space whose key matches the Jira project. If no visible space accepts it (for example on a fresh site with no spaces), the seed creates a **VerdictForge Demo** space with key `VFDEMO` and puts the page there. If `VFDEMO` is taken by another space, it tries `VFDEMO2`, then `VFDEMO3`. A space is only reused when both the key and the name match. This step shows up as an extra **Demo space** row. If the user may not create spaces, that row and the page row are reported as Skipped, with the HTTP status Confluence returned.

## Demo arc

On the seeded main issue:

1. **CONFLICT.** The criterion says 3 attempts and the decision page says 5. The fake key is also flagged. The blocker is not Done.
2. **STALE.** Fix the criterion (3 to 5) and remove the fake key from the issue. The recorded `CONFLICT` no longer matches the issue, so the panel shows `STALE`.
3. **AT RISK.** Press Re-verify. The conflicts are gone, but the blocker is still not Done.
4. **READY.** Move the blocker to Done and Re-verify. All four checks pass. (After the blocker changes, the panel shows `STALE` again until you re-verify.)

## Tech stack

- Atlassian Forge, runtime `nodejs24.x`.
- Jira issue panel built with Forge **Custom UI** (React 16, built with `react-scripts`, `@forge/bridge`) in `static/hello-world`.
- `@forge/resolver` for the panel's backend functions in `src/index.js`.
- `rovo:mcp` module with five `action` entries in `manifest.yml`.
- Deterministic rules in plain JavaScript. No LLM calls.
- Scopes: `read:jira-work`, `write:jira-work`, `read:page:confluence`, `write:page:confluence`, `read:space:confluence`, `write:space:confluence` (used only by Seed demo to create the demo space).

## Project layout

```
manifest.yml              Forge modules, functions, scopes
src/index.js              Panel resolver (getPanelData, reverify, seedDemo)
src/tools.js              The five MCP tools
src/compiler.js           Collects evidence and computes the fingerprint
src/evaluate.js           Rules, verdicts, freshness, verification log
src/seed.js               Seed demo scenario
static/hello-world/       Custom UI panel (React)
```

The panel folder keeps the name `hello-world` from the Forge template.

## Local setup

Requirements: Node.js, the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/), and an Atlassian Cloud site with Jira and Confluence where you can install apps.

1. Install dependencies:

   ```
   npm install
   cd static/hello-world
   npm install
   ```

2. Build the panel (still in `static/hello-world`):

   ```
   npm run build
   cd ../..
   ```

3. Register the app under your own account. The `app.id` in `manifest.yml` belongs to the original author, so you cannot deploy to it. `forge register` replaces it with a new ID:

   ```
   forge register
   ```

4. Check, deploy and install:

   ```
   forge lint
   forge deploy
   forge install --product jira --site <your-site>.atlassian.net
   ```

   Confluence scopes are used to read and create decision pages. If you change scopes later, run `forge deploy` and then `forge install --upgrade`.

5. Open any Jira issue and find the **VerdictForge** panel. Press **Seed demo** to create the demo scenario.

Use `forge tunnel` for live development, and `forge logs` to read app logs.

## Limits

- The verification log lives in an issue property. Anyone who can edit the issue can edit that property, so it is a log and not tamper-proof evidence.
- Decision matching is rule-based. It compares values for the same subject in `Decision:` lines. It does not interpret free-form prose.
- Secret detection uses a small set of patterns and can miss secrets or flag harmless text.
- The log update is read-then-write. Two checks at the same moment can drop one history entry.
