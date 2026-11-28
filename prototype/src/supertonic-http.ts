import { invoke, isTauri } from '@tauri-apps/api/core';
import { supertonicBaseUrl } from './speech-provider-settings';

export type SupertonicRoute = 'v1/health' | 'v1/styles' | 'v1/tts';

// Native Tauri transport avoids CORS issues with the local `supertonic serve` FastAPI server.
export async function supertonicFetch(baseUrl: string, route: SupertonicRoute, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const url = supertonicBaseUrl(baseUrl);
  signal?.throwIfAborted();
  if (!isTauri()) return fetch(`${url}/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal,
  });
  const request = { baseUrl: url, route, body: body === undefined ? '' : JSON.stringify(body) };
  const pending = invoke<{ status: number; data: string }>('supertonic_http', request);
  let abort = () => {};
  try {
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason ?? new DOMException('Отменено', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    })]);
    return new Response(Uint8Array.from(atob(result.data), char => char.charCodeAt(0)), {
      status: result.status, headers: { 'Content-Type': route === 'v1/tts' ? 'audio/wav' : 'application/json' },
    });
  } finally { signal?.removeEventListener('abort', abort); }
}
