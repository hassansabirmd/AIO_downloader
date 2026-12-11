import { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody, Select, Spinner, Switch, Tab, TabList, Textarea } from '@fluentui/react-components';
import { ClipboardPasteRegular, CopyRegular, SearchInfoRegular } from '@fluentui/react-icons';
import { defaultRequest } from '@shared/defaults';
import { parseLinks } from '@shared/links';
import type { AudioCodecChoice, MediaOptions, MediaProbe, NewTaskSpec, PostOptions, RequestOptions, VideoCodecChoice } from '@shared/types';
import { formatBytes, formatDuration } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, copyText, notify } from '../ui';
import { AddButtons, initialPost, PresetSelect } from './AddLinksDialog';
import { errorText, SizeField } from './common';
import { PostEditor, RequestEditor } from './RequestEditor';

type TabId = 'source' | 'format' | 'subs' | 'request' | 'advanced' | 'post';

export const VIDEO_CODECS: { value: VideoCodecChoice; label: string }[] = [
  { value: 'copy', label: 'Copy video stream (no re-encode)' },
  { value: 'libx264', label: 'H.264 (x264, CPU)' },
  { value: 'libx265', label: 'H.265 / HEVC (x265, CPU)' },
  { value: 'libsvtav1', label: 'AV1 (SVT-AV1, CPU)' },
  { value: 'libvpx-vp9', label: 'VP9 (libvpx, CPU)' },
  { value: 'h264_nvenc', label: 'H.264 (NVIDIA NVENC)' },
  { value: 'hevc_nvenc', label: 'H.265 (NVIDIA NVENC)' },
  { value: 'av1_nvenc', label: 'AV1 (NVIDIA NVENC)' },
  { value: 'h264_qsv', label: 'H.264 (Intel Quick Sync)' },
  { value: 'hevc_qsv', label: 'H.265 (Intel Quick Sync)' },
  { value: 'h264_amf', label: 'H.264 (AMD AMF)' },
  { value: 'hevc_amf', label: 'H.265 (AMD AMF)' },
];

export const AUDIO_CODECS: { value: AudioCodecChoice; label: string }[] = [
  { value: 'copy', label: 'Copy audio stream' },
  { value: 'aac', label: 'AAC' },
  { value: 'libopus', label: 'Opus' },
  { value: 'libmp3lame', label: 'MP3' },
  { value: 'flac', label: 'FLAC (lossless)' },
  { value: 'ac3', label: 'AC-3' },
];

/** Format, codec and subtitle controls; also used for the media defaults in Settings. */
export function MediaFormatEditor(props: { value: MediaOptions; onChange: (v: MediaOptions) => void }) {
  const m = props.value;
  const set = (patch: Partial<MediaOptions>) => props.onChange({ ...m, ...patch });
  const re = (patch: Partial<MediaOptions['reencode']>) => set({ reencode: { ...m.reencode, ...patch } });
  const audioOnly = m.quality === 'audio';
  return (
    <>
      <div className="grid3">
        <Field label="Quality">
          <Select value={m.quality} onChange={(_, d) => set({ quality: d.value as MediaOptions['quality'] })}>
            <option value="best">Best available</option>
            <option value="2160">Up to 2160p (4K)</option>
            <option value="1440">Up to 1440p</option>
            <option value="1080">Up to 1080p</option>
            <option value="720">Up to 720p</option>
            <option value="480">Up to 480p</option>
            <option value="360">Up to 360p</option>
            <option value="audio">Audio only</option>
            <option value="custom">Custom format expression</option>
          </Select>
        </Field>
        <Field label="Container" hint="Streams are remuxed without quality loss when possible.">
          <Select value={m.container} onChange={(_, d) => set({ container: d.value as MediaOptions['container'] })}>
            <option value="auto">Automatic</option>
            {audioOnly ? (
              <>
                <option value="m4a">M4A</option>
                <option value="mp3">MP3</option>
                <option value="opus">Opus</option>
                <option value="flac">FLAC</option>
                <option value="wav">WAV</option>
              </>
            ) : (
              <>
                <option value="mp4">MP4</option>
                <option value="mkv">MKV</option>
                <option value="webm">WebM</option>
                <option value="mov">MOV</option>
              </>
            )}
          </Select>
        </Field>
        <Field label="Custom format (-f)" hint="yt-dlp format expression, e.g. bv*[height<=1080]+ba/b or a format id.">
          <Input className="mono" disabled={m.quality !== 'custom'} value={m.formatString} placeholder="bv*+ba/b" onChange={(_, d) => set({ formatString: d.value })} />
        </Field>
      </div>
      <div className="grid2">
        <Field label="Preferred source video codec" hint="Picks this codec when the site offers several (no re-encoding).">
          <Select disabled={audioOnly} value={m.preferVideoCodec} onChange={(_, d) => set({ preferVideoCodec: d.value as MediaOptions['preferVideoCodec'] })}>
            <option value="">No preference</option>
            <option value="h264">H.264 / AVC</option>
            <option value="h265">H.265 / HEVC</option>
            <option value="av1">AV1</option>
            <option value="vp9">VP9</option>
          </Select>
        </Field>
        <Field label="Preferred source audio codec">
          <Select value={m.preferAudioCodec} onChange={(_, d) => set({ preferAudioCodec: d.value as MediaOptions['preferAudioCodec'] })}>
            <option value="">No preference</option>
            <option value="aac">AAC</option>
            <option value="opus">Opus</option>
            <option value="mp3">MP3</option>
            <option value="flac">FLAC</option>
          </Select>
        </Field>
      </div>
      <div className="subtle-box">
        <Switch label="Re-encode with ffmpeg after download (custom video / audio codec)" checked={m.reencode.enabled} onChange={(_, d) => re({ enabled: !!d.checked })} />
        {m.reencode.enabled && (
          <>
            <div className="grid2" style={{ marginTop: 8 }}>
              <Field label="Video codec">
                <Select disabled={audioOnly} value={m.reencode.videoCodec} onChange={(_, d) => re({ videoCodec: d.value as VideoCodecChoice })}>
                  {VIDEO_CODECS.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Audio codec">
                <Select value={m.reencode.audioCodec} onChange={(_, d) => re({ audioCodec: d.value as AudioCodecChoice })}>
                  {AUDIO_CODECS.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="grid3" style={{ marginTop: 8 }}>
              <Field label="Quality (CRF / CQ)" hint="Lower = better. Typical: x264 18–23, x265 20–28, AV1 24–35. Ignored when a bitrate is set.">
                <Input type="number" min={0} max={63} disabled={m.reencode.videoCodec === 'copy'} value={String(m.reencode.crf)} onChange={(_, d) => re({ crf: Math.max(0, Math.min(63, parseInt(d.value, 10) || 0)) })} />
              </Field>
              <Field label="Video bitrate" hint="e.g. 4M or 2500k. Empty = quality based.">
                <Input className="mono" disabled={m.reencode.videoCodec === 'copy'} value={m.reencode.videoBitrate} onChange={(_, d) => re({ videoBitrate: d.value.trim() })} />
              </Field>
              <Field label="Encoder preset" hint="x264/x265: ultrafast … veryslow · NVENC: p1–p7 · SVT-AV1: 0–13">
                <Input className="mono" disabled={m.reencode.videoCodec === 'copy'} value={m.reencode.preset} onChange={(_, d) => re({ preset: d.value.trim() })} />
              </Field>
            </div>
            <div className="grid2" style={{ marginTop: 8 }}>
              <Field label="Audio bitrate" hint="e.g. 192k. Ignored for copy and FLAC.">
                <Input className="mono" disabled={m.reencode.audioCodec === 'copy' || m.reencode.audioCodec === 'flac'} value={m.reencode.audioBitrate} onChange={(_, d) => re({ audioBitrate: d.value.trim() })} />
              </Field>
              <Field label="Extra ffmpeg arguments" hint="Inserted before the output file, e.g. -vf scale=-2:720 -pix_fmt yuv420p">
                <Input className="mono" value={m.reencode.extraArgs} onChange={(_, d) => re({ extraArgs: d.value })} />
              </Field>
            </div>
          </>
        )}
      </div>
    </>
  );
}

export function SubtitleEditor(props: { value: MediaOptions; onChange: (v: MediaOptions) => void; available?: string[]; availableAuto?: string[] }) {
  const m = props.value;
  const sub = (patch: Partial<MediaOptions['subtitles']>) => props.onChange({ ...m, subtitles: { ...m.subtitles, ...patch } });
  const addLang = (lang: string) => {
    const cur = m.subtitles.langs
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!cur.includes(lang)) sub({ enabled: true, langs: [...cur.filter((c) => c !== 'en.*' || lang.startsWith('en')), lang].join(',') });
  };
  return (
    <>
      <Switch label="Download subtitles" checked={m.subtitles.enabled} onChange={(_, d) => sub({ enabled: !!d.checked })} />
      <div className="grid2">
        <Field label="Languages" hint='Comma separated codes or patterns: "en.*,de", "all", "all,-live_chat".'>
          <Input className="mono" disabled={!m.subtitles.enabled} value={m.subtitles.langs} onChange={(_, d) => sub({ langs: d.value })} />
        </Field>
        <Field label="Convert to">
          <Select disabled={!m.subtitles.enabled} value={m.subtitles.convert} onChange={(_, d) => sub({ convert: d.value as MediaOptions['subtitles']['convert'] })}>
            <option value="">Keep original format</option>
            <option value="srt">SRT</option>
            <option value="vtt">WebVTT</option>
            <option value="ass">ASS</option>
          </Select>
        </Field>
      </div>
      <Checkbox disabled={!m.subtitles.enabled} label="Include automatically generated subtitles" checked={m.subtitles.auto} onChange={(_, d) => sub({ auto: !!d.checked })} />
      <Checkbox disabled={!m.subtitles.enabled} label="Embed subtitles into the video file (otherwise saved next to it)" checked={m.subtitles.embed} onChange={(_, d) => sub({ embed: !!d.checked })} />
      {props.available?.length || props.availableAuto?.length ? (
        <div className="subtle-box small">
          {props.available?.length ? (
            <div className="row wrap">
              <span className="muted">Available:</span>
              {props.available.map((l) => (
                <Button key={l} size="small" onClick={() => addLang(l)}>
                  {l}
                </Button>
              ))}
            </div>
          ) : (
            <div className="muted">This source has no regular subtitles.</div>
          )}
          {props.availableAuto?.length ? (
            <div className="muted" style={{ marginTop: 6 }}>
              Auto-generated: {props.availableAuto.slice(0, 40).join(', ')}
              {props.availableAuto.length > 40 ? ` … (${props.availableAuto.length} languages)` : ''}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function MediaAdvancedEditor(props: { value: MediaOptions; onChange: (v: MediaOptions) => void }) {
  const m = props.value;
  const set = (patch: Partial<MediaOptions>) => props.onChange({ ...m, ...patch });
  return (
    <>
      <div className="grid3">
        <Field label="Stream downloader" hint="Native: parallel fragments. ffmpeg: most compatible for odd HLS streams.">
          <Select value={m.downloader} onChange={(_, d) => set({ downloader: d.value as MediaOptions['downloader'] })}>
            <option value="native">yt-dlp native (HLS / DASH)</option>
            <option value="ffmpeg">ffmpeg</option>
            <option value="aria2c">aria2c</option>
          </Select>
        </Field>
        <Field label="Concurrent fragments" hint="Parallel segment downloads for HLS / DASH.">
          <Input type="number" min={1} max={32} disabled={m.downloader !== 'native'} value={String(m.concurrentFragments)} onChange={(_, d) => set({ concurrentFragments: Math.max(1, Math.min(32, parseInt(d.value, 10) || 1)) })} />
        </Field>
        <Field label="Cookies from an installed browser" hint="yt-dlp reads that browser's cookie store. A browser profile (Request tab) is more reliable, above all on Windows.">
          <Select value={m.cookiesFromBrowser} onChange={(_, d) => set({ cookiesFromBrowser: d.value })}>
            <option value="">Do not use</option>
            {['chrome', 'edge', 'firefox', 'brave', 'opera', 'vivaldi', 'chromium', 'safari'].map((b) => (
              <option key={b}>{b}</option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="row wrap">
        <Checkbox label="Live streams: record from the start" checked={m.liveFromStart} onChange={(_, d) => set({ liveFromStart: !!d.checked })} />
        <Checkbox label="Embed metadata and chapters" checked={m.embedMetadata} onChange={(_, d) => set({ embedMetadata: !!d.checked })} />
        <Checkbox label="Embed thumbnail" checked={m.embedThumbnail} onChange={(_, d) => set({ embedThumbnail: !!d.checked })} />
      </div>
      <Field label="Output name template" hint="yt-dlp output template for the file name, e.g. %(title)s [%(id)s].%(ext)s or %(playlist_index)03d - %(title)s.%(ext)s">
        <Input className="mono" value={m.outputTemplate} onChange={(_, d) => set({ outputTemplate: d.value })} />
      </Field>
      <Field label="Extra yt-dlp arguments" hint="Appended as written, e.g. --hls-use-mpegts --retries 20 --extractor-args generic:impersonate">
        <Input className="mono" value={m.extraArgs} onChange={(_, d) => set({ extraArgs: d.value })} />
      </Field>
    </>
  );
}

export function AddMediaDialog(props: { text?: string }) {
  const settings = useApp((s) => s.settings)!;
  const binaries = useApp((s) => s.binaries);
  const close = () => useApp.getState().openDialog(null);
  const [tab, setTab] = useState<TabId>('source');
  const [text, setText] = useState(props.text ?? '');
  const [request, setRequest] = useState<RequestOptions>(defaultRequest);
  const [media, setMedia] = useState<MediaOptions>(() => structuredClone(settings.media.defaults));
  const [post, setPost] = useState<PostOptions>(() => initialPost(settings));
  const [saveDir, setSaveDir] = useState('');
  const [subDir, setSubDir] = useState('');
  const [preset, setPreset] = useState('auto');
  const [speedLimit, setSpeedLimit] = useState(0);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<{ url: string; info: MediaProbe } | null>(null);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [command, setCommand] = useState('');

  const entries = useMemo(() => parseLinks(text), [text]);
  const first = entries[0]?.url ?? '';
  const info = probe && probe.url === first ? probe.info : null;
  const playlist = info?.ok && info.isPlaylist && entries.length === 1 ? info.entries : null;
  const missing = binaries.filter((b) => (b.name === 'yt-dlp' || b.name === 'ffmpeg') && !b.found).map((b) => b.title);

  const spec = (url: string, name?: string): NewTaskSpec => ({ kind: 'media', url, name, request, media, post, saveDir, subDir, preset, file: { speedLimit } });

  // The exact yt-dlp command line is shown on the Advanced tab; rebuilding it needs a round trip.
  useEffect(() => {
    if (tab !== 'advanced') return;
    let alive = true;
    const timer = window.setTimeout(() => {
      api.previewMediaCommand(spec(first || 'URL')).then(
        (c) => alive && setCommand(c),
        (err) => alive && setCommand(`Preview unavailable: ${errorText(err)}`),
      );
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, media, request, first, speedLimit, saveDir]);

  const analyze = async () => {
    if (!first) return;
    setProbing(true);
    try {
      const result = await api.probeMedia(first, request, media.playlistMode !== 'single');
      setProbe({ url: first, info: result });
      setChecked(new Set(result.entries.map((e) => e.index)));
      if (!result.ok) notify('error', 'Could not read this source', result.error);
    } catch (err) {
      notify('error', 'Analyze failed', errorText(err));
    } finally {
      setProbing(false);
    }
  };

  const submit = async (start: boolean) => {
    if (!entries.length) return;
    setBusy(true);
    try {
      if (playlist && media.playlistMode !== 'single') {
        const picked = playlist.filter((e) => checked.has(e.index)).map((e) => ({ url: e.url, title: e.title }));
        if (!picked.length) {
          notify('warning', 'No playlist entries selected');
          return;
        }
        const { url: _url, name: _name, ...base } = spec(first);
        await api.addPlaylist({ name: info?.title || 'Playlist', entries: picked, base }, { start });
        notify('success', `Playlist with ${picked.length} item${picked.length === 1 ? '' : 's'} ${start ? 'started' : 'added'}`);
      } else {
        const specs = entries.map((e) => spec(e.url, e.name || (entries.length === 1 && info?.ok && !info.isPlaylist ? info.title : '') || undefined));
        await api.addTasks(specs, { start });
        notify('success', `${specs.length} media download${specs.length === 1 ? '' : 's'} ${start ? 'started' : 'added'}`);
      }
      close();
    } catch (err) {
      notify('error', 'Could not add the downloads', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const pickFormat = (id: string, append: boolean) => {
    const cur = media.quality === 'custom' ? media.formatString : '';
    setMedia({ ...media, quality: 'custom', formatString: append && cur ? `${cur}+${id}` : id });
  };

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>Add media (m3u8, video pages, playlists)</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              <Tab value="source">Source{entries.length > 1 ? ` (${entries.length})` : ''}</Tab>
              <Tab value="format">Format and codecs{media.reencode.enabled ? ' •' : ''}</Tab>
              <Tab value="subs">Subtitles{media.subtitles.enabled ? ' •' : ''}</Tab>
              <Tab value="request">Request{request.headers.length || request.cookies || request.profileId ? ' •' : ''}</Tab>
              <Tab value="advanced">Advanced</Tab>
              <Tab value="post">Save / after download</Tab>
            </TabList>
            <div className="dlg-scroll">
              {tab === 'source' && (
                <>
                  {missing.length > 0 && (
                    <MessageBar intent="warning">
                      <MessageBarBody>
                        {missing.join(' and ')} {missing.length === 1 ? 'is' : 'are'} not installed. Downloads added now will fail until the tools are installed in the Binary manager.
                      </MessageBarBody>
                    </MessageBar>
                  )}
                  <Field label="Links" hint="m3u8 / mpd manifests or pages of supported sites, one per line. All links share the options of this dialog.">
                    <Textarea className="mono" rows={4} resize="vertical" autoFocus value={text} placeholder="https://example.com/stream/master.m3u8" onChange={(_, d) => setText(d.value)} />
                  </Field>
                  <div className="row wrap">
                    <Button
                      size="small"
                      icon={<ClipboardPasteRegular />}
                      onClick={async () => {
                        const clip = (await attempt(api.readClipboard())) ?? '';
                        if (clip.trim()) setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n` : '') + clip);
                      }}
                    >
                      Paste clipboard
                    </Button>
                    <Button size="small" appearance="primary" icon={probing ? <Spinner size="tiny" /> : <SearchInfoRegular />} disabled={!first} disabledFocusable={probing} onClick={analyze}>
                      {probing ? 'Analyzing…' : 'Analyze (formats, playlist, subtitles)'}
                    </Button>
                    <div className="grow" />
                    <span className="muted small">Playlists</span>
                    <Select aria-label="Playlists" style={{ minWidth: 0, width: 210 }} value={media.playlistMode} onChange={(_, d) => setMedia({ ...media, playlistMode: d.value as MediaOptions['playlistMode'] })}>
                      <option value="single">Only the linked video</option>
                      <option value="all">Whole playlist</option>
                      <option value="items">Chosen items…</option>
                    </Select>
                  </div>
                  {media.playlistMode === 'items' && !playlist && (
                    <Field label="Playlist items" hint='yt-dlp item spec: "1-5,8,12-", "-3" (last three). Or press Analyze to tick entries.'>
                      <Input className="mono" value={media.playlistItems} placeholder="1-10" onChange={(_, d) => setMedia({ ...media, playlistItems: d.value })} />
                    </Field>
                  )}
                  {info && !info.ok && (
                    <MessageBar intent="error" layout="multiline">
                      <MessageBarBody style={{ overflowWrap: 'anywhere' }}>{info.error}</MessageBarBody>
                    </MessageBar>
                  )}
                  {info?.ok && (
                    <div className="subtle-box">
                      <b>{info.title || '(untitled)'}</b>
                      <div className="muted small">
                        {info.extractor}
                        {info.duration ? ` · ${formatDuration(info.duration)}` : ''}
                        {info.isLive ? ' · live' : ''}
                        {info.isPlaylist ? ` · playlist with ${info.entries.length} entries` : ` · ${info.formats.length} formats`}
                      </div>
                    </div>
                  )}
                  {info?.ok && info.isPlaylist && media.playlistMode === 'single' && (
                    <MessageBar intent="info">
                      <MessageBarBody>This link is a playlist. Choose "Whole playlist" above to pick entries; otherwise only the linked video is downloaded.</MessageBarBody>
                    </MessageBar>
                  )}
                  {playlist && media.playlistMode !== 'single' && (
                    <>
                      <div className="row">
                        <b>
                          {checked.size} of {playlist.length} selected
                        </b>
                        <Button size="small" onClick={() => setChecked(new Set(playlist.map((e) => e.index)))}>
                          All
                        </Button>
                        <Button size="small" onClick={() => setChecked(new Set())}>
                          None
                        </Button>
                        <span className="muted small">Each entry becomes its own download inside a group.</span>
                      </div>
                      <div className="fmt-table">
                        <table className="list-table small">
                          <tbody>
                            {playlist.map((e) => (
                              <tr key={e.index}>
                                <td style={{ width: 32 }}>
                                  <Checkbox
                                    checked={checked.has(e.index)}
                                    aria-label={e.title}
                                    onChange={(_, d) => {
                                      const next = new Set(checked);
                                      if (d.checked) next.add(e.index);
                                      else next.delete(e.index);
                                      setChecked(next);
                                    }}
                                  />
                                </td>
                                <td className="muted" style={{ width: 40 }}>
                                  {e.index}
                                </td>
                                <td>{e.title || e.url}</td>
                                <td className="muted" style={{ width: 80, textAlign: 'right' }}>
                                  {e.duration ? formatDuration(e.duration) : ''}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                  {info?.ok && !info.isPlaylist && info.formats.length > 0 && (
                    <>
                      <div className="muted small">Click a row to download exactly that format; Shift-click adds it to the selection (video + audio).</div>
                      <div className="fmt-table">
                        <table className="list-table mono small">
                          <thead>
                            <tr>
                              <th>ID</th>
                              <th>Ext</th>
                              <th>Resolution</th>
                              <th>FPS</th>
                              <th>Video</th>
                              <th>Audio</th>
                              <th>Bitrate</th>
                              <th>Size</th>
                              <th>Note</th>
                            </tr>
                          </thead>
                          <tbody>
                            {info.formats.map((f) => {
                              const active = media.quality === 'custom' && media.formatString.split('+').includes(f.id);
                              return (
                                <tr key={f.id} className="clickable" style={active ? { background: 'var(--colorBrandBackground2)' } : undefined} onClick={(e) => pickFormat(f.id, e.shiftKey)}>
                                  <td>{f.id}</td>
                                  <td>{f.ext}</td>
                                  <td>{f.resolution}</td>
                                  <td>{f.fps || ''}</td>
                                  <td>{f.vcodec}</td>
                                  <td>{f.acodec}</td>
                                  <td>{f.tbr ? `${Math.round(f.tbr)}k` : ''}</td>
                                  <td>{f.size > 0 ? formatBytes(f.size, 1) : ''}</td>
                                  <td>{f.note}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </>
              )}
              {tab === 'format' && <MediaFormatEditor value={media} onChange={setMedia} />}
              {tab === 'subs' && <SubtitleEditor value={media} onChange={setMedia} available={info?.ok ? info.subtitles : undefined} availableAuto={info?.ok ? info.autoSubtitles : undefined} />}
              {tab === 'request' && <RequestEditor media value={request} onChange={setRequest} sampleUrl={first} />}
              {tab === 'advanced' && (
                <>
                  <MediaAdvancedEditor value={media} onChange={setMedia} />
                  <div className="grid2">
                    <SizeField label="Speed limit per download" perSecond value={speedLimit} onCommit={setSpeedLimit} />
                    <PresetSelect value={preset} onChange={setPreset} kind="media" />
                  </div>
                  <Field label="Command preview" hint="The yt-dlp command that will run for the first link (secrets are shown as they will be passed).">
                    <div>
                      <pre className="codebox mono">{command || '…'}</pre>
                      <Button size="small" icon={<CopyRegular />} style={{ marginTop: 6 }} disabled={!command} onClick={() => void copyText(command, 'Command copied')}>
                        Copy command
                      </Button>
                    </div>
                  </Field>
                </>
              )}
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
            <AddButtons disabled={!entries.length} busy={busy} onSubmit={submit} onCancel={close} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
