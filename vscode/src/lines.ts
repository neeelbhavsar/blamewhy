/**
 * Where a line of an unsaved document sits in the saved file, which is what git
 * can see. Null when it falls in the part being edited. Lines are zero-based.
 */
export function savedLine(
  saved: readonly string[],
  current: readonly string[],
  line: number,
): number | null {
  const shorter = Math.min(saved.length, current.length);
  let top = 0;
  while (top < shorter && saved[top] === current[top]) top++;
  if (line < top) return line;

  let bottom = 0;
  while (
    bottom < shorter - top &&
    saved[saved.length - 1 - bottom] === current[current.length - 1 - bottom]
  ) {
    bottom++;
  }
  return line >= current.length - bottom ? line + saved.length - current.length : null;
}
