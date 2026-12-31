import { anchorComments, type AnchoredThread } from "./anchor.js";
import { FOREVER, SHORT_TTL, type Cache } from "./cache.js";
import type { Forge, PullDetail, PullRef, RepoRef } from "./forge/types.js";
import { resolveLine, type Resolution, type ResolveOptions } from "./resolve.js";

export interface ExplainTarget {
  file: string;
  start: number;
  end: number;
}

export interface LineExplanation {
  file: string;
  line: number;
  resolution: Resolution;
  pull: PullDetail | null;
  matchedBy: PullRef["matchedBy"] | null;
  threads: AnchoredThread[];
  warnings: string[];
}

export interface ExplainOptions extends ResolveOptions {
  proximity?: number;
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
  const key = `pr:${repo.host}/${repo.owner}/${repo.repo}:${number}`;
  const hit = cache.get<PullDetail>(key);
  if (hit) return hit;
  const detail = await forge.getPullDetail(repo, number);
  cache.set(key, detail, detail.merged || detail.state === "CLOSED" ? FOREVER : SHORT_TTL);
  return detail;
}

/** Resolve one line all the way to its PR, review threads and linked issues. */
export async function explainLine(
  root: string,
  file: string,
  line: number,
  ctx: { forge: Forge | null; repo: RepoRef | null; cache: Cache },
  options: ExplainOptions = {},
): Promise<LineExplanation> {
  const warnings: string[] = [];
  const resolution = await resolveLine(root, file, line, options);

  if (resolution.truncated) {
    warnings.push(
      `stopped after ${options.maxDepth ?? 5} formatting commits; the real author may be further back`,
    );
  }

  const result: LineExplanation = {
    file,
    line,
    resolution,
    pull: null,
    matchedBy: null,
    threads: [],
    warnings,
  };

  if (resolution.commit.status === "uncommitted") {
    warnings.push("this line is not committed yet");
    return result;
  }
  if (!ctx.forge || !ctx.repo) return result;

  const pulls = await pullsForCommit(
    ctx.forge,
    ctx.repo,
    ctx.cache,
    resolution.commit.sha,
    resolution.commit.summary,
  );
  const best = pulls[0];
  if (!best) {
    warnings.push(
      "no pull request found for this commit (direct push, or a rebase-merge that rewrote the SHA)",
    );
    return result;
  }

  const detail = await pullDetail(ctx.forge, ctx.repo, ctx.cache, best.number);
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
    { proximity: options.proximity ?? 5 },
  );

  return result;
}
