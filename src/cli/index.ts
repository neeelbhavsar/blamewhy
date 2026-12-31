#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCredential } from "../forge/auth.js";
import { openCache } from "../core/cache.js";
import { explainLine, type ExplainContext, type LineExplanation } from "../core/explain.js";
import { GitHubForge } from "../forge/github.js";
import type { Forge, RepoRef } from "../forge/types.js";
import { getRemote, GitError, repoContext, toRepoRelative } from "../git/git.js";
import { parseArgs, parseTarget, USAGE, UsageError, VERSION } from "./args.js";
import { openUrl } from "./open.js";
import { renderBrief, renderExplanation, supportsColor } from "./render.js";

function jsonSafe(exp: LineExplanation): unknown {
  return {
    file: exp.file,
    line: exp.line,
    commit: { ...exp.resolution.commit, body: exp.commitBody },
    chain: exp.resolution.chain,
    pull: exp.pull && {
      number: exp.pull.number,
      title: exp.pull.title,
      body: exp.pull.body,
      author: exp.pull.author,
      url: exp.pull.url,
      state: exp.pull.state,
      merged: exp.pull.merged,
      mergedAt: exp.pull.mergedAt,
      linkedIssues: exp.pull.linkedIssues,
      matchedBy: exp.matchedBy,
    },
    threads: exp.threads.map((t) => ({
      path: t.path,
      start: t.start,
      end: t.end,
      relevance: t.relevance,
      distance: t.distance,
      comments: t.comments.map((c) => ({
        author: c.author,
        body: c.body,
        createdAt: c.createdAt,
        url: c.url,
        outdated: c.outdated,
      })),
    })),
    warnings: exp.warnings,
  };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (!args.target) {
    process.stderr.write(USAGE);
    return 2;
  }

  const target = parseTarget(args.target);
  if (!fs.existsSync(target.file) && !args.rev) {
    throw new UsageError(`No such file: ${target.file}`);
  }

  const cwd = path.dirname(path.resolve(target.file));
  const { root, gitDir } = await repoContext(fs.existsSync(cwd) ? cwd : process.cwd());
  const relative = toRepoRelative(root, target.file);

  const remote = await getRemote(root);
  const warnings: string[] = [];
  let forge: Forge | null = null;
  let repo: RepoRef | null = null;

  if (!remote) {
    warnings.push("no git remote found — showing blame resolution only");
  } else if (!/github/i.test(remote.host)) {
    warnings.push(`${remote.host} is not supported yet (v0.1 is GitHub-only)`);
  } else {
    const credential = await resolveCredential(remote.host);
    if (!credential) {
      warnings.push(
        "no GitHub token found — run `gh auth login` or set $GITHUB_TOKEN to see PR discussion",
      );
    } else {
      if (args.verbose) process.stderr.write(`auth: ${credential.source}\n`);
      repo = remote;
      forge = new GitHubForge({
        token: credential.token,
        ...(args.verbose ? { onRequest: (l: string) => process.stderr.write(`→ ${l}\n`) } : {}),
      });
    }
  }

  const cache = openCache(gitDir, args.cache);
  if (args.verbose) process.stderr.write(`cache: ${cache.backend}\n`);

  const ctx: ExplainContext = { forge, repo, cache };
  const results: LineExplanation[] = [];
  try {
    for (let line = target.start; line <= target.end; line++) {
      const exp = await explainLine(
        root,
        relative,
        line,
        ctx,
        {
          maxDepth: args.depth,
          noWalk: !args.walk,
          proximity: args.proximity,
          ...(args.rev ? { rev: args.rev } : {}),
        },
      );
      exp.warnings.unshift(...warnings);
      results.push(exp);
    }
  } finally {
    cache.close();
  }

  if (args.json) {
    const payload = results.length === 1 ? jsonSafe(results[0]!) : results.map(jsonSafe);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return args.open ? openPull(results) : 0;
  }

  const color = args.color ?? supportsColor();
  const seen = new Set<string>();
  const chunks: string[] = [];
  for (const exp of results) {
    // Collapse a range down to one section per distinct authoring commit.
    const key = `${exp.resolution.commit.sha}:${exp.pull?.number ?? ""}:${exp.threads
      .map((t) => t.comments[0]?.id)
      .join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chunks.push(args.brief ? renderBrief(exp, { color }) : renderExplanation(exp, { color }));
  }
  process.stdout.write(chunks.join("\n"));
  return args.open ? openPull(results) : 0;
}

/** Open the PR. A range can span several; one tab is enough of a surprise. */
async function openPull(results: LineExplanation[]): Promise<number> {
  const urls = [...new Set(results.flatMap((r) => (r.pull ? [r.pull.url] : [])))];
  const first = urls[0];
  if (!first) {
    process.stderr.write("blamewhy: no pull request to open\n");
    return 1;
  }
  if (urls.length > 1) {
    process.stderr.write(`blamewhy: ${urls.length} pull requests found, opening the first\n`);
  }
  try {
    await openUrl(first);
    return 0;
  } catch (err) {
    process.stderr.write(`blamewhy: could not open ${first}: ${(err as Error).message}\n`);
    return 1;
  }
}

export async function run(argv: string[]): Promise<number> {
  return main(argv);
}

/**
 * Is `script` (argv[1]) this module? Compares real paths: `npm link` and npx
 * start us through a symlink, while import.meta.url is already resolved.
 */
export function isEntryPoint(script: string | undefined, moduleUrl: string): boolean {
  if (script === undefined) return false;
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(script) === real(fileURLToPath(moduleUrl));
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    if (err instanceof UsageError) {
      process.stderr.write(`blamewhy: ${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    if (err instanceof GitError) {
      process.stderr.write(`blamewhy: git failed: ${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`blamewhy: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}
