#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCredential } from "../forge/auth.js";
import { openCache } from "../core/cache.js";
import { explainDeleted, type Deletions } from "../core/deleted.js";
import { diffBase, explainDiff, type DiffExplanation } from "../core/diff.js";
import { explainHistory, type LineHistory } from "../core/history.js";
import { explainLines, type ExplainContext, type LineExplanation } from "../core/explain.js";
import { GitHubForge } from "../forge/github.js";
import type { Forge, RepoRef } from "../forge/types.js";
import { getRemote, GitError, repoContext, toRepoRelative } from "../git/git.js";
import { parseArgs, parseTarget, USAGE, UsageError, VERSION, type Args, type Target } from "./args.js";
import { openUrl } from "./open.js";
import { distinct, renderBrief, renderDeleted, renderDiff, renderHistory, renderExplanation, supportsColor } from "./render.js";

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
  if (args.diff) return runDiff(args);
  if (args.deleted !== undefined) return runDeleted(args, args.deleted);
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

  if (args.history) return runHistory(args, root, gitDir, relative, target);

  const { ctx, warnings } = await connect(root, gitDir, args);
  let results: LineExplanation[];
  try {
    const lines = Array.from(
      { length: target.end - target.start + 1 },
      (_, i) => target.start + i,
    );
    results = await explainLines(root, relative, lines, ctx, {
      maxDepth: args.depth,
      noWalk: !args.walk,
      proximity: args.proximity,
      ...(args.rev ? { rev: args.rev } : {}),
    });
    for (const exp of results) exp.warnings.unshift(...warnings);
  } finally {
    ctx.cache.close();
  }

  if (args.json) {
    const payload = results.length === 1 ? jsonSafe(results[0]!) : results.map(jsonSafe);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return args.open ? openPull(results) : 0;
  }

  const color = args.color ?? supportsColor();
  const chunks = distinct(results).map((exp) =>
    args.brief ? renderBrief(exp, { color }) : renderExplanation(exp, { color }),
  );
  process.stdout.write(chunks.join("\n"));
  return args.open ? openPull(results) : 0;
}

/** Set up GitHub access and the cache, noting what the user will miss without them. */
async function connect(
  root: string,
  gitDir: string,
  args: Args,
): Promise<{ ctx: ExplainContext; warnings: string[] }> {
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
        /^(www\.)?github\.com$/i.test(remote.host)
          ? "no GitHub token found — run `gh auth login` or set $GITHUB_TOKEN to see PR discussion"
          : `no login for ${remote.host} — if you trust it, run \`gh auth login --hostname ${remote.host}\``,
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

  return { ctx: { forge, repo, cache }, warnings };
}

/** When GitHub is unreachable, say so once rather than under every section. */
function liftForgeWarning(
  ctx: ExplainContext,
  warnings: string[],
  explanations: LineExplanation[],
): void {
  if (!ctx.forgeDown) return;
  const { message } = ctx.forgeDown;
  warnings.push(`PR lookup failed, showing commits only: ${message}`);
  for (const exp of explanations) {
    exp.warnings = exp.warnings.filter((w) => !w.endsWith(message));
  }
}

/** `--history`: every meaningful change to one line. */
async function runHistory(
  args: Args,
  root: string,
  gitDir: string,
  file: string,
  target: Target,
): Promise<number> {
  if (target.start !== target.end) throw new UsageError("--history works on one line at a time");

  const { ctx, warnings } = await connect(root, gitDir, args);
  let history: LineHistory;
  try {
    history = await explainHistory(root, file, target.start, ctx, {
      maxDepth: args.depth,
      noWalk: !args.walk,
      proximity: args.proximity,
      ...(args.rev ? { rev: args.rev } : {}),
    });
  } finally {
    ctx.cache.close();
  }
  if (history.more) warnings.push("older changes are not shown");

  if (args.json) {
    const changes = history.changes.map(({ before, after, explanation }) => ({
      before,
      after,
      ...(jsonSafe(explanation) as object),
    }));
    const payload = { file, line: target.start, changes, more: history.more, warnings };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  liftForgeWarning(ctx, warnings, history.changes.map((change) => change.explanation));
  const color = args.color ?? supportsColor();
  process.stdout.write(renderHistory(`${file}:${target.start}`, history, { color }));
  for (const w of warnings) process.stdout.write(`\n  ! ${w}\n`);
  return 0;
}

/** `--deleted`: the commits that removed some code. */
async function runDeleted(args: Args, text: string): Promise<number> {
  const target = path.resolve(args.target ?? ".");
  // The file, and even its folder, may be long gone.
  let existing = target;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const folder = fs.statSync(existing).isDirectory() ? existing : path.dirname(existing);
  const { root, gitDir } = await repoContext(folder);
  const inside = toRepoRelative(root, existing);
  const gone = path.relative(existing, target).split(path.sep).join("/");
  const scope = args.target ? [inside, gone].filter(Boolean).join("/") : "";

  const { ctx, warnings } = await connect(root, gitDir, args);
  let found: Deletions;
  try {
    found = await explainDeleted(root, text, ctx, {
      path: scope,
      proximity: args.proximity,
      ...(args.rev ? { rev: args.rev } : {}),
    });
  } finally {
    ctx.cache.close();
  }
  if (found.more) warnings.push("older removals may not be shown");

  if (args.json) {
    const removals = found.removals.map(({ before, after, others, explanation }) => ({
      before,
      after,
      others,
      ...(jsonSafe(explanation) as object),
    }));
    const payload = { text, removals, present: found.present, uncommitted: found.uncommitted, more: found.more, warnings };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    liftForgeWarning(ctx, warnings, found.removals.map((removal) => removal.explanation));
    process.stdout.write(
      renderDeleted(text, found, { color: args.color ?? supportsColor(), scope }),
    );
    if (found.removals.length > 0) for (const w of warnings) process.stdout.write(`\n  ! ${w}\n`);
  }
  return found.removals.length > 0 ? 0 : 1;
}

/** `blamewhy diff`: why the lines being edited or deleted were there. */
async function runDiff(args: Args): Promise<number> {
  const { root, gitDir } = await repoContext(process.cwd());
  const base = await diffBase(root, args.base);
  if (!base) {
    throw new UsageError(
      args.base
        ? `"${args.base}" is not a branch or commit that shares history with HEAD`
        : "nothing to compare with: this repository has no commits yet",
    );
  }

  const { ctx, warnings } = await connect(root, gitDir, args);
  let diff: DiffExplanation;
  try {
    diff = await explainDiff(root, base, ctx, {
      maxDepth: args.depth,
      noWalk: !args.walk,
      proximity: args.proximity,
    });
  } finally {
    ctx.cache.close();
  }
  if (diff.omittedLines > 0) {
    warnings.push(`large change: ${diff.omittedLines} more lines were not looked up`);
  }

  if (args.json) {
    const changes = diff.groups.map((group) => ({
      ranges: group.ranges,
      sample: group.sample,
      ...(jsonSafe(group.explanation) as object),
    }));
    process.stdout.write(`${JSON.stringify({ base, changes, warnings }, null, 2)}\n`);
    return 0;
  }

  liftForgeWarning(ctx, warnings, diff.groups.map((group) => group.explanation));
  process.stdout.write(renderDiff(diff, { color: args.color ?? supportsColor() }));
  if (diff.groups.length > 0) for (const w of warnings) process.stdout.write(`\n  ! ${w}\n`);
  return 0;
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
