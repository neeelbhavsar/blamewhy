import { formatDate, tidyBody, tidyCommitBody } from "../../src/cli/render.js";
import type { LineExplanation } from "../../src/core/explain.js";

const MAX_QUOTE = 400;

export interface HoverOptions {
  /** `command:` link that opens the full details. */
  detailsLink: string;
  /** `command:` link that opens every change to the line. */
  historyLink: string;
  /** `command:` link to sign in, when there is no GitHub token. */
  signInLink?: string;
}

/**
 * Commit messages, PR titles and comments are written by other people. Escape
 * them fully, so they can't add links, commands or tracking images to a hover.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!~<>|&:@/]/g, "\\$&").replace(/\s+/g, " ");
}

/** A link to a web page, or just its label when the address isn't one. */
function link(label: string, url: string): string {
  const safe = /^https:\/\/[^\s()<>\\]+$/.test(url);
  return safe ? `[${escapeMarkdown(label)}](${url})` : escapeMarkdown(label);
}

/** Undo hard wrapping, but keep list items and paragraphs on their own lines. */
function unwrap(text: string): string[] {
  const out: string[] = [];
  let fresh = true;
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (fresh || /^([-*•]|\d+[.)])\s/.test(line)) {
      if (line) out.push(line);
    } else if (line) {
      out[out.length - 1] += ` ${line}`;
    }
    fresh = line === "";
  }
  return out;
}

/** A block quote of text that has already been tidied. */
function quote(text: string): string {
  const cut = text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE).trimEnd()}...` : text;
  // Two trailing spaces are a markdown line break.
  return unwrap(cut).map((line) => `> ${escapeMarkdown(line)}`).join("  \n");
}

/** The hover text for one line, as markdown. Null for lines with no history. */
export function hoverMarkdown(exp: LineExplanation, options: HoverOptions): string | null {
  const { commit, chain } = exp.resolution;
  if (commit.status === "uncommitted") return null;

  const meta = [commit.author, formatDate(commit.authorTime)].filter(Boolean).map(escapeMarkdown);
  const parts = [
    `**${escapeMarkdown(commit.summary)}**`,
    [`\`${commit.sha.slice(0, 7)}\``, ...meta].join(" · "),
  ];

  const skipped = chain.filter((step) => step.status === "skipped").length;
  if (skipped > 0) {
    parts.push(`*Skipped ${skipped} formatting commit${skipped === 1 ? "" : "s"}*`);
  }

  const { pull } = exp;
  if (pull) {
    const guess = exp.matchedBy === "message" ? " *(matched by title, may be wrong)*" : "";
    parts.push(`${link(`PR #${pull.number}`, pull.url)} ${escapeMarkdown(pull.title)}${guess}`);
    for (const issue of pull.linkedIssues.slice(0, 3)) {
      parts.push(`${link(`Issue #${issue.number}`, issue.url)} ${escapeMarkdown(issue.title)}`);
    }
  }

  // Threads are sorted with direct hits first, then nearest.
  const thread = exp.threads[0];
  const comment = thread?.comments[0];
  if (thread && comment) {
    const where = thread.relevance === "direct" ? "on this line" : `${thread.distance} lines away`;
    parts.push(`**${escapeMarkdown(comment.author)}** ${where}:`, quote(tidyBody(comment.body)));
  } else {
    const message = tidyCommitBody(exp.commitBody);
    if (message) parts.push(quote(message));
  }

  const links = [
    `[Show details](${options.detailsLink})`,
    `[Show history](${options.historyLink})`,
  ];
  if (options.signInLink) links.push(`[Sign in to GitHub to see pull requests](${options.signInLink})`);
  parts.push(links.join(" · "));
  return parts.join("\n\n");
}
