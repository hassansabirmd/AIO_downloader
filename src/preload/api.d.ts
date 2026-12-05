export interface AioBridge {
  invoke(method: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
  on(callback: (name: string, payload: unknown) => void): () => void;
  platform: string;
}

declare global {
  interface Window {
    aioBridge: AioBridge;
  }
}
