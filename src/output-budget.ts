/** Bound tool text explicitly; never silently turn an incomplete result into success. */
export function boundedText(value: string, maxChars = 4000): string {
  const limit = Math.max(200, Math.min(50000, Math.floor(maxChars)));
  if (value.length <= limit) return value;
  const note = `\n[Truncated: ${value.length} chars total. Narrow the source or request a larger maxChars; do not repeat a mutating action just to retrieve its output.]`;
  return value.slice(0, Math.max(0, limit - note.length)) + note;
}
