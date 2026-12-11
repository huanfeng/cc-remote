/** Largest text an application may put on the clipboard through OSC 52. */
const LIMIT = 100 * 1024;

/**
 * The text of an OSC 52 write ("c;BASE64"). Reads ("?") and malformed data give
 * an empty string: the page never reveals the clipboard to the application.
 */
export function decodeOsc52(data: string): string {
  const split = data.indexOf(';');
  if (split < 0) return '';
  const payload = data.slice(split + 1).trim();
  if (!payload || payload === '?' || payload.length > LIMIT * 2) return '';
  try {
    const binary = atob(payload);
    if (binary.length > LIMIT) return '';
    return new TextDecoder('utf-8').decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
  } catch {
    return '';
  }
}
