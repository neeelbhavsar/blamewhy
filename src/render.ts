import type { AnchoredThread } from "./anchor.js";
import type { LineExplanation } from "./explain.js";
import type { ReviewComment } from "./forge/types.js";

export interface RenderOptions {
  color?: boolean;
  unicode?: boolean;
  /** Terminal width for wrapping quoted comment bodies. */
  width?: number;
}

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

function formatDate(value: string | number | null): string {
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
function tidyBody(body: string): string {
  return body
    .replace(/\r/g, "")
    .replace(/^>\s?/gm, "")
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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

    for (const issue of pr.linkedIssues) {
      out.push(
        `  ${c.dim("→")} ${c.magenta(`#${issue.number}`)} ${issue.title} ${c.dim(
          `(${issue.state.toLowerCase()})`,
        )}`,
      );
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

  out.push(`  ${c.dim("no review comments on this line — showing the PR description:")}`);
  if (body) {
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
