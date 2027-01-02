import { anchorComments, type AnchoredThread } from "./anchor.js";
import { FOREVER, SHORT_TTL, type Cache } from "./cache.js";
import type { Forge, PullDetail, PullRef, RepoRef } from "../forge/types.js";
import { ForgeError } from "../forge/github.js";
import { commitBody } from "./noise.js";
import { mapLimit, once } from "./batch.js";
import { resolveLines, type Resolution, type ResolveOptions } from "./resolve.js";

export interface ExplainTarget {
  file: string;
  start: number;
  end: number;
}

export interface LineExplanation {
  file: string;
  line: number;
  resolution: Resolution;
  /** The authoring commit's message, minus its subject. */
  commitBody: string;
  pull: PullDetail | null;
  matchedBy: PullRef["matchedBy"] | null;
  threads: AnchoredThread[];
  warnings: string[];
}

export interface ExplainOptions extends ResolveOptions {
  proximity?: number;
  /** Only match comments on this side of the diff. */
  side?: "LEFT" | "RIGHT";
}

/** A squash this big means line-level attribution is mostly guesswork. */
const BIG_SQUASH_COMMITS = 10;
const BIG_SQUASH_FILES = 30;

async function pullsForCommit(
  forge: Forge,
  repo: RepoRef,
  cache: Cache,
  sha: string,
  subject: string,
): Promise<PullRef[]> {
  const key = `pulls:${repo.host}/${repo.owner}/${repo.repo}:${sha}`;
  const hit = cache.get<PullRef[]>(key);
  if (hit) return hit;
  const pulls = await forge.getPullsForCommit(repo, sha, subject);
  cache.set(key, pulls, pulls.length > 0 ? FOREVER : SHORT_TTL);
  return pulls;
}

async function pullDetail(
  forge: Forge,
  repo: RepoRef,
  cache: Cache,
  number: number,
): Promise<PullDetail> {
  // Bump the version when PullDetail gains fields: merged PRs are cached forever.
  const key = `pr2:${repo.host}/${repo.owner}/${repo.repo}:${number}`;
  const hit = cache.get<PullDetail>(key);
  if (hit) return hit;
  const detail = await forge.getPullDetail(repo, number);
  cache.set(key, detail, detail.merged || detail.state === "CLOSED" ? FOREVER : SHORT_TTL);
  return detail;
}

export interface ExplainContext {
  forge: Forge | null;
  repo: RepoRef | null;
  cache: Cache;
  /**
   * Set once the forge proves unreachable, so the rest of a range reports it
   * without waiting on more doomed requests. Cached PRs are still used.
   */
  forgeDown?: ForgeError;
  /** Answers already fetched in this run, so lines can share them. */
  memo?: Map<string, Promise<unknown>>;
}

/** Stand-in for a forge that already failed: cache hits work, requests don't. */
function downForge(name: string, error: ForgeError): Forge {
  const fail = async (): Promise<never> => {
    throw error;
  };
  return { name, getPullsForCommit: fail, getPullDetail: fail };
}

/** Commits to look up at once. GitHub discourages heavy parallel use. */
const PARALLEL_LOOKUPS = 4;

/** Resolve one line all the way to its PR, review threads and linked issues. */
export async function explainLine(
  root: string,
  file: string,
  line: number,
  ctx: ExplainContext,
  options: ExplainOptions = {},
): Promise<LineExplanation> {
  const [explanation] = await explainLines(root, file, [line], ctx, options);
  return explanation!;
}

/** `explainLine` for many lines of one file, asking about each commit once. */
export async function explainLines(
  root: string,
  file: string,
  lines: readonly number[],
  ctx: ExplainContext,
  options: ExplainOptions = {},
): Promise<LineExplanation[]> {
  const resolutions = await resolveLines(root, file, lines, options);
  return mapLimit(resolutions, PARALLEL_LOOKUPS, (resolution) =>
    explainResolution(root, file, resolution, ctx, options),
  );
}

/** Add the pull request and discussion to a line that is already resolved. */
export async function explainResolution(
  root: string,
  file: string,
  resolution: Resolution,
  ctx: ExplainContext,
  options: ExplainOptions,
): Promise<LineExplanation> {
  const line = resolution.chain[0]!.line;
  const memo = (ctx.memo ??= new Map());
  const warnings: string[] = [];

  if (resolution.truncated) {
    warnings.push(
      `stopped after ${options.maxDepth ?? 5} formatting commits; the real author may be further back`,
    );
  }

  const result: LineExplanation = {
    file,
    line,
    resolution,
    commitBody: "",
    pull: null,
    matchedBy: null,
    threads: [],
    warnings,
  };

  if (resolution.commit.status === "uncommitted") {
    warnings.push("this line is not committed yet");
    return result;
  }
  const { sha } = resolution.commit;
  result.commitBody = await once(memo, `body ${sha}`, () => commitBody(root, sha));
  if (!ctx.forge || !ctx.repo) return result;

  try {
    const forge = ctx.forgeDown ? downForge(ctx.forge.name, ctx.forgeDown) : ctx.forge;
    await attachPull(result, forge, ctx.repo, ctx.cache, memo, options);
  } catch (err) {
    // The blame result stands on its own; losing the PR must not lose it too.
    if (!(err instanceof ForgeError)) throw err;
    if (err.unavailable) ctx.forgeDown = err;
    warnings.push(`PR lookup failed, showing the commit only: ${err.message}`);
  }
  return result;
}

/** Fill in the PR, its warnings, and the threads near the line. */
async function attachPull(
  result: LineExplanation,
  forge: Forge,
  repo: RepoRef,
  cache: Cache,
  memo: Map<string, Promise<unknown>>,
  options: ExplainOptions,
): Promise<void> {
  const { resolution, warnings } = result;
  const { sha, summary } = resolution.commit;
  const pulls = await once(memo, `pulls ${sha}`, () =>
    pullsForCommit(forge, repo, cache, sha, summary),
  );
  const best = pulls[0];
  if (!best) {
    warnings.push(
      "no pull request found for this commit (direct push, or a rebase-merge that rewrote the SHA)",
    );
    return;
  }

  const detail = await once(memo, `pull ${best.number}`, () =>
    pullDetail(forge, repo, cache, best.number),
  );
  result.pull = detail;
  result.matchedBy = best.matchedBy;
  if (best.matchedBy === "message") {
    warnings.push("matched by commit message, not SHA — attribution may be wrong");
  }
  if (detail.commitCount >= BIG_SQUASH_COMMITS && detail.changedFiles >= BIG_SQUASH_FILES) {
    warnings.push(
      `large PR (${detail.commitCount} commits, ${detail.changedFiles} files) — line-level anchoring is less reliable`,
    );
  }

  const paths = [...new Set([resolution.commit.file, result.file, resolution.blame.filename])];
  result.threads = anchorComments(
    detail.reviewComments,
    paths.filter(Boolean),
    resolution.blame.originalLine,
    { proximity: options.proximity ?? 5, ...(options.side ? { side: options.side } : {}) },
  );
}
