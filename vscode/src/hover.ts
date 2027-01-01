import { formatDate, tidyBody } from "../../src/cli/render.js";
import type { LineExplanation } from "../../src/core/explain.js";

const MAX_QUOTE = 400;

export interface HoverOptions {
  /** `command:` link that opens the full details. */
  detailsLink: string;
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

function quote(body: string): string {
  const text = tidyBody(body).replace(/\s+/g, " ");
  const cut = text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE).trimEnd()}...` : text;
  return `> ${escapeMarkdown(cut)}`;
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
    parts.push(`**${escapeMarkdown(comment.author)}** ${where}:`, quote(comment.body));
  } else if (exp.commitBody) {
    parts.push(quote(exp.commitBody));
  }

  const links = [`[Show details](${options.detailsLink})`];
  if (options.signInLink) links.push(`[Sign in to GitHub to see pull requests](${options.signInLink})`);
  parts.push(links.join(" · "));
  return parts.join("\n\n");
}
