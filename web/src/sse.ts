import { getAccessToken } from './api';
import { parseFrames } from './sse-parse';

/**
 * Server-Sent Events over fetch, rather than EventSource.
 *
 * EventSource cannot set an Authorization header. The usual workaround is to
 * put the token in the query string, which writes it into Caddy's access log,
 * the browser history and any proxy in between. A bearer token in a URL is a
 * bearer token you have published.
 *
 * fetch + a ReadableStream reader can send the header normally, at the cost of
 * parsing the wire format here — which is about twenty lines.
 */
export interface StreamHandlers<T> {
  onEvent: (event: string, data: T) => void;
  onError: (err: Error) => void;
  onClose?: () => void;
}

export function openStream<T>(
  url: string, handlers: StreamHandlers<T>,
): () => void {
  const controller = new AbortController();

  void (async () => {
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${getAccessToken() ?? ''}` },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        handlers.onError(new Error(
          res.status === 401
            ? 'Session expired while watching this job. Reload to continue.'
            : `Progress stream failed (${res.status})`));
        return;
      }

      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;

        // Anything after the last blank line is a partial event and stays in
        // the buffer — a packet boundary mid-JSON would otherwise silently
        // drop an update.
        const { frames, rest } = parseFrames(buffer);
        buffer = rest;

        for (const frame of frames) {
          try {
            handlers.onEvent(frame.event, JSON.parse(frame.data) as T);
          } catch {
            // A malformed frame should not kill a running job's display.
          }
        }
      }
      handlers.onClose?.();
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;   // we closed it
      handlers.onError(err as Error);
    }
  })();

  return () => controller.abort();
}
