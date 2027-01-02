import type { AnchoredThread } from "../core/anchor.js";
import type { Deletions } from "../core/deleted.js";
import type { DiffExplanation } from "../core/diff.js";
import type { LineHistory } from "../core/history.js";
import type { LineExplanation } from "../core/explain.js";
import type { ReviewComment } from "../forge/types.js";

export interface RenderOptions {
  color?: boolean;
  unicode?: boolean;
  /** Replaces the `file:line` heading of the brief view. */
  heading?: string;
  /** In the brief view, show the commit or PR message when there is no comment. */
  message?: boolean;
  /** Terminal width for wrapping quoted comment bodies. */
  width?: number;
}

/** Keep a PR that closes many issues from burying the review comments. */
const MAX_ISSUE_BODIES = 3;
const ISSUE_LINES = 8;

const ANSI = {
  reset: "[0m",
  bold: "[1m",
  dim: "[2m",
  red: "[31m",
  green: "[32m",
  yellow: "[33m",
  blue: "[34m",
  magenta: "[35m",
  cyan: "[36m",
};

export function supportsColor(): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return Boolean(process.stdout.isTTY);
}

export function supportsUnicode(): boolean {
  if (process.platform !== "win32") return true;
  return Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM);
}

class Painter {
  constructor(private readonly enabled: boolean) {}
  private wrap(code: string, text: string): string {
    return this.enabled ? `${code}${text}${ANSI.reset}` : text;
  }
  bold = (t: string) => this.wrap(ANSI.bold, t);
  dim = (t: string) => this.wrap(ANSI.dim, t);
  red = (t: string) => this.wrap(ANSI.red, t);
  green = (t: string) => this.wrap(ANSI.green, t);
  yellow = (t: string) => this.wrap(ANSI.yellow, t);
  blue = (t: string) => this.wrap(ANSI.blue, t);
  magenta = (t: string) => this.wrap(ANSI.magenta, t);
  cyan = (t: string) => this.wrap(ANSI.cyan, t);
}

export function formatDate(value: string | number | null): string {
  if (value == null) return "";
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function wrapText(text: string, width: number, indent: string): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\n/)) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      if (line && line.length + 1 + word.length > width) {
        out.push(indent + line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) out.push(indent + line);
  }
  return out;
}

/** Trim the noise markdown adds to a short terminal quote. */
export function tidyBody(body: string): string {
  return body
    .replace(/\r/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^>\s?/gm, "")
    .replace(/```suggestion[\s\S]*?```/g, "[suggested a code change]")
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Wrap `body`, cut to `max` lines, saying so when something was left out. */
function excerpt(body: string, width: number, indent: string, max: number): string[] {
  const lines = wrapText(tidyBody(body), width - indent.length - 1, indent);
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, max);
  while (kept.at(-1) === "") kept.pop();
  return [...kept, `${indent}[...]`];
}

/** Drop bookkeeping trailers (`Signed-off-by:` …) that say nothing about why. */
export function tidyCommitBody(body: string): string {
  return tidyBody(
    body.replace(/^(?:signed-off-by|co-authored-by|reviewed-by|acked-by|tested-by|change-id):.*$/gim, ""),
  );
}

export function renderExplanation(exp: LineExplanation, options: RenderOptions = {}): string {
  const c = new Painter(options.color ?? supportsColor());
  const uni = options.unicode ?? supportsUnicode();
  const width = Math.min(Math.max(options.width ?? process.stdout.columns ?? 80, 60), 100);
  const arrow = uni ? "↓" : "|";
  const speech = uni ? "\u{1F4AC}" : "*";
  const out: string[] = [];

  out.push(c.bold(`${exp.file}:${exp.line}`));
  out.push("");

  // 1. The chain — always show our work.
  const chain = exp.resolution.chain;
  chain.forEach((step, i) => {
    const short = step.sha.slice(0, 7);
    if (step.status === "skipped") {
      out.push(
        `  ${c.dim("last touched")}   ${c.yellow(short)}  ${step.summary}  ${c.dim(
          `(skipped: ${step.reason ?? "noise"})`,
        )}`,
      );
      out.push(`  ${c.dim(`${" ".repeat(13)}${arrow}`)}`);
    } else if (step.status === "uncommitted") {
      out.push(`  ${c.dim("uncommitted")}    ${c.red("working tree")}  (not committed yet)`);
    } else {
      const label = i === 0 ? "written in " : "authored by";
      out.push(`  ${c.dim(label)}   ${c.green(short)}  ${c.bold(step.summary)}`);
      const meta = [step.author, formatDate(step.authorTime)].filter(Boolean).join(" · ");
      if (meta) out.push(`  ${" ".repeat(13)}${c.dim(meta)}`);
      const message = tidyCommitBody(exp.commitBody);
      if (message) out.push("", ...wrapText(message, width - 6, "     "));
    }
  });

  // 2. The PR.
  const pr = exp.pull;
  if (pr) {
    out.push("");
    const state = pr.merged ? `merged ${formatDate(pr.mergedAt)}` : pr.state.toLowerCase();
    const bits = [c.cyan(`PR #${pr.number}`), pr.author, state];
    if (pr.linkedIssues.length > 0) {
      bits.push(`closes ${pr.linkedIssues.map((i) => `#${i.number}`).join(", ")}`);
    }
    out.push(`  ${bits.join(c.dim(" · "))}`);
    out.push(`  ${c.bold(pr.title)}`);
    if (exp.matchedBy === "message") {
      out.push(`  ${c.yellow("matched by commit message, not SHA")}`);
    }
    out.push(`  ${c.dim(pr.url)}`);

    for (const [i, issue] of pr.linkedIssues.entries()) {
      out.push(
        `  ${c.dim("→")} ${c.magenta(`#${issue.number}`)} ${issue.title} ${c.dim(
          `(${issue.state.toLowerCase()})`,
        )}`,
      );
      if (i < MAX_ISSUE_BODIES) {
        out.push(...excerpt(issue.body, width, "     ", ISSUE_LINES).map((l) => c.dim(l)));
      }
    }
  }

  // 3. The conversation about this line.
  if (exp.threads.length > 0) {
    out.push("");
    for (const thread of exp.threads) {
      out.push(...renderThread(thread, c, { speech, width }));
    }
  } else if (pr) {
    out.push("");
    out.push(...renderFallback(exp, c, width));
  }

  for (const warning of exp.warnings) {
    out.push("");
    out.push(`  ${c.yellow("!")} ${c.dim(warning)}`);
  }

  out.push("");
  return out.join("\n");
}

/** Collapse a range to one entry per distinct commit, PR and conversation. */
export function distinct(results: LineExplanation[]): LineExplanation[] {
  const seen = new Set<string>();
  return results.filter((exp) => {
    const threads = exp.threads.map((t) => t.comments[0]?.id).join(",");
    const key = `${exp.resolution.commit.sha}:${exp.pull?.number ?? ""}:${threads}`;
    return !seen.has(key) && seen.add(key);
  });
}

/** The short view: one line each for commit, PR and issues, then one comment. */
export function renderBrief(exp: LineExplanation, options: RenderOptions = {}): string {
  const c = new Painter(options.color ?? supportsColor());
  const width = Math.min(Math.max(options.width ?? process.stdout.columns ?? 80, 60), 100);
  const { commit } = exp.resolution;
  const out = [options.heading ?? c.bold(`${exp.file}:${exp.line}`)];

  if (commit.status === "uncommitted") {
    out.push(`  ${c.red("not committed yet")}`);
  } else {
    const meta = [commit.author, formatDate(commit.authorTime)].filter(Boolean).join(" · ");
    out.push(`  ${c.green(commit.sha.slice(0, 7))}  ${commit.summary}  ${c.dim(meta)}`);
    if (exp.pull) {
      out.push(`  ${c.cyan(`PR #${exp.pull.number}`)}  ${exp.pull.title}  ${c.dim(exp.pull.url)}`);
      for (const issue of exp.pull.linkedIssues) {
        out.push(`  ${c.magenta(`#${issue.number}`)}  ${issue.title}`);
      }
    }
    // Threads are sorted with direct hits first, then nearest.
    const thread = exp.threads[0];
    const comment = thread?.comments[0];
    if (thread && comment) {
      const where = thread.relevance === "direct" ? "" : ` ${c.dim(`(${thread.distance} away)`)}`;
      out.push(`  ${c.bold(comment.author)}${where}:`, ...excerpt(comment.body, width, "     ", 3));
    } else if (options.message) {
      const message = tidyCommitBody(exp.commitBody) || tidyBody(exp.pull?.body ?? "");
      if (message) out.push(...excerpt(message, width, "     ", ISSUE_LINES));
    }
    for (const warning of exp.warnings) out.push(`  ${c.yellow("!")} ${c.dim(warning)}`);
  }
  return `${out.join("\n")}\n`;
}

/** One brief section per file and commit, for `blamewhy diff`. */
export function renderDiff(diff: DiffExplanation, options: RenderOptions = {}): string {
  const color = options.color ?? supportsColor();
  const c = new Painter(color);
  const width = Math.min(Math.max(options.width ?? process.stdout.columns ?? 80, 60), 100);
  const base = diff.base.slice(0, 7);
  if (diff.groups.length === 0) return `No existing lines edited or deleted since ${base}.\n`;

  const intro = `Why the lines you're changing were there (line numbers as of ${base})`;
  const sections = diff.groups.map((group) => {
    const ranges = group.ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`));
    const shown = ranges.length > 6 ? [...ranges.slice(0, 6), "..."] : ranges;
    const sample =
      group.sample.length > width - 6 ? `${group.sample.slice(0, width - 9)}...` : group.sample;
    const heading = `${c.bold(`${group.file}:${shown.join(",")}`)}\n  ${c.red(`- ${sample}`)}`;
    return renderBrief(group.explanation, { ...options, color, width, heading });
  });
  return [`${c.dim(intro)}\n`, ...sections].join("\n");
}

/** The commits that removed some code, for `--deleted`. */
export function renderDeleted(
  text: string,
  found: Deletions,
  options: RenderOptions & { scope?: string } = {},
): string {
  const color = options.color ?? supportsColor();
  const c = new Painter(color);
  const width = Math.min(Math.max(options.width ?? process.stdout.columns ?? 80, 60), 100);
  const clip = (code: string): string => {
    const line = code.trim();
    return line.length > width - 6 ? `${line.slice(0, width - 9)}...` : line;
  };
  const still = found.present
    ? `This code is still in ${found.present.file}:${found.present.line}.\n`
    : found.uncommitted
      ? `Your uncommitted changes remove it from ${found.uncommitted.file}:${found.uncommitted.line}.\n`
      : "";
  if (found.removals.length === 0) {
    const where = options.scope ? ` from ${options.scope}` : "";
    return `No commit removed "${clip(text)}"${where}.\n${still}`;
  }

  const sections = found.removals.map(({ file, line, before, after, others, explanation }) => {
    const more = others > 0 ? ` and ${others} more place${others === 1 ? "" : "s"}` : "";
    const heading = [
      c.bold(`${after === null ? "Deleted from" : "Changed in"} ${file}:${line}${more}`),
      `  ${c.red(`- ${clip(before)}`)}`,
      ...(after === null ? [] : [`  ${c.green(`+ ${clip(after)}`)}`]),
    ].join("\n");
    return renderBrief(explanation, { ...options, color, width, heading, message: true });
  });
  return [...(still ? [still] : []), ...sections].join("\n");
}

/** Each meaningful change to one line, for `--history`. */
export function renderHistory(
  target: string,
  history: LineHistory,
  options: RenderOptions = {},
): string {
  const color = options.color ?? supportsColor();
  const c = new Painter(color);
  const width = Math.min(Math.max(options.width ?? process.stdout.columns ?? 80, 60), 100);
  const clip = (text: string): string => {
    const line = text.trim();
    return line.length > width - 6 ? `${line.slice(0, width - 9)}...` : line;
  };

  const count = history.changes.length;
  const intro = `${c.bold(target)}  ${c.dim(
    `${history.more ? "latest " : ""}${count} change${count === 1 ? "" : "s"}, newest first`,
  )}\n`;
  const sections = history.changes.map(({ before, after, explanation }) => {
    const heading = [
      c.bold(before === null ? "Added" : "Changed"),
      ...(before === null ? [] : [`  ${c.red(`- ${clip(before)}`)}`]),
      `  ${c.green(`+ ${clip(after)}`)}`,
    ].join("\n");
    return renderBrief(explanation, { ...options, color, width, heading });
  });
  return [intro, ...sections].join("\n");
}

function renderThread(
  thread: AnchoredThread,
  c: Painter,
  opts: { speech: string; width: number },
): string[] {
  const out: string[] = [];
  const [root, ...replies] = thread.comments;
  if (!root) return out;

  const where =
    thread.relevance === "direct"
      ? "on this line"
      : `${thread.distance} line${thread.distance === 1 ? "" : "s"} away (line ${thread.start}${
          thread.end !== thread.start ? `-${thread.end}` : ""
        })`;
  const paint = thread.relevance === "direct" ? c.blue : c.dim;

  out.push(`  ${opts.speech} ${paint(c.bold(root.author))} ${c.dim(where)}:`);
  out.push(...quote(root, c, opts.width, thread.relevance));
  for (const reply of replies) {
    out.push(`  ${opts.speech} ${paint(c.bold(reply.author))} ${c.dim("replied")}:`);
    out.push(...quote(reply, c, opts.width, thread.relevance));
  }
  out.push("");
  return out;
}

function quote(
  comment: ReviewComment,
  c: Painter,
  width: number,
  relevance: AnchoredThread["relevance"],
): string[] {
  const indent = "     ";
  const lines = wrapText(tidyBody(comment.body), width - indent.length - 2, indent);
  return lines.map((l) => (relevance === "direct" ? l : c.dim(l)));
}

/**
 * No line-anchored discussion. Say so plainly and offer the primary sources we
 * do have — never speculate about intent.
 */
function renderFallback(exp: LineExplanation, c: Painter, width: number): string[] {
  const pr = exp.pull!;
  const out: string[] = [];
  const body = tidyBody(pr.body);

  if (!body && pr.reviews.length === 0 && pr.issueComments.length === 0) {
    out.push(
      `  ${c.dim(`PR #${pr.number} — merged with no description and no review discussion.`)}`,
    );
    return out;
  }

  // Squash merges often copy the PR description into the commit message.
  const repeated = body !== "" && body === tidyCommitBody(exp.commitBody);
  out.push(
    `  ${c.dim(
      repeated
        ? "no review comments on this line — the PR description matches the commit message above"
        : "no review comments on this line — showing the PR description:",
    )}`,
  );
  if (body && !repeated) {
    out.push("");
    out.push(...wrapText(body.split("\n\n").slice(0, 3).join("\n\n"), width - 6, "     "));
  }
  for (const review of pr.reviews.slice(0, 3)) {
    out.push("");
    out.push(`  ${c.dim(`${review.author} (${review.state.toLowerCase()}):`)}`);
    out.push(...wrapText(tidyBody(review.body), width - 6, "     ").map((l) => c.dim(l)));
  }
  return out;
}
