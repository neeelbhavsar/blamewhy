import { createRequire } from "node:module";
import { normalizeBlock } from "../core/noise.js";

const require = createRequire(import.meta.url);

/** package.json sits two levels up from both src/cli/ and dist/cli/. */
export const VERSION = (require("../../package.json") as { version: string }).version;
const MAX_RANGE = 200;

export interface Args {
  target: string | null;
  /** Set by `blamewhy diff`; `base` is the branch or commit to compare with. */
  diff: boolean;
  base: string | undefined;
  json: boolean;
  brief: boolean;
  history: boolean;
  /** Code to look for with --deleted. */
  deleted: string | undefined;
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

export const USAGE = `blamewhy ${VERSION} — git blame tells you who. blamewhy tells you why.

Usage
  blamewhy <file>:<line>
  blamewhy <file>:<start>-<end>
  blamewhy --deleted <code> [<file or folder>]
  blamewhy diff             why the lines you are changing were there
  blamewhy diff <branch>    the same, for everything since you left <branch>

Options
  --brief             short view: commit, PR, issues and the first comment
  --history           every meaningful change to one line, newest first
  --deleted <code>    which commits removed this code, and why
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
    diff: false,
    base: undefined,
    json: false,
    brief: false,
    history: false,
    deleted: undefined,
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
      case "--history":
        args.history = true;
        break;
      case "--deleted":
        // Code may start with a dash, so the next argument is taken as it is.
        args.deleted = argv[++i]?.trim();
        if (!args.deleted || !normalizeBlock([args.deleted]) || /[\r\n]/.test(args.deleted)) {
          throw new UsageError('--deleted needs one line of code, such as --deleted "retry("');
        }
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
        if (args.diff) {
          if (args.base) throw new UsageError("diff takes one branch or commit at most");
          args.base = arg;
        } else if (args.target) {
          throw new UsageError("Expected a single <file>:<line> target");
        } else if (arg === "diff") {
          args.diff = true;
        } else {
          args.target = arg;
        }
    }
  }
  if (args.json && args.brief) throw new UsageError("--json and --brief cannot be combined");
  if (args.history) {
    if (args.diff) throw new UsageError("--history works on a line, not with diff");
    if (args.open) throw new UsageError("--history and --open cannot be combined");
    if (args.brief) throw new UsageError("--history is already brief; leave out --brief");
  }
  if (args.deleted !== undefined) {
    if (args.diff) throw new UsageError("--deleted searches history, and can't be used with diff");
    if (args.history) throw new UsageError("--deleted and --history cannot be combined");
    if (args.open) throw new UsageError("--deleted and --open cannot be combined");
    if (args.brief) throw new UsageError("--deleted is already brief; leave out --brief");
    if (args.target && /:\d+(-\d+)?$/.test(args.target)) {
      throw new UsageError("--deleted takes a file or folder, without a line number");
    }
  }
  if (args.diff && args.rev) throw new UsageError("diff does not take --rev; use: diff <commit>");
  if (args.diff && args.open) throw new UsageError("--open works on a line, not with diff");
  return args;
}

export class UsageError extends Error {}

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
