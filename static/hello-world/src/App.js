import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@forge/bridge';
import './App.css';

const initialForm = {
  sourceSiteUrl: '',
  sourceEmail: '',
  sourceApiToken: '',
  targetSiteUrl: '',
  targetEmail: '',
  targetApiToken: '',
  spaceKeys: '',
  mode: 'dry-run',
  include: {
    attachments: true,
    comments: true,
    labels: true,
    reactions: true,
    macros: true
  }
};

function App() {
  const [form, setForm] = useState(initialForm);
  const [assessment, setAssessment] = useState(null);
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [sourceSpaces, setSourceSpaces] = useState([]);
  const [loadingSpaces, setLoadingSpaces] = useState(false);
  const [spaceLoadError, setSpaceLoadError] = useState('');
  const [spaceDropdownOpen, setSpaceDropdownOpen] = useState(false);
 
  const isSourceReady = useMemo(() => {
    return form.sourceSiteUrl
      && form.sourceEmail
      && form.sourceApiToken;
  }, [form.sourceSiteUrl, form.sourceEmail, form.sourceApiToken]);

  const selectedSpaceKeys = useMemo(() => parseSelectedSpaceKeys(form.spaceKeys), [form.spaceKeys]);

  const isReady = useMemo(() => {
    return form.sourceSiteUrl
      && form.sourceEmail
      && form.sourceApiToken
      && form.targetSiteUrl
      && form.targetEmail
      && form.targetApiToken
      && form.spaceKeys.trim();
  }, [form]);

  async function loadSourceSpaces() {
    setLoadingSpaces(true);
    setSpaceLoadError('');

    try {
      const result = await invoke('listSourceSpaces', sanitizePayload(form));
      setSourceSpaces(result.spaces || []);
    } catch (caught) {
      setSourceSpaces([]);
      setSpaceLoadError(caught?.message || 'Unable to load spaces from the source site.');
    } finally {
      setLoadingSpaces(false);
    }
  }

  useEffect(() => {
    if (!isSourceReady) {
      setSourceSpaces([]);
      setSpaceLoadError('');
      setSpaceDropdownOpen(false);
      return;
    }

    loadSourceSpaces();
  }, [form.sourceSiteUrl, form.sourceEmail, form.sourceApiToken, isSourceReady]);

  async function run(action) {
    setBusyAction(action);
    setError('');

    try {
      const payload = sanitizePayload(form);
      if (action === 'assess') {
        const result = await invoke('assessMigration', payload);
        setAssessment(result);
        setReport(null);
      } else {
        const result = await invoke('runMigration', payload);
        setReport(result);
      }
    } catch (caught) {
      setError(caught?.message || 'Migration request failed.');
    } finally {
      setBusyAction('');
    }
  }

  return (
    <main className="app-shell">
      <section className="masthead">
        <div>
          <p className="eyebrow">Forge migration console</p>
          <h1>Confluence-to-Confluence Migration</h1>
          <p className="masthead-copy">Move selected Confluence spaces with clearer assessment and reporting.</p>
        </div>
      </section>

      <section className="workspace">
        <form className="panel controls" onSubmit={(event) => event.preventDefault()}>
          <div className="section-heading">
            <h2>Connection</h2>
            <span>{isReady ? 'Ready' : 'Needs credentials'}</span>
          </div>

          <div className="two-column">
            <CredentialGroup
              title="Source"
              prefix="source"
              form={form}
              onChange={setForm}
            />
            <CredentialGroup
              title="Target"
              prefix="target"
              form={form}
              onChange={setForm}
            />
          </div>

          <div className="migration-options">
            <label className="wide-field">
              Select spaces to migrate
              <div className="space-dropdown">
                <button
                  type="button"
                  className="select-trigger"
                  disabled={!isSourceReady || loadingSpaces || sourceSpaces.length === 0}
                  onClick={() => setSpaceDropdownOpen((current) => !current)}
                >
                  <span>{selectedSpaceKeys.length > 0 ? formatSelectedSpaceKeys(form.spaceKeys) : loadingSpaces ? 'Loading spaces...' : 'Select spaces'}</span>
                  <span className={`select-caret ${spaceDropdownOpen ? 'open' : ''}`}>▾</span>
                </button>
                {spaceDropdownOpen && sourceSpaces.length > 0 && (
                  <div className="select-menu">
                    <div className="select-menu-header">All spaces</div>
                    <div className="select-options">
                      {sourceSpaces.map((space) => (
                        <label key={space.key} className="select-option">
                          <input
                            type="checkbox"
                            checked={selectedSpaceKeys.includes(space.key)}
                            onChange={() => {
                              updateField(setForm, 'spaceKeys', toggleSpaceSelection(selectedSpaceKeys, space.key).join(', '));
                            }}
                          />
                          <span>{space.name}</span>
                          <small>{space.key}</small>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <span className="field-hint">
                Select one or more spaces from the source instance.
              </span>
              <span className="field-hint">
                Selected keys: {formatSelectedSpaceKeys(form.spaceKeys)}
              </span>
              <div className="inline-actions">
                <button
                  type="button"
                  className="secondary-action"
                  disabled={!isSourceReady || loadingSpaces}
                  onClick={loadSourceSpaces}
                >
                  {loadingSpaces ? 'Refreshing...' : 'Refresh spaces'}
                </button>
              </div>
              {spaceLoadError && <span className="field-hint">{spaceLoadError}</span>}
            </label>
            <label className="wide-field">
              Manual space keys fallback
              <input
                value={form.spaceKeys}
                placeholder="ABC, DEF"
                onChange={(event) => updateField(setForm, 'spaceKeys', event.target.value)}
              />
              <span className="field-hint">Use comma-separated keys only if the dropdown cannot list spaces on the source site.</span>
            </label>
            <label className="mode-field">
              Mode
              <select
                value={form.mode}
                onChange={(event) => updateField(setForm, 'mode', event.target.value)}
              >
                <option value="dry-run">Dry run</option>
                <option value="migrate">Migrate</option>
              </select>
            </label>
          </div>

          <fieldset className="feature-grid">
            <legend>Content types</legend>
            <FeatureToggle label="Attachments" name="attachments" form={form} onChange={setForm} />
            <FeatureToggle label="Comments" name="comments" form={form} onChange={setForm} />
            <FeatureToggle label="Labels" name="labels" form={form} onChange={setForm} />
            <FeatureToggle label="Reactions report" name="reactions" form={form} onChange={setForm} />
            <FeatureToggle label="Macros" name="macros" form={form} onChange={setForm} />
          </fieldset>
          <p className="panel-footnote">Reactions cannot be replayed on the target site. When enabled, the app captures them in the report only.</p>

          {error && <div className="error-box">{error}</div>}

          <div className="button-row">
            <button type="button" disabled={!isReady || busyAction} onClick={() => run('assess')}>
              {busyAction === 'assess' ? 'Assessing...' : 'Assess'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!isReady || busyAction}
              onClick={() => run('migrate')}
            >
              {busyAction === 'migrate' ? 'Running...' : form.mode === 'migrate' ? 'Run Migration' : 'Run Dry Run'}
            </button>
          </div>
        </form>

        <section className="results">
          <AssessmentPanel assessment={assessment} />
          <ReportPanel report={report} />
        </section>
      </section>
    </main>
  );
}

function CredentialGroup({ title, prefix, form, onChange }) {
  const fieldPrefix = prefix === 'source' ? 'source' : 'target';

  return (
    <div className="credential-group">
      <h3>{title}</h3>
      <label>
        Site URL
        <input
          value={form[`${fieldPrefix}SiteUrl`]}
          placeholder={`${title.toLowerCase()}.atlassian.net`}
          onChange={(event) => updateField(onChange, `${fieldPrefix}SiteUrl`, event.target.value)}
        />
      </label>
      <label>
        Email
        <input
          type="email"
          value={form[`${fieldPrefix}Email`]}
          onChange={(event) => updateField(onChange, `${fieldPrefix}Email`, event.target.value)}
        />
      </label>
      <label>
        API token
        <input
          type="password"
          value={form[`${fieldPrefix}ApiToken`]}
          onChange={(event) => updateField(onChange, `${fieldPrefix}ApiToken`, event.target.value)}
        />
      </label>
    </div>
  );
}

function FeatureToggle({ label, name, form, onChange }) {
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={form.include[name]}
        onChange={(event) => {
          onChange((current) => ({
            ...current,
            include: {
              ...current.include,
              [name]: event.target.checked
            }
          }));
        }}
      />
      <span>{label}</span>
    </label>
  );
}

function AssessmentPanel({ assessment }) {
  if (!assessment) {
    return (
      <div className="panel empty-state">
        <h2>Assessment</h2>
        <p>Connect both sites and assess the selected spaces before running the migration.</p>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="section-heading">
        <h2>Assessment</h2>
        <span>{assessment.pageLimit ? `${assessment.pageLimit} page window` : 'All pages'}</span>
      </div>
      <div className="space-list">
        {assessment.spaces.map((space) => (
          <article key={space.key} className="space-card">
            <div>
              <h3>{space.key}</h3>
              <p>{space.name}</p>
            </div>
            <div className="metric-grid">
              <Metric label="Pages" value={space.pages} />
              <Metric label="Attachments" value={space.attachments} />
              <Metric label="Comments" value={space.comments} />
              <Metric label="Reactions found" value={space.reactions} />
            </div>
            <span className={space.existsInTarget ? 'flag neutral' : 'flag'}>{space.existsInTarget ? 'Existing target space' : 'Will create space'}</span>
            {space.warnings?.length > 0 && (
              <ul className="notes warning">
                {space.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            )}
          </article>
        ))}
      </div>
      <ul className="notes">
        {assessment.notes.map((note) => <li key={note}>{note}</li>)}
      </ul>
    </div>
  );
}

function ReportPanel({ report }) {
  if (!report) {
    return null;
  }

  const spaces = Object.values(report.spaces);

  return (
    <div className="panel">
      <div className="section-heading">
        <h2>Migration Report</h2>
        <span>{report.mode}</span>
      </div>
      {spaces.map((space) => (
        <article key={space.key} className="report-space">
          <div className="section-heading">
            <h3>{space.key}</h3>
            <span>{space.name}</span>
          </div>
          <div className="metric-grid wide">
            <Metric label="Spaces" value={space.created.spaces} />
            <Metric label="Pages" value={space.created.pages} />
            <Metric label="Attachments" value={space.created.attachments} />
            <Metric label="Comments" value={space.created.comments} />
            <Metric label="Labels" value={space.created.labels} />
            <Metric label="Reactions captured" value={space.created.reactions} />
            <Metric label="Pages reused" value={space.reused?.pages || 0} />
          </div>
          {space.warnings.length > 0 && (
            <ul className="notes warning">
              {space.warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          )}
          {space.macroWarnings.length > 0 && (
            <details>
              <summary>Macro review ({space.macroWarnings.length})</summary>
              <ul className="notes">
                {space.macroWarnings.slice(0, 12).map((warning, index) => (
                  <li key={`${warning.pageId}-${warning.macro}-${index}`}>{warning.pageTitle}: {warning.macro}</li>
                ))}
              </ul>
            </details>
          )}
          {space.reactions.length > 0 && (
            <details>
              <summary>Reaction capture ({space.reactions.length} pages)</summary>
              <ul className="notes">
                {space.reactions.slice(0, 12).map((reaction, index) => (
                  <li key={`${reaction.sourcePageId}-${reaction.targetPageId}-${index}`}>
                    {reaction.pageTitle || `Source page ${reaction.sourcePageId}`}: {reaction.accountIds.length > 0 ? reaction.accountIds.join(', ') : `${reaction.count} reactions captured`}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </article>
      ))}
    </div>
  );
}

function Metric({ label, value }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function updateField(setForm, field, value) {
  setForm((current) => ({
    ...current,
    [field]: value
  }));
}

function parseSelectedSpaceKeys(value) {
  return String(value || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

function formatSelectedSpaceKeys(value) {
  const keys = parseSelectedSpaceKeys(value);
  return keys.length > 0 ? keys.join(', ') : 'None selected';
}

function toggleSpaceSelection(selectedKeys, key) {
  return selectedKeys.includes(key)
    ? selectedKeys.filter((candidate) => candidate !== key)
    : [...selectedKeys, key];
}

function sanitizePayload(form) {
  return {
    ...form,
    sourceSiteUrl: form.sourceSiteUrl.trim(),
    sourceEmail: form.sourceEmail.trim(),
    sourceApiToken: form.sourceApiToken.trim(),
    targetSiteUrl: form.targetSiteUrl.trim(),
    targetEmail: form.targetEmail.trim(),
    targetApiToken: form.targetApiToken.trim(),
    spaceKeys: form.spaceKeys.trim()
  };
}

export default App;
