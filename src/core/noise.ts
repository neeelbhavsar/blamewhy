import { gitOrNull } from "../git/git.js";

export type NoiseKind = "whitespace" | "reflow" | "reorder";

export interface NoiseVerdict {
  /** True when this commit's diff for this file carries no semantic change. */
  noise: boolean;
  kind: NoiseKind | null;
  /** Number of files the commit touched (0 if unknown). */
  filesTouched: number;
  /** The commit subject looks like a formatting/lint sweep. */
  messageSignal: boolean;
  /** Human-readable reason, for the chain display. */
  reason: string;
}

const NOISE_MESSAGE =
  /\b(prettier|eslint|tslint|lint|formatting|reformat|re-format|format|gofmt|rustfmt|clang-format|black|rubocop|autopep8|stylefmt|whitespace|indentation|indent|tabs?\s*(?:to|->)\s*spaces?|spaces?\s*(?:to|->)\s*tabs?|sort\s+imports|organize\s+imports)\b/i;

/**
 * Strip everything a formatter is allowed to change: whitespace, quote style,
 * and trailing separators. Two lines that normalize to the same string differ
 * only cosmetically.
 */
export function normalizeCode(text: string): string {
  return text
    .replace(/\s+/g, "")
    .replace(/'/g, '"')
    .replace(/[,;]+$/g, "");
}

/**
 * Same idea, applied across a whole hunk rather than a single line. Re-wrapping
 * moves separators around (`f(a, b)` becomes `f(\n a,\n b,\n)`), so statement
 * and list separators are dropped entirely here.
 */
export function normalizeBlock(lines: string[]): string {
  return lines
    .join("\n")
    .replace(/\s+/g, "")
    .replace(/'/g, '"')
    .replace(/[,;]/g, "");
}

interface DiffLines {
  added: string[];
  removed: string[];
}

function splitDiff(diff: string): DiffLines {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

function sameMultiset(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

export async function commitFileCount(root: string, sha: string): Promise<number> {
  const out = await gitOrNull(root, [
    "show",
    "--pretty=format:",
    "--name-only",
    "--no-renames",
    sha,
  ]);
  if (!out) return 0;
  return new Set(out.split("\n").map((s) => s.trim()).filter(Boolean)).size;
}

export async function commitSubject(root: string, sha: string): Promise<string> {
  return (await gitOrNull(root, ["show", "-s", "--format=%s", sha]))?.trim() ?? "";
}

/** Everything after the subject line. */
export async function commitBody(root: string, sha: string): Promise<string> {
  return (await gitOrNull(root, ["show", "-s", "--format=%b", sha]))?.trim() ?? "";
}

export async function parentCount(root: string, sha: string): Promise<number> {
  const out = await gitOrNull(root, ["rev-list", "--parents", "-n", "1", sha]);
  if (!out) return 0;
  return out.trim().split(/\s+/).length - 1;
}

/**
 * Decide whether `sha` is a noise commit *for this file*: it touched the file
 * but changed nothing that matters. Merge commits and root commits are never
 * classified as noise.
 */
export async function classifyNoise(
  root: string,
  sha: string,
  file: string,
): Promise<NoiseVerdict> {
  const base: NoiseVerdict = {
    noise: false,
    kind: null,
    filesTouched: 0,
    messageSignal: false,
    reason: "",
  };

  const parents = await parentCount(root, sha);
  if (parents !== 1) {
    return { ...base, reason: parents === 0 ? "root commit" : "merge commit" };
  }

  const [filesTouched, subject] = await Promise.all([
    commitFileCount(root, sha),
    commitSubject(root, sha),
  ]);
  const messageSignal = NOISE_MESSAGE.test(subject);
  const withMeta = { ...base, filesTouched, messageSignal };

  // Cheapest layer: does git itself see any change once whitespace is ignored?
  const numstat = await gitOrNull(root, [
    "diff",
    "-w",
    "-b",
    "--ignore-blank-lines",
    "--numstat",
    `${sha}^`,
    sha,
    "--",
    file,
  ]);
  if (numstat !== null && numstat.trim() === "") {
    return { ...withMeta, noise: true, kind: "whitespace", reason: "whitespace-only" };
  }

  const diff = await gitOrNull(root, [
    "diff",
    "--no-color",
    "-U0",
    `${sha}^`,
    sha,
    "--",
    file,
  ]);
  if (!diff || diff.trim() === "") return withMeta;

  const { added, removed } = splitDiff(diff);
  if (added.length === 0 || removed.length === 0) return withMeta;

  // Line wrapping and quote changes: the file's content is identical once all
  // whitespace and quote style is stripped, even though lines were re-split.
  if (normalizeBlock(added) === normalizeBlock(removed)) {
    return { ...withMeta, noise: true, kind: "reflow", reason: "reflow/quote-only" };
  }

  // Reordering (import sorting): same lines, different order.
  const normAdded = added.map(normalizeCode).filter(Boolean);
  const normRemoved = removed.map(normalizeCode).filter(Boolean);
  if (normAdded.length > 0 && sameMultiset(normAdded, normRemoved)) {
    return { ...withMeta, noise: true, kind: "reorder", reason: "reordering-only" };
  }

  return withMeta;
}
