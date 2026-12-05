import { useEffect, useState } from 'react';
import { Button, FluentProvider, Input, Spinner, Tooltip, webDarkTheme, webLightTheme } from '@fluentui/react-components';
import { ArrowClockwiseRegular, ArrowLeftRegular, ArrowRightRegular, CheckmarkRegular, DismissRegular, LockClosedRegular } from '@fluentui/react-icons';
import type { BrowserState } from '@shared/ipc';
import { api, onEvent } from './api';
import { useDarkMode } from './ui';

/** Address bar strip shown above the page in a profile's login window. */
export function BrowserToolbar(props: { windowId: number }) {
  const dark = useDarkMode();
  const [state, setState] = useState<BrowserState | null>(null);
  const [address, setAddress] = useState('');
  const [editing, setEditing] = useState(false);

  useEffect(
    () =>
      onEvent('browser:state', (s) => {
        if (s.windowId !== props.windowId) return;
        setState(s);
      }),
    [props.windowId],
  );
  useEffect(() => {
    if (!editing && state) setAddress(state.url);
  }, [state, editing]);

  const send = (command: 'back' | 'forward' | 'reload' | 'stop' | 'navigate' | 'done', url?: string) => void api.browserCommand(props.windowId, command, url).catch(() => {});
  const secure = state?.url.startsWith('https://');

  return (
    <FluentProvider theme={dark ? webDarkTheme : webLightTheme} style={{ height: '100%' }}>
      <div className="browserbar">
        <Tooltip content="Back" relationship="label">
          <Button appearance="subtle" icon={<ArrowLeftRegular />} disabled={!state?.canGoBack} onClick={() => send('back')} />
        </Tooltip>
        <Tooltip content="Forward" relationship="label">
          <Button appearance="subtle" icon={<ArrowRightRegular />} disabled={!state?.canGoForward} onClick={() => send('forward')} />
        </Tooltip>
        <Tooltip content={state?.loading ? 'Stop' : 'Reload'} relationship="label">
          <Button appearance="subtle" icon={state?.loading ? <DismissRegular /> : <ArrowClockwiseRegular />} onClick={() => send(state?.loading ? 'stop' : 'reload')} />
        </Tooltip>
        <Input
          className="mono grow"
          value={address}
          placeholder="Enter the address of the site to log in to"
          contentBefore={state?.loading ? <Spinner size="extra-tiny" /> : secure ? <LockClosedRegular /> : undefined}
          onFocus={(e) => {
            setEditing(true);
            e.target.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(_, d) => setAddress(d.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && address.trim()) {
              send('navigate', address.trim());
              (e.target as HTMLInputElement).blur();
            } else if (e.key === 'Escape') {
              setAddress(state?.url ?? '');
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        <span className="muted small ellipsis" style={{ maxWidth: 220 }}>
          Profile: <b>{state?.profileName ?? '…'}</b>
        </span>
        <Tooltip content="Close this window. The session stays saved in the profile." relationship="description">
          <Button appearance="primary" icon={<CheckmarkRegular />} onClick={() => send('done')}>
            Done — use this session
          </Button>
        </Tooltip>
      </div>
    </FluentProvider>
  );
}
