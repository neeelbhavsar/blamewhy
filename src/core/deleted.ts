import { git, gitOrNull } from "../git/git.js";
import {
  explainResolution,
  type ExplainContext,
  type ExplainOptions,
  type LineExplanation,
} from "./explain.js";
import { mapLimit } from "./batch.js";
import { likeness, SAME_LINE, SAME_LINE_ALONE } from "./history.js";
import { normalizeBlock } from "./noise.js";
import type { ChainStep } from "./resolve.js";

/** A commit that removed some code. */
export interface Removal {
  /** Where the code was, in the version before the commit. */
  file: string;
  line: number;
  before: string;
  /** What the line became; null when it was deleted outright. */
  after: string | null;
  /** Other lines with the same code that the commit also removed. */
  others: number;
  commit: ChainStep;
}

export interface ExplainedRemoval extends Omit<Removal, "commit"> {
  explanation: LineExplanation;
}

export interface Place {
  file: string;
  line: number;
}

export interface Deletions {
  /** Newest first. */
  removals: ExplainedRemoval[];
  /** True when older removals may have been left out. */
  more: boolean;
  /** Where the code still is, if anywhere. */
  present: Place | null;
  /** Where the code is in the last commit, when only uncommitted work removed it. */
  uncommitted: Place | null;
}

export interface DeletedOptions extends ExplainOptions {
  /** Repo-relative file or folder to search. Everything by default. */
  path?: string;
}

const MAX_REMOVALS = 5;
/** Commits to read, counting those that only added or moved the code. */
const MAX_COMMITS = 200;
const PARALLEL = 4;

interface Change {
  /** Null on the side where the file doesn't exist. */
  from: string | null;
  to: string | null;
  hunks: Array<{ oldStart: number; removed: string[]; added: string[] }>;
}

/** Parse a `-U0` patch. Counts lines, since code can look like a header. */
export function parsePatch(patch: string): Change[] {
  const changes: Change[] = [];
  const lines = patch.split("\n");
  const name = (raw: string): string | null => {
    const text = raw.slice(4).replace(/\t$/, "");
    return text === "/dev/null" ? null : text.replace(/^"?[ab]\//, "").replace(/"$/, "");
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) changes.push({ from: null, to: null, hunks: [] });
    const change = changes.at(-1);
    if (!change) continue;
    if (line.startsWith("--- ")) change.from = name(line);
    else if (line.startsWith("+++ ")) change.to = name(line);
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!header) continue;

    let removing = Number(header[2] ?? 1);
    let adding = Number(header[3] ?? 1);
    const hunk = { oldStart: Number(header[1]), removed: [] as string[], added: [] as string[] };
    while (removing + adding > 0 && i + 1 < lines.length) {
      const body = lines[++i]!;
      if (body.startsWith("-")) {
        hunk.removed.push(body.slice(1).replace(/\r$/, ""));
        removing--;
      } else if (body.startsWith("+")) {
        hunk.added.push(body.slice(1).replace(/\r$/, ""));
        adding--;
      } // else "\ No newline at end of file"
    }
    change.hunks.push(hunk);
  }
  return changes;
}

const occurrences = (lines: string[], code: string): number =>
  normalizeBlock(lines).split(code).length - 1;

/** What a commit's patch removed, or null if the code only moved or was reformatted. */
function findRemoval(changes: Change[], text: string, path: string): Omit<Removal, "commit"> | null {
  const code = normalizeBlock([text]);
  let balance = 0;
  const found: Array<Omit<Removal, "commit" | "others">> = [];
  for (const { from, hunks } of changes) {
    for (const { oldStart, removed, added } of hunks) {
      balance += occurrences(removed, code) - occurrences(added, code);
      if (from === null || (path && from !== path && !from.startsWith(`${path}/`))) continue;
      const alone = removed.length === 1 && added.length === 1;
      for (const [i, before] of removed.entries()) {
        if (!before.includes(text)) continue;
        let after: string | null = null;
        let best = alone ? SAME_LINE_ALONE : SAME_LINE;
        for (const candidate of added) {
          const score = likeness(before, candidate);
          if (score >= best && !candidate.includes(text)) [best, after] = [score, candidate];
        }
        found.push({ file: from, line: oldStart + i, before, after });
      }
    }
  }
  const first = found[0];
  return balance > 0 && first ? { ...first, others: Math.min(balance, found.length) - 1 } : null;
}

/** Commits that removed `text`, newest first. */
export async function findRemovals(
  root: string,
  text: string,
  options: { path?: string; rev?: string } = {},
): Promise<{ removals: Removal[]; more: boolean }> {
  const { path = "", rev = "HEAD" } = options;
  // Resolved first, so that a revision can't be read as an option.
  const start = (await git(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]))
    .trim()
    .split("\n")
    .at(-1)!;
  const log = await git(root, [
    "--literal-pathspecs",
    "log",
    "--format=%H%x00%an%x00%at%x00%s",
    `--max-count=${MAX_COMMITS}`,
    "--no-textconv",
    `-S${text}`,
    start,
    "--",
    ...(path ? [path] : []),
  ]);
  const commits = log.split("\n").filter(Boolean);

  const removals: Removal[] = [];
  for (let i = 0; i < commits.length; i += PARALLEL) {
    const batch = await mapLimit(commits.slice(i, i + PARALLEL), PARALLEL, async (entry) => {
      const [sha, author, time, summary] = entry.split("\0") as [string, string, string, string];
      // The whole commit, not just `path`: the code may have moved elsewhere.
      const patch = await git(root, [
        "-c",
        "core.quotePath=false",
        "diff-tree",
        "-r",
        "-p",
        "-U0",
        "-M",
        "--no-commit-id",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        `-S${text}`,
        sha,
      ]);
      const removal = findRemoval(parsePatch(patch), text, path);
      if (!removal) return null;
      const { file, line } = removal;
      const commit: ChainStep = {
        sha,
        summary,
        author,
        authorTime: Number(time),
        file,
        line,
        status: "authored",
      };
      return { ...removal, commit };
    });
    removals.push(...batch.filter((removal) => removal !== null));
    if (removals.length > MAX_REMOVALS) break;
  }
  return {
    removals: removals.slice(0, MAX_REMOVALS),
    more: removals.length > MAX_REMOVALS || commits.length === MAX_COMMITS,
  };
}

/** The first place `text` still is, in the working tree or at `rev`. */
async function stillAt(root: string, text: string, rev?: string): Promise<Place | null> {
  const out = await gitOrNull(root, [
    "grep",
    "--no-color",
    "--full-name",
    "-I",
    "-n",
    "-z",
    "-F",
    "-e",
    text,
    ...(rev ? [rev] : []),
    "--",
  ]);
  const [name, line] = out?.split("\0", 2) ?? [];
  if (!name || !line) return null;
  return { file: rev ? name.slice(rev.length + 1) : name, line: Number(line) };
}

/** `findRemovals`, with the pull request and discussion behind each one. */
export async function explainDeleted(
  root: string,
  text: string,
  ctx: ExplainContext,
  options: DeletedOptions = {},
): Promise<Deletions> {
  const [{ removals, more }, present] = await Promise.all([
    findRemovals(root, text, options),
    stillAt(root, text, options.rev),
  ]);
  const uncommitted = present || options.rev ? null : await stillAt(root, text, "HEAD");
  const explained = await mapLimit(removals, PARALLEL, async ({ commit, ...removal }) => {
    const { file, line, before } = removal;
    const resolution = {
      chain: [commit],
      commit,
      blame: {
        line,
        originalLine: line,
        sha: commit.sha,
        author: commit.author,
        authorMail: "",
        authorTime: commit.authorTime,
        summary: commit.summary,
        filename: file,
        content: before,
        uncommitted: false,
      },
      content: before,
      truncated: false,
    };
    // Comments on removed lines are on the old side of the diff.
    const explanation = await explainResolution(root, file, resolution, ctx, {
      ...options,
      side: "LEFT",
    });
    return { ...removal, explanation };
  });
  return { removals: explained, more, present, uncommitted };
}
