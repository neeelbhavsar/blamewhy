import type { ReviewComment } from "../forge/types.js";

export type Relevance = "direct" | "nearby";

export interface AnchoredThread {
  path: string;
  /** The line range the thread was left on, as of the reviewed commit. */
  start: number;
  end: number;
  relevance: Relevance;
  /** 0 for direct hits; otherwise how far the thread sits from our line. */
  distance: number;
  comments: ReviewComment[];
}

export interface AnchorOptions {
  /** How far off a comment can land and still be shown. Default 5. */
  proximity?: number;
  /** Only comments on this side of the diff. LEFT is the version before. */
  side?: "LEFT" | "RIGHT";
}

/** Group a flat comment list into threads via `inReplyToId`. */
export function groupThreads(comments: ReviewComment[]): ReviewComment[][] {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const rootOf = (c: ReviewComment): string => {
    const seen = new Set<string>();
    let current = c;
    while (current.inReplyToId && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = byId.get(current.inReplyToId);
      if (!parent) break;
      current = parent;
    }
    return current.id;
  };

  const groups = new Map<string, ReviewComment[]>();
  for (const c of comments) {
    const key = rootOf(c);
    const list = groups.get(key);
    if (list) list.push(c);
    else groups.set(key, [c]);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return [...groups.values()];
}

/**
 * Prefer `originalLine` — the position as of the reviewed commit, which is what
 * a historical blame line maps onto. Fall back to the current-head position for
 * comments GitHub still considers live.
 */
function rangeOf(c: ReviewComment): { start: number; end: number } | null {
  const end = c.originalLine ?? c.line;
  if (end == null) return null;
  const start = c.originalStartLine ?? c.startLine ?? end;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function samePath(commentPath: string, paths: string[]): boolean {
  return paths.some((p) => p === commentPath);
}

/**
 * Find the review threads that actually discussed this line: exact range hits
 * first, then threads within `proximity` lines (rebases move comments around).
 */
export function anchorComments(
  comments: ReviewComment[],
  paths: string[],
  line: number,
  options: AnchorOptions = {},
): AnchoredThread[] {
  const { proximity = 5, side } = options;
  const threads: AnchoredThread[] = [];

  for (const group of groupThreads(comments)) {
    const root = group[0];
    if (!root) continue;
    const anchored = group.find((c) => rangeOf(c) !== null) ?? root;
    const range = rangeOf(anchored);
    if (!range) continue;
    if (!samePath(anchored.path, paths)) continue;
    if (side && anchored.side !== side) continue;

    let relevance: Relevance;
    let distance: number;
    if (line >= range.start && line <= range.end) {
      relevance = "direct";
      distance = 0;
    } else {
      distance = line < range.start ? range.start - line : line - range.end;
      if (distance > proximity) continue;
      relevance = "nearby";
    }

    threads.push({
      path: anchored.path,
      start: range.start,
      end: range.end,
      relevance,
      distance,
      comments: group,
    });
  }

  return threads.sort(
    (a, b) => a.distance - b.distance || a.start - b.start,
  );
}
