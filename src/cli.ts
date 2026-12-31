#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCredential } from "./auth.js";
import { openCache } from "./cache.js";
import { explainLine, type ExplainContext, type LineExplanation } from "./explain.js";
import { GitHubForge } from "./forge/github.js";
import type { Forge, RepoRef } from "./forge/types.js";
import { getRemote, GitError, repoContext, toRepoRelative } from "./git.js";
import { openUrl } from "./open.js";
import { renderBrief, renderExplanation, supportsColor } from "./render.js";

const VERSION = "0.1.0";
const MAX_RANGE = 200;

interface Args {
  target: string | null;
  json: boolean;
  brief: boolean;
  open: boolean;
  cache: boolean;
  verbose: boolean;
  walk: boolean;
  color: boolean | undefined;
  depth: number;
  proximity: number;
  rev: string | undefined;
  help: boolean;
  version: boolean;
}

const USAGE = `blamewhy ${VERSION} — git blame tells you who. blamewhy tells you why.

Usage
  blamewhy <file>:<line>
  blamewhy <file>:<start>-<end>

Options
  --brief             short view: commit, PR, issues and the first comment
  --open              also open the pull request in your browser
  --json              machine-readable output
  --no-cache          bypass the on-disk cache in .git/blamewhy/
  --no-walk           report the raw blame commit, without skipping noise commits
  --depth <n>         how many formatting commits to walk past (default 5)
  --proximity <n>     how far a review comment may land and still show (default 5)
  --rev <rev>         blame at this revision instead of the working tree
  --no-color          disable ANSI colour
  --verbose           log every forge request
  -h, --help          show this help
  -v, --version       print the version

Auth
  Uses \`gh auth token\` if the GitHub CLI is logged in, else $GITHUB_TOKEN,
  then $GH_TOKEN, then ~/.config/blamewhy/config.json.
`;

/** Read the value of a numeric option, rejecting anything but 0, 1, 2 ... */
function parseCount(option: string, value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new UsageError(
      `${option} needs a whole number, got ${value === undefined ? "nothing" : `"${value}"`}`,
    );
  }
  return Number(value);
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    target: null,
    json: false,
    brief: false,
    open: false,
    cache: true,
    verbose: false,
    walk: true,
    color: undefined,
    depth: 5,
    proximity: 5,
    rev: undefined,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--json":
        args.json = true;
        break;
      case "--brief":
        args.brief = true;
        break;
      case "--open":
        args.open = true;
        break;
      case "--no-cache":
        args.cache = false;
        break;
      case "--no-walk":
        args.walk = false;
        break;
      case "--no-color":
        args.color = false;
        break;
      case "--verbose":
        args.verbose = true;
        break;
      case "--depth":
        args.depth = parseCount(arg, argv[++i]);
        break;
      case "--proximity":
        args.proximity = parseCount(arg, argv[++i]);
        break;
      case "--rev":
        args.rev = argv[++i];
        if (!args.rev || args.rev.startsWith("-")) {
          throw new UsageError("--rev needs a revision, such as HEAD~1 or v1.0");
        }
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "-v":
      case "--version":
        args.version = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`Unknown option: ${arg}`);
        if (args.target) throw new UsageError("Expected a single <file>:<line> target");
        args.target = arg;
    }
  }
  if (args.json && args.brief) throw new UsageError("--json and --brief cannot be combined");
  return args;
}

class UsageError extends Error {}

export interface Target {
  file: string;
  start: number;
  end: number;
}

/** Parse `path/to/file.ts:142` or `path/to/file.ts:142-160`. Windows-safe. */
export function parseTarget(input: string): Target {
  const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(input);
  if (!match) {
    throw new UsageError(`Expected <file>:<line>, got "${input}"`);
  }
  const file = match[1]!;
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (!file) throw new UsageError(`Missing file in "${input}"`);
  if (start < 1 || end < start) throw new UsageError(`Invalid line range in "${input}"`);
  if (end - start + 1 > MAX_RANGE) {
    throw new UsageError(`Range too large (max ${MAX_RANGE} lines)`);
  }
  return { file, start, end };
}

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
