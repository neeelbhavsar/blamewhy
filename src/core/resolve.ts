import { blameRanges, type BlameLine, type BlameOptions } from "../git/blame.js";
import { mapLimit, once } from "./batch.js";
import { gitOrNull } from "../git/git.js";
import { classifyNoise, commitSubject, normalizeCode, type NoiseKind } from "./noise.js";

export interface ChainStep {
  sha: string;
  summary: string;
  author: string;
  authorTime: number;
  file: string;
  line: number;
  /** "skipped" steps are noise commits we walked past. */
  status: "skipped" | "authored" | "uncommitted";
  noiseKind?: NoiseKind;
  reason?: string;
  filesTouched?: number;
}

export interface Resolution {
  /** Every commit we considered, oldest last: [noise..., authoring commit]. */
  chain: ChainStep[];
  /** The commit we believe actually authored this line. */
  commit: ChainStep;
  /** The blame entry backing `commit`. */
  blame: BlameLine;
  /** The line's text in the version we were asked about. */
  content: string;
  /** True if we hit the depth limit while still on noise commits. */
  truncated: boolean;
}

export interface ResolveOptions extends BlameOptions {
  /** How many noise commits to walk past before giving up. Default 5. */
  maxDepth?: number;
  /** Skip noise detection entirely. */
  noWalk?: boolean;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(diff)) !== null) {
    hunks.push({
      oldStart: Number(m[1]),
      oldCount: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newCount: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return hunks;
}

/**
 * Translate a line number in the *new* side of a diff to the closest
 * corresponding line on the *old* side. Lines outside every hunk shift by the
 * accumulated delta; lines inside a hunk map to the hunk's old range (clamped),
 * which is what we want for cosmetic rewrites where the two sides correspond.
 */
export function mapLineThroughHunks(hunks: Hunk[], newLine: number): number {
  let delta = 0;
  for (const h of hunks) {
    const newEnd = h.newStart + Math.max(h.newCount, 1) - 1;
    if (h.newCount === 0) {
      // Pure deletion from the old side, anchored before newStart.
      if (newLine > h.newStart) delta += h.oldCount;
      continue;
    }
    if (newLine < h.newStart) break;
    if (newLine <= newEnd) {
      if (h.oldCount === 0) return Math.max(1, h.oldStart); // purely added
      const offset = Math.min(newLine - h.newStart, h.oldCount - 1);
      return h.oldStart + offset;
    }
    delta += h.oldCount - h.newCount;
  }
  return Math.max(1, newLine + delta);
}

/** The old-side range of the hunk containing `newLine`, if any. */
export function oldRangeForLine(
  hunks: Hunk[],
  newLine: number,
): { start: number; end: number } | null {
  for (const h of hunks) {
    if (h.newCount === 0) continue;
    const newEnd = h.newStart + h.newCount - 1;
    if (newLine >= h.newStart && newLine <= newEnd && h.oldCount > 0) {
      return { start: h.oldStart, end: h.oldStart + h.oldCount - 1 };
    }
  }
  return null;
}

/** 1.0 for identical normalized text, a ratio for containment, 0 otherwise. */
export function similarity(a: string, b: string): number {
  const x = normalizeCode(a);
  const y = normalizeCode(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }
  return 0;
}

/** Git answers shared by every line in one batch. */
type Memo = Map<string, Promise<unknown>>;

/** Git processes to run at once, and lines to ask each one about. */
const PARALLEL = 4;
const MAX_LINES_PER_BLAME = 400;

/**
 * Where did this line live in the parent commit? Positional mapping alone is
 * wrong for re-wrapped code — a formatter can turn one line into five — so
 * inside a changed hunk we match on content and fall back to position.
 */
async function lineInParent(
  memo: Memo,
  root: string,
  sha: string,
  parentSha: string,
  file: string,
  parentFile: string,
  line: number,
  content: string,
): Promise<number> {
  const diff = await once(memo, `diff ${parentSha} ${sha} ${parentFile}\0${file}`, () =>
    gitOrNull(root, ["diff", "--no-color", "-U0", parentSha, sha, "--", parentFile, file]),
  );
  if (!diff) return line;

  const hunks = parseHunks(diff);
  const positional = mapLineThroughHunks(hunks, line);
  const range = oldRangeForLine(hunks, line);
  if (!range || !content.trim()) return positional;

  const parentText = await once(memo, `show ${parentSha} ${parentFile}`, () =>
    gitOrNull(root, ["show", `${parentSha}:${parentFile}`]),
  );
  if (!parentText) return positional;
  const parentLines = parentText.split("\n");

  let best = positional;
  let bestScore = 0;
  for (let candidate = range.start; candidate <= range.end; candidate++) {
    const text = parentLines[candidate - 1];
    if (text === undefined) continue;
    const score = similarity(content, text);
    if (
      score > bestScore ||
      (score === bestScore &&
        score > 0 &&
        Math.abs(candidate - positional) < Math.abs(best - positional))
    ) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : positional;
}

function stepFrom(entry: BlameLine, file: string, line: number, status: ChainStep["status"]): ChainStep {
  return {
    sha: entry.sha,
    summary: entry.summary,
    author: entry.author,
    authorTime: entry.authorTime,
    file,
    line,
    status,
  };
}

/**
 * Blame a line, then walk past commits that only reformatted it, so the result
 * is the commit that actually wrote the code.
 */
export async function resolveLine(
  root: string,
  file: string,
  line: number,
  options: ResolveOptions = {},
): Promise<Resolution> {
  const [resolution] = await resolveLines(root, file, [line], options);
  return resolution!;
}

/** One line partway through its walk back through history. */
interface Walk {
  index: number;
  chain: ChainStep[];
  content: string;
  rev: string | undefined;
  file: string;
  line: number;
}

/**
 * `resolveLine` for many lines of one file, in the order given. All lines take
 * each step back together, so git runs once per version rather than per line.
 */
export async function resolveLines(
  root: string,
  file: string,
  lines: readonly number[],
  options: ResolveOptions = {},
): Promise<Resolution[]> {
  const { maxDepth = 5, noWalk = false, ...blameOptions } = options;
  const memo: Memo = new Map();
  const results = new Array<Resolution>(lines.length);

  let walks: Walk[] = lines.map((line, index) => ({
    index,
    chain: [],
    content: "",
    rev: blameOptions.rev,
    file,
    line,
  }));

  for (let depth = 0; walks.length > 0; depth++) {
    const blamed = await blameWalks(root, walks, blameOptions);
    const next = await mapLimit(blamed, PARALLEL, async ({ walk, entry }) => {
      const { chain } = walk;
      if (depth === 0) walk.content = entry.content;
      const blamedFile = entry.filename || walk.file;

      const finish = (step: ChainStep, truncated = false): null => {
        chain.push(step);
        results[walk.index] = {
          chain,
          commit: step,
          blame: entry,
          content: walk.content,
          truncated,
        };
        return null;
      };

      if (entry.uncommitted) {
        const step = stepFrom(entry, walk.file, walk.line, "uncommitted");
        step.reason = "not committed yet";
        return finish(step);
      }

      const authored = stepFrom(entry, blamedFile, walk.line, "authored");
      if (noWalk || depth >= maxDepth) return finish(authored, !noWalk);

      const verdict = await once(memo, `noise ${entry.sha} ${blamedFile}`, () =>
        classifyNoise(root, entry.sha, blamedFile),
      );
      if (!verdict.noise) {
        authored.filesTouched = verdict.filesTouched;
        return finish(authored);
      }

      const parentSha = entry.previousSha ?? `${entry.sha}^`;
      const parentFile = entry.previousFilename ?? blamedFile;
      const parentExists = await once(memo, `exists ${parentSha}`, () =>
        gitOrNull(root, ["rev-parse", "--verify", `${parentSha}^{commit}`]),
      );
      if (!parentExists) return finish(authored);

      const skipped = stepFrom(entry, blamedFile, walk.line, "skipped");
      skipped.noiseKind = verdict.kind ?? undefined;
      skipped.reason = verdict.reason;
      skipped.filesTouched = verdict.filesTouched;
      if (!skipped.summary) skipped.summary = await commitSubject(root, entry.sha);
      chain.push(skipped);

      const line = await lineInParent(
        memo,
        root,
        entry.sha,
        parentSha,
        blamedFile,
        parentFile,
        // Where the line sat in that commit; later commits may have moved it.
        entry.originalLine,
        entry.content,
      );
      return { ...walk, rev: parentSha, file: parentFile, line };
    });
    walks = next.filter((walk) => walk !== null);
  }
  return results;
}

/**
 * Blame every walk's current line, grouping those at the same file version.
 *
 * Neighbouring lines never share a git call. Git's copy detection (-C) weighs a
 * whole block at once, so blaming 280-290 can credit line 283 to an unrelated
 * commit that blaming 283 alone would not. Odd and even lines go separately,
 * which keeps a line's answer the same however it was asked for.
 */
async function blameWalks(
  root: string,
  walks: Walk[],
  options: BlameOptions,
): Promise<Array<{ walk: Walk; entry: BlameLine }>> {
  const groups = new Map<string, Walk[]>();
  for (const walk of walks) {
    const key = `${walk.rev ?? ""}\0${walk.file}`;
    const group = groups.get(key);
    if (group) group.push(walk);
    else groups.set(key, [walk]);
  }

  const jobs = [...groups.values()].flatMap((group) => {
    const unique = [...new Set(group.map((walk) => walk.line))].sort((a, b) => a - b);
    return [0, 1].flatMap((parity) => {
      const lines = unique.filter((line) => line % 2 === parity);
      const chunks = [];
      for (let i = 0; i < lines.length; i += MAX_LINES_PER_BLAME) {
        chunks.push({ group, lines: new Set(lines.slice(i, i + MAX_LINES_PER_BLAME)) });
      }
      return chunks;
    });
  });

  const blamed = await mapLimit(jobs, PARALLEL, async ({ group, lines }) => {
    const { file, rev } = group[0]!;
    const ranges = [...lines].map((line) => [line, line] as const);
    const entries = await blameRanges(root, file, ranges, { ...options, ...(rev ? { rev } : {}) });
    const byLine = new Map(entries.map((entry) => [entry.line, entry]));
    return group
      .filter((walk) => lines.has(walk.line))
      .map((walk) => {
        const entry = byLine.get(walk.line);
        if (!entry) throw new Error(`${walk.file} has no line ${walk.line}`);
        return { walk, entry };
      });
  });
  return blamed.flat();
}
