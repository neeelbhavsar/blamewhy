import { describe, expect, it } from "vitest";
import type { LineExplanation } from "../../src/core/explain.js";
import type { ChainStep } from "../../src/core/resolve.js";
import { escapeMarkdown, hoverMarkdown } from "../../vscode/src/hover.js";

const step = (over: Partial<ChainStep> = {}): ChainStep => ({
  sha: "d4e5f6a".padEnd(40, "0"),
  summary: "fix: retry webhook",
  author: "Priya",
  authorTime: 1692000000,
  file: "pay.ts",
  line: 1,
  status: "authored",
  ...over,
});

function explanation(over: Partial<LineExplanation> = {}, chain = [step()]): LineExplanation {
  return {
    file: "pay.ts",
    line: 1,
    resolution: { chain, commit: chain.at(-1)!, blame: {} as never, content: "x", truncated: false },
    commitBody: "",
    pull: null,
    matchedBy: null,
    threads: [],
    warnings: [],
    ...over,
  };
}

const pull = (over: object = {}) =>
  ({ number: 412, title: "Retry", url: "https://github.com/a/b/pull/412", linkedIssues: [], ...over }) as never;
const options = { detailsLink: "command:details", historyLink: "command:history" };

describe("hoverMarkdown", () => {
  it("shows the commit, PR and details link", () => {
    const text = hoverMarkdown(explanation({ pull: pull(), matchedBy: "sha" }), options)!;
    expect(text).toContain("`d4e5f6a`");
    expect(text).toContain("](https://github.com/a/b/pull/412)");
    expect(text).toContain("[Show details](command:details)");
    expect(text).toContain("[Show history](command:history)");
    expect(text).not.toContain("Sign in");
  });

  it("offers sign-in only when asked, and counts skipped commits", () => {
    const chain = [step({ status: "skipped" }), step()];
    const text = hoverMarkdown(explanation({}, chain), { ...options, signInLink: "command:in" })!;
    expect(text).toContain("](command:in)");
    expect(text).toContain("Skipped 1 formatting commit*");
  });

  it("keeps list items apart, joins wrapped lines and drops trailers", () => {
    const commitBody =
      "Two changes\nat once:\n\n- first one,\n  wrapped\n- second\n\nCo-Authored-By: Bot <bot@example.com>";
    const text = hoverMarkdown(explanation({ commitBody }), options)!;
    expect(text).toContain("> Two changes at once\\:  \n> \\- first one, wrapped  \n> \\- second\n\n");
    expect(text).not.toContain("Bot");
  });

  it("shows no empty quote when the message is only trailers", () => {
    const text = hoverMarkdown(explanation({ commitBody: "Signed-off-by: A <a@b.c>" }), options)!;
    expect(text).not.toContain(">");
  });

  it("has nothing to say about uncommitted lines", () => {
    expect(hoverMarkdown(explanation({}, [step({ status: "uncommitted" })]), options)).toBeNull();
  });

  it("does not let other people's text add links, images or commands", () => {
    const evil = "![x](https://evil.test/p.png) [run](command:blamewhy.signIn) <img src=x> https://evil.test";
    const text = hoverMarkdown(
      explanation(
        { commitBody: evil, pull: pull({ title: evil, url: "command:evil" }), matchedBy: "sha" },
        [step({ summary: evil, author: evil })],
      ),
      options,
    )!;
    const unescaped = text.replace(/\\[^\w\s]/g, "");
    expect(unescaped.match(/\]\(/g)).toHaveLength(2); // only "Show details" and "Show history"
    expect(unescaped).not.toMatch(/!\[|<img|https:|command:(?!details|history)/);
  });
});

describe("escapeMarkdown", () => {
  it("escapes syntax and flattens newlines", () => {
    expect(escapeMarkdown("a\n# *b*")).toBe("a \\# \\*b\\*");
  });
});
