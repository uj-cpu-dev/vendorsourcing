/**
 * Server-Sent Events wire format, as a pure function.
 *
 * Separate from sse.ts, which needs fetch and the auth token, so this can be
 * imported and tested by plain Node with no DOM and no stubs. The parsing is
 * the part that breaks in production — TCP does not respect message
 * boundaries, so a frame can arrive split in the middle of its JSON payload —
 * and the only way to be sure that is handled is to feed it awkward splits.
 */

export interface Frame { event: string; data: string }

export function parseFrames(buffer: string): { frames: Frame[]; rest: string } {
  const parts = buffer.split('\n\n');
  // The final part has no terminating blank line, so it may be incomplete.
  const rest = parts.pop() ?? '';
  const frames: Frame[] = [];

  for (const chunk of parts) {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    // A frame with no data line is a comment or keep-alive; nothing to deliver.
    if (dataLines.length) frames.push({ event, data: dataLines.join('\n') });
  }
  return { frames, rest };
}
