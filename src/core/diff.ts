import { git, gitOrNull } from "../git/git.js";
import { mapLimit, toRanges } from "./batch.js";
import { explainLines, type ExplainContext, type ExplainOptions, type LineExplanation } from "./explain.js";
import { parseHunks } from "./resolve.js";

/** Existing lines of one file that a diff edits or deletes. */
export interface TouchedFile {
  /** Path in the base version, which differs from today's after a rename. */
  file: string;
  lines: number[];
}

/** Touched lines of one file that came from the same commit. */
export interface TouchedGroup {
  file: string;
  ranges: Array<[start: number, end: number]>;
  /** The first line that isn't just punctuation, as it was in the base version. */
  sample: string;
  explanation: LineExplanation;
}

export interface DiffExplanation {
  /** The commit the changes are compared with. */
  base: string;
  groups: TouchedGroup[];
  /** Touched lines left out because the diff was too large. */
  omittedLines: number;
}

const PARALLEL_FILES = 3;
/** Beyond this, a report is too long to read and slow to produce. */
const MAX_LINES = 2000;

/**
 * The commit to compare the working tree with: HEAD, or where this branch left
 * `against`, so that newer commits on that branch don't look like our changes.
 * Null when there is no such commit.
 */
export async function diffBase(root: string, against?: string): Promise<string | null> {
  const args = against
    ? ["merge-base", "HEAD", `${against}^{commit}`]
    : ["rev-parse", "--verify", "HEAD^{commit}"];
  return (await gitOrNull(root, args))?.trim() || null;
}

/** Lines of `base` that the working tree edits or deletes. */
export async function touchedLines(root: string, base: string): Promise<TouchedFile[]> {
  // Added files have no history to explain; whitespace edits change no meaning.
  const common = ["--no-color", "--no-ext-diff", "--no-textconv", "-M", "--ignore-submodules"];
  const status = await git(root, [
    "diff",
    ...common,
    "--diff-filter=MRD",
    "--name-status",
    "-z",
    base,
  ]);
  const fields = status.split("\0").filter(Boolean);
  const files: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < fields.length; ) {
    const renamed = fields[i]!.startsWith("R");
    files.push({ from: fields[i + 1]!, to: fields[i + (renamed ? 2 : 1)]! });
    i += renamed ? 3 : 2;
  }

  const touched = await mapLimit(files, PARALLEL_FILES, async ({ from, to }) => {
    const diff = await git(root, [
      "--literal-pathspecs",
      "diff",
      ...common,
      "-w",
      "--ignore-blank-lines",
      "-U0",
      base,
      "--",
      ...new Set([from, to]),
    ]);
    const lines = parseHunks(diff).flatMap((h) =>
      Array.from({ length: h.oldCount }, (_, i) => h.oldStart + i),
    );
    return { file: from, lines };
  });
  return touched.filter((t) => t.lines.length > 0);
}

/** Explain why each line the working tree edits or deletes was there. */
export async function explainDiff(
  root: string,
  base: string,
  ctx: ExplainContext,
  options: ExplainOptions = {},
): Promise<DiffExplanation> {
  let room = MAX_LINES;
  let omittedLines = 0;
  const files = (await touchedLines(root, base)).flatMap(({ file, lines }) => {
    const kept = lines.slice(0, room);
    room -= kept.length;
    omittedLines += lines.length - kept.length;
    return kept.length > 0 ? [{ file, lines: kept }] : [];
  });

  const groups = await mapLimit(files, PARALLEL_FILES, async ({ file, lines }) => {
    const explained = await explainLines(root, file, lines, ctx, { ...options, rev: base });
    return groupByCommit(file, explained);
  });
  return { base, groups: groups.flat(), omittedLines };
}

function groupByCommit(file: string, explained: LineExplanation[]): TouchedGroup[] {
  const byCommit = new Map<string, LineExplanation[]>();
  for (const exp of explained) {
    if (!exp.resolution.content.trim()) continue; // a blank line has no story
    const { sha } = exp.resolution.commit;
    const list = byCommit.get(sha);
    if (list) list.push(exp);
    else byCommit.set(sha, [exp]);
  }
  return [...byCommit.values()].map((list) => {
    const telling = list.find((exp) => /\w/.test(exp.resolution.content)) ?? list[0]!;
    return {
      file,
      ranges: toRanges(list.map((exp) => exp.line)),
      sample: telling.resolution.content.trim(),
      explanation: list.reduce((best, exp) => (closest(exp) < closest(best) ? exp : best)),
    };
  });
}

/** How near the closest review comment is; Infinity when there is none. */
function closest(exp: LineExplanation): number {
  return Math.min(...exp.threads.map((thread) => thread.distance));
}
