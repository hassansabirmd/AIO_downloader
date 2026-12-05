import { useEffect, useState } from 'react';
import { Button, Field, Link, MessageBar, MessageBarBody, Select, Spinner } from '@fluentui/react-components';
import { CopyRegular, PlayRegular } from '@fluentui/react-icons';
import type { ScriptDef, ScriptTestResult } from '@shared/types';
import { api } from '../api';
import { useApp } from '../store';
import { copyText, notify } from '../ui';
import { errorText, PathField, Section } from '../components/common';
import { LogView } from '../components/DetailsPanel';

/** Runs one hook of a configured script against a sample file and shows exactly what came back. */
export function ScriptsPage() {
  const settings = useApp((s) => s.settings)!;
  const arg = useApp((s) => s.pageArg);
  const scripts = settings.plugins.script.scripts;
  const [scriptId, setScriptId] = useState(arg || settings.plugins.script.defaultScriptId || scripts[0]?.id || '');
  const [hook, setHook] = useState<'transform' | 'beforeDownload'>('transform');
  const [sample, setSample] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ScriptTestResult | null>(null);
  useEffect(() => {
    if (arg && scripts.some((s) => s.id === arg)) setScriptId(arg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arg]);
  const def: ScriptDef | undefined = scripts.find((s) => s.id === scriptId);

  const run = async () => {
    if (!def) return;
    setRunning(true);
    setResult(null);
    try {
      setResult(await api.testScript(def, hook, sample));
    } catch (err) {
      notify('error', 'The test could not be started', errorText(err));
    } finally {
      setRunning(false);
    }
  };

  const json = result ? JSON.stringify(result.result ?? null, null, 2) : '';
  return (
    <div className="page">
      <div className="page-inner">
        <h1>Script tester</h1>
        <p className="lead">
          Runs a script the same way the download pipeline does, against a copy of a sample file in a temporary folder. Nothing is uploaded, logged or moved into your download folder. See the{' '}
          <Link onClick={() => useApp.getState().setPage('help', 'scripting')}>scripting guide</Link> for the contract.
        </p>
        {scripts.length === 0 ? (
          <MessageBar intent="info">
            <MessageBarBody>
              No scripts are configured. Add one under <Link onClick={() => useApp.getState().setPage('plugins')}>Plugins → User scripts</Link>.
            </MessageBarBody>
          </MessageBar>
        ) : (
          <>
            <Section title="Test run">
              <div className="grid2">
                <Field label="Script">
                  <Select value={scriptId} onChange={(_, d) => setScriptId(d.value)}>
                    {scripts.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.mode === 'js' ? 'JavaScript' : 'command'})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Hook" hint={hook === 'transform' ? 'Called with the finished file(s); may encrypt, rename, move into nested folders.' : 'Called before the download starts; may rename, add headers or skip.'}>
                  <Select value={hook} onChange={(_, d) => setHook(d.value as typeof hook)}>
                    <option value="transform">transform — after download</option>
                    <option value="beforeDownload">beforeDownload — before the download starts</option>
                  </Select>
                </Field>
              </div>
              <PathField label="Sample file" hint="Optional. A copy is handed to the script; without one a small generated file is used." file value={sample} placeholder="(generated 256 KB sample)" onChange={setSample} />
              {def ? (
                <div className="muted small mono" style={{ overflowWrap: 'anywhere' }}>
                  {def.mode === 'js' ? 'module' : 'command'}: {def.target}
                  {Object.keys(def.params).length ? ` · params: ${Object.keys(def.params).join(', ')}` : ''} · timeout {def.timeoutSec || '∞'} s
                </div>
              ) : null}
              <div className="row">
                <Button appearance="primary" icon={running ? <Spinner size="tiny" /> : <PlayRegular />} disabled={!def} disabledFocusable={running} onClick={run}>
                  {running ? 'Running…' : 'Run test'}
                </Button>
                {!settings.plugins.script.enabled ? <Button onClick={() => useApp.getState().setPage('plugins')}>The script plugin is turned off — open Plugins</Button> : null}
              </div>
            </Section>
            {result && (
              <Section
                title={result.ok ? 'Result' : 'Failed'}
                desc={`exit code ${result.exitCode} · ${result.durationMs} ms`}
                actions={
                  <Button size="small" icon={<CopyRegular />} onClick={() => void copyText(json, 'Result copied')}>
                    Copy result
                  </Button>
                }
              >
                {!result.ok && (
                  <MessageBar intent="error" layout="multiline">
                    <MessageBarBody style={{ overflowWrap: 'anywhere' }}>{result.error}</MessageBarBody>
                  </MessageBar>
                )}
                <Field label="Command">
                  <pre className="codebox mono">{result.commandLine}</pre>
                </Field>
                <Field label="Returned result">
                  <pre className="codebox mono" style={{ maxHeight: 320 }}>
                    {json}
                  </pre>
                </Field>
                <Field label={`Log (${result.log.length} lines)`}>
                  <div className="codebox" style={{ maxHeight: 260 }}>
                    {result.log.length ? <LogView lines={result.log} follow={false} /> : <span className="muted">The script did not log anything.</span>}
                  </div>
                </Field>
              </Section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
