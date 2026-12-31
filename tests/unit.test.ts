import { describe, expect, it } from "vitest";
import { parsePorcelain } from "../src/git/blame.js";
import { mapLineThroughHunks, parseHunks } from "../src/core/resolve.js";
import { normalizeCode } from "../src/core/noise.js";
import { anchorComments, groupThreads } from "../src/core/anchor.js";
import { parseRemote } from "../src/git/git.js";
import type { ReviewComment } from "../src/forge/types.js";

describe("parsePorcelain", () => {
  it("parses metadata and reuses it for repeated commits", () => {
    const output = [
      "d4e5f6a00000000000000000000000000000000a 10 142 1",
      "author Priya Shah",
      "author-mail <priya@example.com>",
      "author-time 1691971200",
      "summary fix: retry Stripe webhook on 5xx",
      "previous a1b2c3d00000000000000000000000000000000b src/payments.ts",
      "filename src/payments.ts",
      "\t  await retry(() => stripe.webhooks.handle(event))",
      "d4e5f6a00000000000000000000000000000000a 11 143 1",
      "filename src/payments.ts",
      "\t}",
      "",
    ].join("\n");

    const lines = parsePorcelain(output);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      line: 142,
      originalLine: 10,
      author: "Priya Shah",
      authorMail: "priya@example.com",
      summary: "fix: retry Stripe webhook on 5xx",
      previousFilename: "src/payments.ts",
      uncommitted: false,
    });
    // Second line inherits the commit metadata git only printed once.
    expect(lines[1]?.author).toBe("Priya Shah");
  });

  it("flags uncommitted lines", () => {
    const output = ["0".repeat(40) + " 1 1 1", "filename x.ts", "\tconst a = 1", ""].join("\n");
    expect(parsePorcelain(output)[0]?.uncommitted).toBe(true);
  });
});

describe("normalizeCode", () => {
  it("erases whitespace, quote style and trailing separators", () => {
    expect(normalizeCode("  import { a } from 'x';  ")).toBe(normalizeCode('import {a} from "x"'));
  });

  it("keeps real changes distinct", () => {
    expect(normalizeCode("retry(3)")).not.toBe(normalizeCode("retry(5)"));
  });
});

describe("mapLineThroughHunks", () => {
  const hunks = parseHunks(
    ["@@ -10,2 +10,4 @@", "-old", "+new", "@@ -50,1 +52,1 @@", "-a", "+b"].join("\n"),
  );

  it("passes through lines before any hunk", () => {
    expect(mapLineThroughHunks(hunks, 5)).toBe(5);
  });

  it("maps a line inside a hunk into the old range", () => {
    expect(mapLineThroughHunks(hunks, 11)).toBe(11);
    expect(mapLineThroughHunks(hunks, 13)).toBe(11); // clamped to the 2-line old side
  });

  it("shifts lines after a hunk by the accumulated delta", () => {
    expect(mapLineThroughHunks(hunks, 20)).toBe(18);
  });

  it("maps purely added lines to the insertion point", () => {
    const added = parseHunks("@@ -7,0 +8,3 @@");
    expect(mapLineThroughHunks(added, 9)).toBe(7);
  });
});

function comment(over: Partial<ReviewComment> & { id: string }): ReviewComment {
  return {
    author: "priya",
    body: "body",
    createdAt: "2023-08-14T00:00:00Z",
    url: "https://example.com",
    path: "src/payments.ts",
    line: null,
    startLine: null,
    originalLine: null,
    originalStartLine: null,
    side: "RIGHT",
    diffHunk: "",
    inReplyToId: null,
    outdated: false,
    ...over,
  };
}

describe("anchorComments", () => {
  it("marks a comment covering the line as direct", () => {
    const threads = anchorComments(
      [comment({ id: "1", originalLine: 142 })],
      ["src/payments.ts"],
      142,
    );
    expect(threads).toHaveLength(1);
    expect(threads[0]?.relevance).toBe("direct");
    expect(threads[0]?.distance).toBe(0);
  });

  it("treats a multi-line range as covering every line in it", () => {
    const threads = anchorComments(
      [comment({ id: "1", originalStartLine: 140, originalLine: 145 })],
      ["src/payments.ts"],
      142,
    );
    expect(threads[0]?.relevance).toBe("direct");
  });

  it("keeps near misses as nearby and drops far ones", () => {
    const threads = anchorComments(
      [comment({ id: "1", originalLine: 145 }), comment({ id: "2", originalLine: 200 })],
      ["src/payments.ts"],
      142,
    );
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ relevance: "nearby", distance: 3 });
  });

  it("ignores comments on other files", () => {
    const threads = anchorComments(
      [comment({ id: "1", originalLine: 142, path: "src/other.ts" })],
      ["src/payments.ts"],
      142,
    );
    expect(threads).toHaveLength(0);
  });

  it("sorts direct hits ahead of nearby ones", () => {
    const threads = anchorComments(
      [comment({ id: "far", originalLine: 145 }), comment({ id: "hit", originalLine: 142 })],
      ["src/payments.ts"],
      142,
    );
    expect(threads.map((t) => t.comments[0]?.id)).toEqual(["hit", "far"]);
  });
});

describe("groupThreads", () => {
  it("threads replies under their root, oldest first", () => {
    const groups = groupThreads([
      comment({ id: "root", createdAt: "2023-01-01T00:00:00Z" }),
      comment({ id: "reply2", inReplyToId: "reply1", createdAt: "2023-01-03T00:00:00Z" }),
      comment({ id: "reply1", inReplyToId: "root", createdAt: "2023-01-02T00:00:00Z" }),
      comment({ id: "other", createdAt: "2023-01-04T00:00:00Z" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.map((c) => c.id)).toEqual(["root", "reply1", "reply2"]);
  });
});

describe("parseRemote", () => {
  it.each([
    ["git@github.com:owner/repo.git", "github.com", "owner", "repo"],
    ["https://github.com/owner/repo.git", "github.com", "owner", "repo"],
    ["https://github.example.com/team/sub/repo", "github.example.com", "team/sub", "repo"],
    ["ssh://git@github.com/owner/repo.git", "github.com", "owner", "repo"],
  ])("parses %s", (url, host, owner, repo) => {
    expect(parseRemote(url)).toEqual({ host, owner, repo });
  });

  it("returns null for junk", () => {
    expect(parseRemote("not-a-remote")).toBeNull();
  });
});
