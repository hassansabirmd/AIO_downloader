import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

// Channel names are duplicated from src/shared/ipc.ts on purpose: the preload stays a tiny
// self-contained script with no imports besides electron.
const IPC_CALL = 'aio:call';
const IPC_EVENT = 'aio:event';

contextBridge.exposeInMainWorld('aioBridge', {
  invoke: (method: string, args: unknown[]) => ipcRenderer.invoke(IPC_CALL, method, args),
  on: (callback: (name: string, payload: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, name: string, payload: unknown) => callback(name, payload);
    ipcRenderer.on(IPC_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT, listener);
    };
  },
  platform: process.platform,
});
