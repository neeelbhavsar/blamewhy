import { blame, type BlameLine, type BlameOptions } from "../git/blame.js";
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

/**
 * Where did this line live in the parent commit? Positional mapping alone is
 * wrong for re-wrapped code — a formatter can turn one line into five — so
 * inside a changed hunk we match on content and fall back to position.
 */
async function lineInParent(
  root: string,
  sha: string,
  parentSha: string,
  file: string,
  parentFile: string,
  line: number,
  content: string,
): Promise<number> {
  const diff = await gitOrNull(root, [
    "diff",
    "--no-color",
    "-U0",
    parentSha,
    sha,
    "--",
    parentFile,
    file,
  ]);
  if (!diff) return line;

  const hunks = parseHunks(diff);
  const positional = mapLineThroughHunks(hunks, line);
  const range = oldRangeForLine(hunks, line);
  if (!range || !content.trim()) return positional;

  const parentText = await gitOrNull(root, ["show", `${parentSha}:${parentFile}`]);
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
  const { maxDepth = 5, noWalk = false, ...blameOptions } = options;

  const chain: ChainStep[] = [];
  let currentFile = file;
  let currentLine = line;
  let rev = blameOptions.rev;
  let depth = 0;

  for (;;) {
    const entries = await blame(root, currentFile, currentLine, currentLine, {
      ...blameOptions,
      ...(rev ? { rev } : {}),
    });
    const entry = entries[0];
    if (!entry) {
      throw new Error(`No blame information for ${currentFile}:${currentLine}`);
    }

    if (entry.uncommitted) {
      const step = stepFrom(entry, currentFile, currentLine, "uncommitted");
      step.reason = "not committed yet";
      chain.push(step);
      return { chain, commit: step, blame: entry, truncated: false };
    }

    const blamedFile = entry.filename || currentFile;

    if (noWalk || depth >= maxDepth) {
      const step = stepFrom(entry, blamedFile, currentLine, "authored");
      chain.push(step);
      return { chain, commit: step, blame: entry, truncated: depth >= maxDepth && !noWalk };
    }

    const verdict = await classifyNoise(root, entry.sha, blamedFile);
    if (!verdict.noise) {
      const step = stepFrom(entry, blamedFile, currentLine, "authored");
      step.filesTouched = verdict.filesTouched;
      chain.push(step);
      return { chain, commit: step, blame: entry, truncated: false };
    }

    const parentSha = entry.previousSha ?? `${entry.sha}^`;
    const parentFile = entry.previousFilename ?? blamedFile;
    const parentExists = await gitOrNull(root, ["rev-parse", "--verify", `${parentSha}^{commit}`]);
    if (!parentExists) {
      const step = stepFrom(entry, blamedFile, currentLine, "authored");
      chain.push(step);
      return { chain, commit: step, blame: entry, truncated: false };
    }

    const skipped = stepFrom(entry, blamedFile, currentLine, "skipped");
    skipped.noiseKind = verdict.kind ?? undefined;
    skipped.reason = verdict.reason;
    skipped.filesTouched = verdict.filesTouched;
    if (!skipped.summary) skipped.summary = await commitSubject(root, entry.sha);
    chain.push(skipped);

    currentLine = await lineInParent(
      root,
      entry.sha,
      parentSha,
      blamedFile,
      parentFile,
      currentLine,
      entry.content,
    );
    currentFile = parentFile;
    rev = parentSha;
    depth++;
  }
}
