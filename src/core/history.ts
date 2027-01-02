import { type BlameLine } from "../git/blame.js";
import { gitOrNull } from "../git/git.js";
import { mapLimit } from "./batch.js";
import {
  explainResolution,
  type ExplainContext,
  type ExplainOptions,
  type LineExplanation,
} from "./explain.js";
import { normalizeCode } from "./noise.js";
import {
  mapLineThroughHunks,
  parseHunks,
  resolveLine,
  type Resolution,
  type ResolveOptions,
} from "./resolve.js";

/** One meaningful change to a line. */
export interface LineChange {
  /** The line before this change; null when this is where it first appeared. */
  before: string | null;
  after: string;
  explanation: LineExplanation;
}

export interface LineHistory {
  /** Newest first. */
  changes: LineChange[];
  /** True when older changes were left out. */
  more: boolean;
}

const MAX_CHANGES = 20;
/** Commits to look through, counting those that turn out not to matter. */
const MAX_STEPS = 100;
const PARALLEL_LOOKUPS = 4;
/** How alike two lines must be to count as the same line, edited. */
export const SAME_LINE = 0.6;
/** Less is enough when a commit swapped exactly one line for one other. */
export const SAME_LINE_ALONE = 0.35;

/** Share of letter pairs two lines have in common: 1 is identical, 0 unrelated. */
export function likeness(a: string, b: string): number {
  const x = normalizeCode(a);
  const y = normalizeCode(b);
  if (x === y) return x ? 1 : 0;
  if (x.length < 2 || y.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const pair = x.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const pair = y.slice(i, i + 2);
    const left = pairs.get(pair) ?? 0;
    if (left > 0) {
      pairs.set(pair, left - 1);
      shared++;
    }
  }
  return (2 * shared) / (x.length + y.length - 2);
}

/** A line in an older version of a file. */
interface Position {
  rev: string;
  file: string;
  line: number;
  content: string;
}

/**
 * The line that `entry`'s commit edited to produce its line, in the version
 * before. Null when the commit wrote the line from scratch.
 */
async function previousLine(
  root: string,
  entry: BlameLine,
): Promise<Position | null> {
  const { previousSha: rev, previousFilename: file } = entry;
  if (!rev || !file) return null;

  const [diff, text] = await Promise.all([
    gitOrNull(root, [
      "--literal-pathspecs",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      "-U0",
      rev,
      // Uncommitted lines are compared with the working tree.
      ...(entry.uncommitted ? [] : [entry.sha]),
      "--",
      ...new Set([file, entry.filename]),
    ]),
    gitOrNull(root, ["show", `${rev}:${file}`]),
  ]);
  if (diff === null || text === null) return null;

  const old = text.split("\n");
  const hunks = parseHunks(diff);
  const at = entry.originalLine;
  const hunk = hunks.find((h) => at >= h.newStart && at < h.newStart + h.newCount);
  if (!hunk) {
    const line = mapLineThroughHunks(hunks, at);
    const content = old[line - 1] ?? "";
    return likeness(entry.content, content) >= SAME_LINE ? { rev, file, line, content } : null;
  }

  let best = 0;
  let line = 0;
  for (let n = hunk.oldStart; n < hunk.oldStart + hunk.oldCount; n++) {
    const score = likeness(entry.content, old[n - 1] ?? "");
    if (score > best) [best, line] = [score, n];
  }
  const alone = hunk.oldCount === 1 && hunk.newCount === 1;
  if (best < (alone ? SAME_LINE_ALONE : SAME_LINE)) return null;
  return { rev, file, line, content: old[line - 1]! };
}

/** A commit that changed the line, and the line as it was before. */
export interface HistoryStep {
  resolution: Resolution;
  before: string | null;
}

/** Every commit that meaningfully changed a line, newest first. */
export async function resolveHistory(
  root: string,
  file: string,
  line: number,
  options: ResolveOptions = {},
): Promise<{ steps: HistoryStep[]; more: boolean }> {
  const steps: HistoryStep[] = [];
  let at: Omit<Position, "rev" | "content"> & { rev?: string | undefined } = {
    rev: options.rev,
    file,
    line,
  };
  for (let i = 0; i < MAX_STEPS && steps.length < MAX_CHANGES; i++) {
    const { rev } = at;
    const resolution = await resolveLine(root, at.file, at.line, {
      ...options,
      ...(rev ? { rev } : {}),
    });
    const previous = await previousLine(root, resolution.blame);
    // The commit mattered to the file, but may only have added a comma here.
    const same =
      previous && normalizeCode(previous.content) === normalizeCode(resolution.blame.content);
    if (!same) steps.push({ resolution, before: previous?.content ?? null });
    if (!previous) return { steps, more: false };
    at = previous;
  }
  return { steps, more: true };
}

/** `resolveHistory`, with the pull request and discussion behind each change. */
export async function explainHistory(
  root: string,
  file: string,
  line: number,
  ctx: ExplainContext,
  options: ExplainOptions = {},
): Promise<LineHistory> {
  const { steps, more } = await resolveHistory(root, file, line, options);
  const explained = await mapLimit(steps, PARALLEL_LOOKUPS, ({ resolution }) =>
    explainResolution(root, resolution.chain[0]!.file, resolution, ctx, options),
  );
  const changes = explained.map((explanation, i) => ({
    before: steps[i]!.before,
    after: explanation.resolution.blame.content,
    explanation,
  }));
  return { changes, more };
}
