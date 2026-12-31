import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(message: string, readonly args: string[]) {
    super(message);
    this.name = "GitError";
  }
}

/** Run a git command in `cwd` and return stdout. */
export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError((e.stderr || e.message).trim(), args);
  }
}

/** Same as `git`, but returns null instead of throwing. */
export async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

export interface RepoContext {
  /** Absolute path to the working tree root. */
  root: string;
  /** Absolute path to the .git directory. */
  gitDir: string;
}

export async function repoContext(cwd: string): Promise<RepoContext> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const gitDirRaw = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return { root: path.resolve(root), gitDir: path.resolve(gitDirRaw) };
}

/**
 * Path of `file` relative to the repo root, with forward slashes. Both sides go
 * through realpath first: on Windows the same file can be reached by an 8.3
 * short path or a differently-cased drive letter, and git rejects the result.
 */
export function toRepoRelative(root: string, file: string): string {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(root), real(file));
  return rel.split(path.sep).join("/");
}

export interface RemoteInfo {
  host: string;
  owner: string;
  repo: string;
}

/**
 * Parse an `origin`-style remote URL. Handles ssh, scp-like, https and
 * `git://` forms, with or without a trailing `.git`.
 */
export function parseRemote(url: string): RemoteInfo | null {
  const trimmed = url.trim().replace(/\.git$/, "");
  // scp-like: git@github.com:owner/repo
  const scp = /^(?:[^@]+@)?([^:/]+):(.+)$/.exec(trimmed);
  let host: string | undefined;
  let pathPart: string | undefined;
  if (/^[a-z+]+:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      host = u.host;
      pathPart = u.pathname.replace(/^\//, "");
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1];
    pathPart = scp[2];
  }
  if (!host || !pathPart) return null;
  const segments = pathPart.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const repo = segments[segments.length - 1]!;
  const owner = segments.slice(0, -1).join("/");
  return { host, owner, repo };
}

export async function getRemote(cwd: string, name = "origin"): Promise<RemoteInfo | null> {
  const url = await gitOrNull(cwd, ["remote", "get-url", name]);
  if (!url) {
    // Fall back to the first remote we can find.
    const all = await gitOrNull(cwd, ["remote"]);
    const first = all?.split("\n").map((s) => s.trim()).find(Boolean);
    if (!first || first === name) return null;
    return getRemote(cwd, first);
  }
  return parseRemote(url);
}
