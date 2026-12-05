import type { AppEventName, AppEvents, RendererApi } from '@shared/ipc';

/** Typed proxy over the preload bridge: `api.method(args)` → IPC call in the main process. */
export const api: RendererApi = new Proxy({} as RendererApi, {
  get(_target, method: string) {
    return async (...args: unknown[]) => {
      const r = await window.aioBridge.invoke(method, args);
      if (!r.ok) throw new Error(r.error);
      return r.value;
    };
  },
});

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
let attached = false;

function attach(): void {
  if (attached) return;
  attached = true;
  window.aioBridge.on((name, payload) => {
    const set = listeners.get(name);
    if (set) for (const l of [...set]) l(payload);
  });
}

export function onEvent<K extends AppEventName>(name: K, cb: (payload: AppEvents[K]) => void): () => void {
  attach();
  let set = listeners.get(name);
  if (!set) listeners.set(name, (set = new Set()));
  set.add(cb as Listener);
  return () => {
    set.delete(cb as Listener);
  };
}

export const isWindows = typeof window !== 'undefined' && window.aioBridge?.platform === 'win32';
