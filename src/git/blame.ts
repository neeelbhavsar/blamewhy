import fs from "node:fs";
import path from "node:path";
import { git, gitOrNull } from "./git.js";

export interface BlameLine {
  /** Line number in the version we blamed. */
  line: number;
  /** Line number of this line in the commit that introduced it. */
  originalLine: number;
  sha: string;
  author: string;
  authorMail: string;
  /** Author time, seconds since epoch. */
  authorTime: number;
  summary: string;
  filename: string;
  /** Set when the line existed in the parent under this sha/path. */
  previousSha?: string;
  previousFilename?: string;
  content: string;
  /** True for not-yet-committed lines (all-zero sha). */
  uncommitted: boolean;
}

const ZERO_SHA = /^0{40}$/;

export interface BlameOptions {
  /** Revision to blame at. Defaults to the working tree. */
  rev?: string;
  /** Detect whitespace-only changes. Default true. */
  ignoreWhitespace?: boolean;
  /** Detect moved/copied code across files. Default true. */
  detectMoves?: boolean;
  /** Honor .git-blame-ignore-revs / blame.ignoreRevsFile. Default true. */
  useIgnoreRevs?: boolean;
}

/** Resolve the ignore-revs file git itself would use, if it exists. */
export async function ignoreRevsFile(root: string): Promise<string | null> {
  const configured = (await gitOrNull(root, ["config", "--get", "blame.ignoreRevsFile"]))?.trim();
  const candidate = configured
    ? path.isAbsolute(configured)
      ? configured
      : path.join(root, configured)
    : path.join(root, ".git-blame-ignore-revs");
  return fs.existsSync(candidate) ? candidate : null;
}

export async function blame(
  root: string,
  file: string,
  start: number,
  end: number,
  options: BlameOptions = {},
): Promise<BlameLine[]> {
  return blameRanges(root, file, [[start, end]], options);
}

/** Blame several line ranges of one file with a single git process. */
export async function blameRanges(
  root: string,
  file: string,
  ranges: ReadonlyArray<readonly [start: number, end: number]>,
  options: BlameOptions = {},
): Promise<BlameLine[]> {
  const {
    rev,
    ignoreWhitespace = true,
    detectMoves = true,
    useIgnoreRevs = true,
  } = options;

  // Plain --porcelain omits `previous` and `filename` on a commit's later lines.
  const args = ["blame", "--line-porcelain"];
  for (const [start, end] of ranges) args.push("-L", `${start},${end}`);
  if (ignoreWhitespace) args.push("-w");
  if (detectMoves) args.push("-C", "-C", "-C");
  if (useIgnoreRevs) {
    const revsFile = await ignoreRevsFile(root);
    if (revsFile) args.push("--ignore-revs-file", revsFile);
  }
  if (rev) args.push(rev);
  args.push("--", file);

  return parsePorcelain(await git(root, args));
}

/** Parse `git blame --porcelain` or `--line-porcelain` output into one entry per line. */
export function parsePorcelain(output: string): BlameLine[] {
  const lines = output.split("\n");
  const results: BlameLine[] = [];
  // Porcelain only repeats a commit's metadata the first time it appears.
  const commits = new Map<string, Partial<BlameLine>>();

  let i = 0;
  while (i < lines.length) {
    const header = lines[i];
    if (!header) {
      i++;
      continue;
    }
    const m = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?$/.exec(header);
    if (!m) {
      i++;
      continue;
    }
    const sha = m[1]!;
    const originalLine = Number(m[2]);
    const finalLine = Number(m[3]);
    i++;

    const meta = commits.get(sha) ?? {};
    let previousSha: string | undefined;
    let previousFilename: string | undefined;
    let filename: string | undefined;
    let content = "";

    while (i < lines.length) {
      const raw = lines[i]!;
      if (raw.startsWith("\t")) {
        content = raw.slice(1);
        i++;
        break;
      }
      const sep = raw.indexOf(" ");
      const key = sep === -1 ? raw : raw.slice(0, sep);
      const value = sep === -1 ? "" : raw.slice(sep + 1);
      switch (key) {
        case "author":
          meta.author = value;
          break;
        case "author-mail":
          meta.authorMail = value.replace(/^<|>$/g, "");
          break;
        case "author-time":
          meta.authorTime = Number(value);
          break;
        case "summary":
          meta.summary = value;
          break;
        case "filename":
          filename = value;
          break;
        case "previous": {
          const space = value.indexOf(" ");
          previousSha = space === -1 ? value : value.slice(0, space);
          previousFilename = space === -1 ? undefined : value.slice(space + 1);
          break;
        }
        default:
          break;
      }
      i++;
    }

    commits.set(sha, meta);
    if (filename) meta.filename = filename;

    results.push({
      line: finalLine,
      originalLine,
      sha,
      author: meta.author ?? "",
      authorMail: meta.authorMail ?? "",
      authorTime: meta.authorTime ?? 0,
      summary: meta.summary ?? "",
      filename: filename ?? meta.filename ?? "",
      ...(previousSha ? { previousSha } : {}),
      ...(previousFilename ? { previousFilename } : {}),
      content,
      uncommitted: ZERO_SHA.test(sha),
    });
  }

  return results;
}
