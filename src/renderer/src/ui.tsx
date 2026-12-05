import { useEffect, useState } from 'react';
import { Toast, ToastBody, Toaster, ToastTitle, useId, useToastController } from '@fluentui/react-components';
import { api } from './api';
import { errorText } from './components/common';

type Intent = 'info' | 'success' | 'warning' | 'error';
let dispatcher: ((intent: Intent, title: string, body: string) => void) | null = null;

/** Shows a toast from anywhere in the renderer. */
export function notify(intent: Intent, title: string, body = ''): void {
  dispatcher?.(intent, title, body);
}

/** Awaits an API call and reports a failure as a toast instead of an unhandled rejection. */
export async function attempt<T>(promise: Promise<T>, failTitle = 'Action failed'): Promise<T | undefined> {
  try {
    return await promise;
  } catch (err) {
    notify('error', failTitle, errorText(err));
    return undefined;
  }
}

export function ToastHost() {
  const toasterId = useId('toaster');
  const { dispatchToast } = useToastController(toasterId);
  useEffect(() => {
    dispatcher = (intent, title, body) =>
      dispatchToast(
        <Toast>
          <ToastTitle>{title}</ToastTitle>
          {body ? <ToastBody style={{ overflowWrap: 'anywhere' }}>{body}</ToastBody> : null}
        </Toast>,
        { intent, timeout: intent === 'error' ? 9000 : 4000 },
      );
    return () => {
      dispatcher = null;
    };
  }, [dispatchToast]);
  // The offset keeps toasts clear of the status bar.
  return <Toaster toasterId={toasterId} position="bottom-end" pauseOnHover offset={{ horizontal: 16, vertical: 46 }} />;
}

/** The main process keeps prefers-color-scheme in sync with the theme setting. */
export function useDarkMode(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return dark;
}

export async function copyText(text: string, what = 'Copied'): Promise<void> {
  await attempt(api.writeClipboard(text));
  notify('success', what);
}
