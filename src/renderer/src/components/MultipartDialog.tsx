import { useMemo, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody, Select, Spinner, Tab, TabList, Textarea } from '@fluentui/react-components';
import { SearchInfoRegular } from '@fluentui/react-icons';
import { defaultFileOptions, defaultRequest } from '@shared/defaults';
import { parseLinks } from '@shared/links';
import { generateParts, groupParts, matchPart, outputNameFor, PART_PATTERNS } from '@shared/patterns';
import type { JoinOptions, PostOptions, RequestOptions } from '@shared/types';
import { fileNameFromUrl, formatBytes } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { notify } from '../ui';
import { AddButtons, initialPost, PresetSelect } from './AddLinksDialog';
import { errorText } from './common';
import { PostEditor, RequestEditor } from './RequestEditor';

type TabId = 'parts' | 'request' | 'post';
const CUSTOM_REGEX = 'custom-regex';
const CUSTOM_TEMPLATE = 'custom-template';

/** Describes how a set of split files is found and what happens once all parts are there. */
export function MultipartDialog() {
  const settings = useApp((s) => s.settings)!;
  const close = () => useApp.getState().openDialog(null);
  const [tab, setTab] = useState<TabId>('parts');
  const [mode, setMode] = useState<'generate' | 'list'>('generate');
  const [sample, setSample] = useState('');
  const [patternId, setPatternId] = useState('auto');
  const [custom, setCustom] = useState('');
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(2);
  const [listText, setListText] = useState('');
  const [joinChoice, setJoinChoice] = useState<'auto' | JoinOptions['mode']>('auto');
  const [nameOverride, setNameOverride] = useState('');
  const [keepParts, setKeepParts] = useState(false);
  const [password, setPassword] = useState('');
  const [request, setRequest] = useState<RequestOptions>(defaultRequest);
  const [post, setPost] = useState<PostOptions>(() => initialPost(settings));
  const [saveDir, setSaveDir] = useState('');
  const [subDir, setSubDir] = useState('');
  const [preset, setPreset] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<{ count: number; bytes: number } | null>(null);

  const isCustom = patternId === CUSTOM_REGEX || patternId === CUSTOM_TEMPLATE;
  const fixedPattern = patternId === 'auto' || isCustom ? undefined : patternId;
  const customOpt = patternId === CUSTOM_REGEX ? { regex: custom } : patternId === CUSTOM_TEMPLATE ? { template: custom } : undefined;

  const plan = useMemo(() => {
    if (mode === 'generate') {
      const url = sample.trim();
      if (!url) return { urls: [] as string[], error: '', detected: '', joinMode: 'concat' as const, outputName: '', missing: [] as number[] };
      const match = isCustom ? null : matchPart(url, fixedPattern);
      const gen = generateParts(url, { patternId: fixedPattern, from, to, custom: customOpt });
      const pattern = PART_PATTERNS.find((p) => p.id === (match?.patternId ?? fixedPattern));
      const outputName = isCustom ? fileNameFromUrl(url).replace(/[._-]?(part)?\d+$/i, '') || 'joined.bin' : outputNameFor(url, fixedPattern);
      return { urls: gen.urls, error: gen.error || (!match && !isCustom ? 'This link does not match the chosen pattern. Pick another pattern or use a custom one.' : ''), detected: pattern?.label ?? '', joinMode: pattern?.joinMode ?? ('concat' as const), outputName, missing: [] as number[] };
    }
    const urls = parseLinks(listText).map((e) => e.url);
    if (!urls.length) return { urls, error: '', detected: '', joinMode: 'concat' as const, outputName: '', missing: [] as number[] };
    const g = groupParts(urls, { patternId: fixedPattern, customRegex: patternId === CUSTOM_REGEX ? custom : undefined });
    const best = [...g.groups].sort((a, b) => b.urls.length - a.urls.length)[0];
    if (!best || best.urls.length < 2) {
      // No numbering recognised: join in the order given.
      return { urls, error: '', detected: 'No part numbering recognised — parts are joined in the order listed', joinMode: 'concat' as const, outputName: fileNameFromUrl(urls[0]), missing: [] as number[] };
    }
    const ignored = urls.length - best.urls.length;
    const pattern = PART_PATTERNS.find((p) => p.id === best.patternId);
    return {
      urls: best.urls,
      error: ignored > 0 ? `${ignored} link${ignored === 1 ? ' does' : 's do'} not belong to this set and will be left out.` : '',
      detected: pattern?.label ?? best.patternId,
      joinMode: best.joinMode,
      outputName: best.outputName,
      missing: best.missing,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, sample, patternId, custom, from, to, listText]);

  const joinMode = joinChoice === 'auto' ? plan.joinMode : joinChoice;
  const outputName = nameOverride || plan.outputName;
  const chosen = PART_PATTERNS.find((p) => p.id === patternId);
  const fatal = mode === 'generate' && !!plan.error && !plan.urls.length;

  const onSample = (value: string) => {
    setSample(value);
    setDiscovered(null);
    const m = value.trim() && !isCustom ? matchPart(value.trim(), fixedPattern) : null;
    if (m) {
      const first = m.index <= 1 ? m.index : 1;
      setFrom(first);
      setTo(Math.max(m.index, first + 1));
    }
  };

  const discover = async () => {
    const url = sample.trim();
    if (!url) return;
    setDiscovering(true);
    setDiscovered(null);
    try {
      const gen = generateParts(url, { patternId: fixedPattern, from, to: from + 499, custom: customOpt });
      if (gen.error || !gen.urls.length) {
        notify('error', 'Cannot generate part links', gen.error);
        return;
      }
      const res = await api.discoverParts(gen.urls, request);
      const ok = res.filter((r) => r.ok);
      if (!ok.length) {
        notify('warning', 'No parts found', `The first part answered with HTTP ${res[0]?.status || 'no response'}. Check the first number and the request settings.`);
        return;
      }
      setTo(from + ok.length - 1);
      setDiscovered({ count: ok.length, bytes: ok.reduce((n, r) => n + Math.max(0, r.size), 0) });
    } catch (err) {
      notify('error', 'Discovery failed', errorText(err));
    } finally {
      setDiscovering(false);
    }
  };

  const submit = async (start: boolean) => {
    if (plan.urls.length < 1) return;
    setBusy(true);
    try {
      await api.addMultipart(
        {
          name: outputName,
          urls: plan.urls,
          join: { mode: joinMode, outputName, keepParts },
          base: { kind: 'file', engine: 'auto', request, file: { ...defaultFileOptions(), extract: { ...defaultFileOptions().extract, password } }, post, saveDir, subDir, preset },
        },
        { start },
      );
      notify('success', `Multi-part set with ${plan.urls.length} parts ${start ? 'started' : 'added'}`);
      close();
    } catch (err) {
      notify('error', 'Could not add the set', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const preview = plan.urls.length > 9 ? [...plan.urls.slice(0, 5), `… ${plan.urls.length - 7} more …`, ...plan.urls.slice(-2)] : plan.urls;

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>Add a multi-part set</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              <Tab value="parts">Parts{plan.urls.length ? ` (${plan.urls.length})` : ''}</Tab>
              <Tab value="request">Request{request.headers.length || request.cookies || request.profileId ? ' •' : ''}</Tab>
              <Tab value="post">Save / after download</Tab>
            </TabList>
            <div className="dlg-scroll">
              {tab === 'parts' && (
                <>
                  <div className="grid2">
                    <Field label="How are the part links given?">
                      <Select value={mode} onChange={(_, d) => setMode(d.value as typeof mode)}>
                        <option value="generate">One example link + number range</option>
                        <option value="list">I have all part links</option>
                      </Select>
                    </Field>
                    <Field label="Naming pattern" hint={chosen?.description ?? (patternId === 'auto' ? 'Recognises the common schemes below from the file name.' : undefined)}>
                      <Select value={patternId} onChange={(_, d) => setPatternId(d.value)}>
                        <option value="auto">Detect automatically</option>
                        {PART_PATTERNS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                        <option value={CUSTOM_REGEX}>Custom: regular expression</option>
                        {mode === 'generate' && <option value={CUSTOM_TEMPLATE}>Custom: template with {'{n}'}</option>}
                      </Select>
                    </Field>
                  </div>
                  {isCustom && (
                    <Field
                      label={patternId === CUSTOM_REGEX ? 'Regular expression' : 'Link template'}
                      hint={
                        patternId === CUSTOM_REGEX
                          ? 'Exactly one capture group around the part number, matched against the link. Example: \\.vol(\\d+)\\.bin'
                          : 'Full link with {n} for the number, {n:03} for zero padding, {a} for letters (aa, ab …). Example: https://host/file.{n:03}'
                      }
                    >
                      <Input className="mono" value={custom} onChange={(_, d) => setCustom(d.value)} />
                    </Field>
                  )}
                  {mode === 'generate' ? (
                    <>
                      <Field label="Link of any one part" hint="The part number in it is replaced to build the other links. Query strings are kept.">
                        <Input className="mono" autoFocus value={sample} placeholder="https://example.com/archive.zip.001" onChange={(_, d) => onSample(d.value)} />
                      </Field>
                      <div className="row wrap" style={{ alignItems: 'flex-end' }}>
                        <Field label="First part">
                          <Input type="number" min={0} style={{ width: 110 }} value={String(from)} onChange={(_, d) => setFrom(Math.max(0, parseInt(d.value, 10) || 0))} />
                        </Field>
                        <Field label="Last part">
                          <Input type="number" min={0} style={{ width: 110 }} value={String(to)} onChange={(_, d) => setTo(Math.max(0, parseInt(d.value, 10) || 0))} />
                        </Field>
                        <Button icon={discovering ? <Spinner size="tiny" /> : <SearchInfoRegular />} disabled={!sample.trim() || discovering} onClick={discover}>
                          {discovering ? 'Probing parts…' : 'Find the last part automatically'}
                        </Button>
                        {discovered ? (
                          <span className="pill ok">
                            {discovered.count} parts found{discovered.bytes > 0 ? ` · ${formatBytes(discovered.bytes)}` : ''}
                          </span>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <Field label="Part links" hint="One per line, in any order. They are sorted by part number.">
                      <Textarea className="mono" rows={6} resize="vertical" autoFocus value={listText} onChange={(_, d) => setListText(d.value)} />
                    </Field>
                  )}
                  {plan.error && (
                    <MessageBar intent={fatal ? 'error' : 'warning'}>
                      <MessageBarBody>{plan.error}</MessageBarBody>
                    </MessageBar>
                  )}
                  {plan.missing.length > 0 && (
                    <MessageBar intent="warning">
                      <MessageBarBody>
                        Missing part{plan.missing.length > 1 ? 's' : ''}: {plan.missing.slice(0, 20).join(', ')}. The joined file will be incomplete without {plan.missing.length > 1 ? 'them' : 'it'}.
                      </MessageBarBody>
                    </MessageBar>
                  )}
                  {plan.urls.length > 0 && (
                    <>
                      <div className="small muted">
                        {plan.urls.length} part{plan.urls.length === 1 ? '' : 's'}
                        {plan.detected ? ` · ${plan.detected}` : ''}
                      </div>
                      <div className="preview-list mono">
                        {preview.map((u, i) => (
                          <div key={i}>{u}</div>
                        ))}
                      </div>
                    </>
                  )}
                  <div className="grid2">
                    <Field
                      label="After all parts are downloaded"
                      hint={
                        joinMode === 'concat'
                          ? 'Parts are appended in order into one file (raw splits such as .001 or .zip.001).'
                          : joinMode === 'extract'
                            ? 'Parts are volumes of one archive and are unpacked with 7-Zip (RAR needs 7-Zip with RAR support).'
                            : 'Parts are kept as separate files.'
                      }
                    >
                      <Select value={joinChoice} onChange={(_, d) => setJoinChoice(d.value as typeof joinChoice)}>
                        <option value="auto">Automatic ({plan.joinMode === 'concat' ? 'join into one file' : 'extract archive'})</option>
                        <option value="concat">Join into one file</option>
                        <option value="extract">Extract multi-volume archive</option>
                        <option value="none">Do nothing</option>
                      </Select>
                    </Field>
                    {joinMode === 'extract' ? (
                      <Field label="Archive password">
                        <Input type="password" value={password} onChange={(_, d) => setPassword(d.value)} />
                      </Field>
                    ) : (
                      <Field label="Joined file name">
                        <Input disabled={joinMode === 'none'} value={outputName} onChange={(_, d) => setNameOverride(d.value)} />
                      </Field>
                    )}
                  </div>
                  <div className="row wrap">
                    <Checkbox disabled={joinMode === 'none'} label="Keep the part files after joining" checked={keepParts || joinMode === 'none'} onChange={(_, d) => setKeepParts(!!d.checked)} />
                    <div className="grow" />
                    <div style={{ width: 300 }}>
                      <PresetSelect value={preset} onChange={setPreset} kind="file" />
                    </div>
                  </div>
                </>
              )}
              {tab === 'request' && <RequestEditor value={request} onChange={setRequest} sampleUrl={plan.urls[0]} />}
              {tab === 'post' && (
                <PostEditor
                  value={post}
                  onChange={setPost}
                  saveDir={saveDir}
                  subDir={subDir}
                  onSave={(a, b) => {
                    setSaveDir(a);
                    setSubDir(b);
                  }}
                />
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <AddButtons disabled={!plan.urls.length || fatal} busy={busy} onSubmit={submit} onCancel={close} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
