/**
 * VerdictForge issue panel (Custom UI), v2 design.
 *
 * Layout, top to bottom:
 *   1. Verdict hero: a filled band tinted by the verdict (READY, AT RISK,
 *      CONFLICT, STALE or NOT VERIFIED) with the VerdictForge label, the issue
 *      key, a status icon, the verdict word, the freshness line and Re-verify.
 *   2. Evidence: one card per finding (status pill, rule, message, sources).
 *   3. Recent checks: a timeline of the last verifications from the log.
 *   4. Demo scenario: the Seed demo button and the result of the last run.
 *   5. Footer: the honesty rule.
 *
 * Data comes from the resolver in src/index.js:
 *   getPanelData  read-only; runs on load and whenever Jira reports an issue change
 *   reverify      runs only when the user presses Re-verify; writes one record
 *   seedDemo      runs only when the user presses Seed demo
 *
 * Only the presentation changed in v2. Resolver calls, data and behavior are
 * the same as before. Styling is in App.css (Atlassian tokens for surfaces and
 * text, the VerdictForge indigo accent and verdict tints on top).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { events, invoke, router } from '@forge/bridge';
import './App.css';

// ---------- formatting helpers ----------

/** Maps a verdict or stamp word to its tone (used for colors). */
function toneOf(word) {
  switch (word) {
    case 'READY':
      return 'ready';
    case 'AT RISK':
      return 'risk';
    case 'CONFLICT':
      return 'conflict';
    case 'STALE':
      return 'stale';
    default:
      return 'neutral';
  }
}

/** Maps a finding status to its tone. */
function statusToneOf(status) {
  switch (status) {
    case 'Verified':
      return 'ready';
    case 'At risk':
      return 'risk';
    case 'Conflict':
      return 'conflict';
    default:
      return 'neutral';
  }
}

/**
 * Formats an ISO timestamp as "2026-01-15 10:00 UTC". UTC is used on purpose,
 * so every viewer sees the same value as the stored record.
 */
function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso || 'unknown';
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

// ---------- icons (inline SVG, inherit currentColor) ----------

const svgProps = {
  viewBox: '0 0 20 20',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': 'true',
  focusable: 'false',
};

/** Glyph shown in the hero's status circle, one per verdict. */
function VerdictGlyph({ word }) {
  switch (toneOf(word)) {
    case 'ready':
      return (
        <svg {...svgProps} width="16" height="16">
          <path d="M5 10.5l3.2 3.2L15 7" />
        </svg>
      );
    case 'risk':
      return (
        <svg {...svgProps} width="16" height="16">
          <path d="M10 5.5v5.5" />
          <path d="M10 14.6v.1" />
        </svg>
      );
    case 'conflict':
      return (
        <svg {...svgProps} width="16" height="16">
          <path d="M6.5 6.5l7 7M13.5 6.5l-7 7" />
        </svg>
      );
    case 'stale':
      return (
        <svg {...svgProps} width="16" height="16" strokeWidth="1.9">
          <circle cx="10" cy="10" r="6" />
          <path d="M10 6.8v3.5l2.3 1.4" />
        </svg>
      );
    default:
      return (
        <svg {...svgProps} width="16" height="16">
          <path d="M6.5 10h7" />
        </svg>
      );
  }
}

/** The VerdictForge mark: a "V" in an indigo rounded square. */
function BrandMark() {
  return (
    <span className="vf-brand__mark" aria-hidden="true">
      <svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" focusable="false">
        <path d="M5 5.5l4 7.5 4-7.5" />
      </svg>
    </span>
  );
}

function ShieldIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M8 1.8l5 1.9v4c0 3-2.1 5.4-5 6.5-2.9-1.1-5-3.5-5-6.5v-4z" />
      <path d="M5.8 8.1l1.6 1.6 2.9-3" />
    </svg>
  );
}

function SparkIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M8 1.8v3.4M8 10.8v3.4M1.8 8h3.4M10.8 8h3.4M3.6 3.6l2.2 2.2M10.2 10.2l2.2 2.2M12.4 3.6l-2.2 2.2M5.8 10.2l-2.2 2.2" />
    </svg>
  );
}

// ---------- small components ----------

/** A source reference: monospace code pill opened through the Forge router. */
function SourceLink({ source, inline = false }) {
  const open = (event) => {
    event.preventDefault();
    router.open(source.href);
  };
  return (
    <a className={inline ? 'vf-link' : 'vf-code'} href={source.href} onClick={open} title={source.label}>
      {source.label}
    </a>
  );
}

/** Filled tinted pill with a status dot. */
function StatusPill({ tone, children }) {
  return (
    <span className={`vf-pill vf-tone--${tone}`}>
      <span className="vf-pill__dot" aria-hidden="true" />
      {children}
    </span>
  );
}

const Sep = () => <span className="vf-sep" aria-hidden="true" />;

/** The freshness line(s) inside the hero band. */
function Freshness({ data }) {
  const { freshness, record, liveVerdict, logError } = data;

  if (freshness === 'current') {
    return (
      <p className="vf-hero__meta">
        <StatusPill tone="ready">Current</StatusPill>
        <Sep />
        <span>Verified </span>
        <time className="vf-mono" dateTime={record.timestamp}>{formatTime(record.timestamp)}</time>
        <Sep />
        <span>by </span>
        <span className="vf-tag">{record.caller}</span>
      </p>
    );
  }

  if (freshness === 'stale') {
    return (
      <>
        <p className="vf-hero__meta">
          <StatusPill tone="stale">STALE</StatusPill>
          <Sep />
          <span>Recorded </span>
          <strong className={`vf-inline-verdict vf-tone--${toneOf(record.verdict)}`}>{record.verdict}</strong>
          <Sep />
          <time className="vf-mono" dateTime={record.timestamp}>{formatTime(record.timestamp)}</time>
          <Sep />
          <span>by </span>
          <span className="vf-tag">{record.caller}</span>
        </p>
        <p className="vf-hero__note">Inputs changed since this verification. Re-verify to record a new verdict.</p>
      </>
    );
  }

  if (freshness === 'unreadable') {
    return (
      <>
        <p className="vf-hero__meta">
          <StatusPill tone="neutral">Log unreadable</StatusPill>
          <Sep />
          <span>Live result </span>
          <strong className={`vf-inline-verdict vf-tone--${toneOf(liveVerdict)}`}>{liveVerdict}</strong>
          <span>, not recorded</span>
        </p>
        <p className="vf-hero__note vf-mono">{logError}</p>
      </>
    );
  }

  // freshness === 'none'
  return (
    <p className="vf-hero__meta">
      <StatusPill tone="neutral">Not yet verified</StatusPill>
      <Sep />
      <span>Live result </span>
      <strong className={`vf-inline-verdict vf-tone--${toneOf(liveVerdict)}`}>{liveVerdict}</strong>
      <span>, not recorded</span>
    </p>
  );
}

/** The verdict hero band at the top. */
function Hero({ data, busy, onReverify }) {
  const tone = toneOf(data.stamp);
  return (
    <section className={`vf-hero vf-hero--${tone} vf-tone--${tone}`} aria-label="Verdict">
      <div className="vf-hero__top">
        <p className="vf-brand">
          <BrandMark />
          <span className="vf-brand__name">VerdictForge</span>
          <span className="vf-tag">{data.issueKey}</span>
        </p>
        <button type="button" className="vf-btn vf-btn--primary" onClick={onReverify} disabled={busy} aria-busy={busy}>
          {busy ? <span className="vf-btn__spinner" aria-hidden="true" /> : null}
          {busy ? 'Verifying…' : 'Re-verify'}
        </button>
      </div>
      <div className="vf-hero__verdict">
        <span className="vf-hero__icon">
          <VerdictGlyph word={data.stamp} />
        </span>
        <p className="vf-hero__word" role="status" aria-live="polite">
          {data.stamp}
        </p>
      </div>
      <Freshness data={data} />
      {data.writeError ? (
        <p className="vf-hero__note vf-hero__note--warn">
          Record not written: <span className="vf-mono">{data.writeError}</span>
        </p>
      ) : null}
    </section>
  );
}

/** One finding card. Conflict cards get a red accent bar (see App.css). */
function FindingCard({ finding }) {
  const tone = statusToneOf(finding.status);
  return (
    <li className={`vf-card vf-tone--${tone}${tone === 'conflict' ? ' vf-card--accent' : ''}`}>
      <div className="vf-card__head">
        <StatusPill tone={tone}>{finding.status}</StatusPill>
        <p className="vf-card__rule">{finding.rule}</p>
      </div>
      <p className="vf-card__msg">{finding.text}</p>
      {finding.sources && finding.sources.length > 0 ? (
        <p className="vf-card__sources">
          {finding.sources.map((s) => (
            <SourceLink key={s.href + s.label} source={s} />
          ))}
        </p>
      ) : null}
    </li>
  );
}

/** The recent checks timeline. */
function RecentChecks({ history }) {
  return (
    <section className="vf-section" aria-labelledby="vf-recent-title">
      <div className="vf-section__head">
        <h2 className="vf-section__title" id="vf-recent-title">
          Recent checks
          <span className="vf-count">{history.length}</span>
        </h2>
        <span className="vf-section__meta">Last 5</span>
      </div>
      {history.length === 0 ? (
        <p className="vf-empty">No verifications recorded yet.</p>
      ) : (
        <ol className="vf-timeline">
          {history.map((h, i) => (
            <li className={`vf-tl vf-tone--${toneOf(h.verdict)}${i === 0 ? ' vf-tl--latest' : ''}`} key={`${h.timestamp}-${i}`}>
              <span className="vf-tl__dot" aria-hidden="true" />
              <div className="vf-tl__body">
                <span className="vf-tl__verdict">{h.verdict}</span>
                <time className="vf-mono vf-tl__time" dateTime={h.timestamp}>
                  {formatTime(h.timestamp)}
                </time>
                <span className="vf-tag">{h.caller}</span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Footer() {
  return (
    <footer className="vf-footer">
      <span className="vf-footer__mark">
        <ShieldIcon />
      </span>
      Deterministic checks. Missing evidence is never a pass.
    </footer>
  );
}

/** Pill tone and label for a seed step status. */
const SEED_STATUS = {
  created: { tone: 'ready', label: 'Created' },
  existing: { tone: 'neutral', label: 'Existing' },
  skipped: { tone: 'risk', label: 'Skipped' },
  failed: { tone: 'conflict', label: 'Failed' },
};

/**
 * The demo scenario card: the Seed demo button and, after a run, one row per
 * step with its real outcome. Shows exactly what the resolver reported: a step
 * is only "Created" when the API confirmed it.
 */
function DemoScenario({ projectKey }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const onSeed = () => {
    setBusy(true);
    setError(null);
    invoke('seedDemo')
      .then((r) => setResult(r))
      .catch(() => setError('Seed demo could not run. Nothing is known to have been created; check the project before retrying.'))
      .finally(() => setBusy(false));
  };

  let summary = null;
  if (result && !result.error) {
    if (result.existing) {
      summary = 'The demo scenario already exists. Nothing new was created.';
    } else if (result.ok) {
      summary = 'Demo scenario ready.';
    } else {
      summary = 'Some steps failed. Rows below show what was and was not created.';
    }
  }

  return (
    <section className="vf-demo" aria-labelledby="vf-demo-title">
      <div className="vf-section__head">
        <h2 className="vf-demo__title" id="vf-demo-title">
          <span className="vf-demo__mark">
            <SparkIcon />
          </span>
          Demo scenario
        </h2>
        <button type="button" className="vf-btn vf-btn--accent-outline" onClick={onSeed} disabled={busy} aria-busy={busy}>
          {busy ? <span className="vf-btn__spinner" aria-hidden="true" /> : null}
          {busy ? 'Seeding…' : 'Seed demo'}
        </button>
      </div>
      <p className="vf-demo__text">
        Creates a blocker, a main issue and a decision page labelled <span className="vf-tag">verdictforge-demo</span>
        {projectKey ? (
          <>
            {' '}in project <span className="vf-tag">{projectKey}</span>
          </>
        ) : null}
        , or reuses the ones that already exist. If no Confluence space accepts the page, it creates a{' '}
        <span className="vf-tag">VerdictForge Demo</span> space for it.
      </p>

      {error ? (
        <p className="vf-alert" role="alert">{error}</p>
      ) : null}
      {result && result.error ? (
        <p className="vf-alert" role="alert">{result.error}</p>
      ) : null}

      {result && !result.error ? (
        <>
          <p className="vf-demo__summary" role="status">{summary}</p>
          <ol className="vf-cards">
            {result.steps.map((s) => {
              const st = SEED_STATUS[s.status] || SEED_STATUS.failed;
              return (
                <li className={`vf-card vf-tone--${st.tone}${st.tone === 'conflict' ? ' vf-card--accent' : ''}`} key={s.id}>
                  <div className="vf-card__head">
                    <StatusPill tone={st.tone}>{st.label}</StatusPill>
                    <p className="vf-card__rule">{s.title}</p>
                  </div>
                  <p className="vf-card__msg">{s.detail}</p>
                  {s.ref ? (
                    <p className="vf-card__sources">
                      <SourceLink source={s.ref} />
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
          {result.mainKey ? (
            <p className="vf-demo__next">
              Open <SourceLink inline source={{ label: result.mainKey, href: `/browse/${result.mainKey}` }} /> and press
              Re-verify to record its first verdict.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// ---------- the panel ----------

function App() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  // Ignore results from an older request if a newer one has started.
  const requestId = useRef(0);

  const run = useCallback((fn) => {
    const id = ++requestId.current;
    return invoke(fn)
      .then((result) => {
        if (id === requestId.current) {
          setData(result);
          setLoadError(null);
        }
      })
      .catch(() => {
        if (id === requestId.current) {
          setLoadError('The panel could not load VerdictForge data. Reload the issue to try again.');
        }
      });
  }, []);

  useEffect(() => {
    // Read-only load. Viewing the panel never writes a record.
    run('getPanelData');
    const subscription = events.on('JIRA_ISSUE_CHANGED', () => run('getPanelData'));
    return () => {
      subscription.then((s) => s.unsubscribe());
    };
  }, [run]);

  const onReverify = () => {
    setBusy(true);
    run('reverify').finally(() => setBusy(false));
  };

  if (loadError) {
    return (
      <main className="vf">
        <div className="vf-alert" role="alert">
          <p className="vf-alert__title">VerdictForge is unavailable</p>
          <p>{loadError}</p>
        </div>
        <Footer />
      </main>
    );
  }

  if (!data) {
    return (
      <main className="vf" aria-busy="true">
        <section className="vf-hero vf-hero--neutral vf-tone--neutral" aria-label="Verdict">
          <div className="vf-hero__top">
            <p className="vf-brand">
              <BrandMark />
              <span className="vf-brand__name">VerdictForge</span>
            </p>
          </div>
          <div className="vf-hero__verdict">
            <span className="vf-skeleton" style={{ width: 30, height: 30, borderRadius: '50%' }} />
            <span className="vf-skeleton" style={{ width: 160, height: 28 }} />
          </div>
          <p className="vf-hero__meta">Compiling evidence…</p>
        </section>
        <ol className="vf-cards" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <li className="vf-card" key={i}>
              <span className="vf-skeleton" style={{ width: '38%', height: 14 }} />
              <span className="vf-skeleton" style={{ width: '82%', height: 12, marginTop: 12 }} />
            </li>
          ))}
        </ol>
        <Footer />
      </main>
    );
  }

  if (data.error) {
    return (
      <main className="vf">
        <div className="vf-alert" role="alert">
          <p className="vf-alert__title">No verdict</p>
          <p>{data.error}</p>
        </div>
        <Footer />
      </main>
    );
  }

  const live = data.freshness !== 'current';
  return (
    <main className="vf">
      <Hero data={data} busy={busy} onReverify={onReverify} />

      <section className="vf-section" aria-labelledby="vf-evidence-title">
        <div className="vf-section__head">
          <h2 className="vf-section__title" id="vf-evidence-title">
            Evidence
            <span className="vf-count">{data.findings.length}</span>
          </h2>
          <span className="vf-section__meta">
            {live ? <span className="vf-live">Live, not recorded</span> : 'Matches the recorded verdict'}
          </span>
        </div>
        <ol className="vf-cards">
          {data.findings.map((f, i) => (
            <FindingCard key={`${f.rule}-${i}`} finding={f} />
          ))}
        </ol>
      </section>

      <RecentChecks history={data.history || []} />
      <DemoScenario projectKey={data.projectKey} />
      <Footer />
    </main>
  );
}

export default App;
