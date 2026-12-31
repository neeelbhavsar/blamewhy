/** Like `Promise.all(items.map(fn))`, but with at most `limit` running at once. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Run `fn` once per key and share the result. Failures are not remembered. */
export function once<T>(
  memo: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const hit = memo.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const pending = fn();
  memo.set(key, pending);
  pending.catch(() => memo.delete(key));
  return pending;
}

/** Collapse line numbers into sorted, inclusive ranges: 1,2,3,7 → 1-3, 7-7. */
export function toRanges(lines: readonly number[]): Array<[start: number, end: number]> {
  const ranges: Array<[number, number]> = [];
  for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
}
