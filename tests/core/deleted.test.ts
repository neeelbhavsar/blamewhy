import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderDeleted } from "../../src/cli/render.js";
import { openCache } from "../../src/core/cache.js";
import { explainDeleted, findRemovals, parsePatch } from "../../src/core/deleted.js";
import type { ExplainContext } from "../../src/core/explain.js";
import type { PullDetail } from "../../src/forge/types.js";
import { git } from "../../src/git/git.js";

let root: string;
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
async function commit(message: string, ...body: string[]): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message, ...body.flatMap((text) => ["-m", text])]);
}
const offline = (): ExplainContext => ({ forge: null, repo: null, cache: openCache(root, false) });

const found = async (text: string, where = "") =>
  (await findRemovals(root, text, { path: where })).removals.map(
    (r) => `${r.commit.summary} | ${r.file}:${r.line} | ${r.after ?? "deleted"}`,
  );

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-deleted-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "core.autocrlf", "false"]);

  write("src/a.js", "start();\ncheck('sig', body);\nconst limit = 9;\nfirst();\nhelper(one, two);\n");
  write("src/my ünit.js", "-- a/fake header\nlegacy();\nkeep();\n");
  await commit("feat: seed");
  write("src/a.js", 'start();\ncheck("sig", body);\nconst limit = 9;\nfirst();\nhelper(\n  one,\n  two,\n);\n');
  await commit("chore: prettier");
  write("src/a.js", 'start();\ncheck("sig", body);\nconst limit = 3;\nfirst();\n');
  write("src/b.js", "helper(\n  one,\n  two,\n);\n");
  await commit("refactor: move helper, lower limit");
  write("src/a.js", "start();\nconst limit = 3;\nfirst();\n");
  await commit("refactor: check at the gateway", "The gateway now checks every request.");
  fs.rmSync(path.join(root, "src/my ünit.js"));
  await commit("chore: drop old unit");
  await git(root, ["mv", "src/a.js", "src/c.js"]);
  await commit("refactor: rename");
}, 60_000);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("findRemovals", () => {
  it("finds a deleted line, and a file that is gone", async () => {
    expect(await found('check("sig"')).toEqual(["refactor: check at the gateway | src/a.js:2 | deleted"]);
    expect(await found("legacy()")).toEqual(["chore: drop old unit | src/my ünit.js:2 | deleted"]);
    expect(await found("-- a/fake header")).toEqual(["chore: drop old unit | src/my ünit.js:1 | deleted"]);
  }, 30_000);

  it("shows what an edited line became", async () => {
    expect(await found("limit = 9")).toEqual([
      "refactor: move helper, lower limit | src/a.js:3 | const limit = 3;",
    ]);
  }, 30_000);

  it("ignores code that was reformatted, moved or renamed with its file", async () => {
    expect(await found("check('sig'")).toEqual([]);
    expect(await found("helper(one, two)")).toEqual([]);
    expect(await found("helper(")).toEqual([]);
    expect(await found("first()")).toEqual([]);
    expect(await found("first()", "src/a.js")).toEqual([]);
  }, 30_000);

  it("searches only the file or folder asked for", async () => {
    expect(await found("limit = 9", "src")).toHaveLength(1);
    expect(await found("limit = 9", "src/a.js")).toHaveLength(1);
    expect(await found("limit = 9", "src/b.js")).toEqual([]);
    expect(await found("limit = 9", "sr")).toEqual([]);
  }, 30_000);

  it("does not read a revision as an option", async () => {
    await expect(findRemovals(root, "x", { rev: "--output=pwned" })).rejects.toThrow();
    expect(fs.existsSync(path.join(root, "pwned^{commit}"))).toBe(false);
  }, 30_000);
});

describe("explainDeleted", () => {
  it("shows the commit message when there is no comment", async () => {
    const result = await explainDeleted(root, 'check("sig"', offline());
    const output = renderDeleted('check("sig"', result, { color: false, width: 80 });
    expect(output).toMatch(/^Deleted from src\/a\.js:2\n {2}- check\("sig", body\);\n.*at the gateway/);
    expect(output).toContain("     The gateway now checks every request.");
  }, 30_000);

  it("says where the code still is, or that only uncommitted work removed it", async () => {
    const here = await explainDeleted(root, "first()", offline());
    expect(renderDeleted("first()", here, { color: false })).toBe(
      'No commit removed "first()".\nThis code is still in src/c.js:3.\n',
    );
    write("src/c.js", "start();\nconst limit = 3;\n");
    try {
      const gone = await explainDeleted(root, "first()", offline());
      expect(gone).toMatchObject({ present: null, uncommitted: { file: "src/c.js", line: 3 } });
    } finally {
      await git(root, ["checkout", "--", "src/c.js"]);
    }
  }, 30_000);

  it("matches only comments on the old side of the diff", async () => {
    const comment = (id: string, side: "LEFT" | "RIGHT") => ({
      id,
      author: id,
      body: `${side} comment`,
      createdAt: "2024-01-01T00:00:00Z",
      url: "",
      path: "src/a.js",
      originalLine: 2,
      originalStartLine: null,
      line: null,
      startLine: null,
      side,
      diffHunk: "",
      inReplyToId: null,
      outdated: false,
    });
    const pull = {
      number: 7,
      title: "Gateway",
      body: "",
      url: "https://github.com/a/b/pull/7",
      state: "MERGED",
      merged: true,
      commitCount: 1,
      changedFiles: 1,
      linkedIssues: [],
      reviews: [],
      issueComments: [],
      reviewComments: [comment("new", "RIGHT"), comment("old", "LEFT")],
    } as unknown as PullDetail;
    const result = await explainDeleted(root, 'check("sig"', {
      ...offline(),
      repo: { host: "github.com", owner: "a", repo: "b" },
      forge: {
        name: "fake",
        getPullsForCommit: async () => [{ number: 7, matchedBy: "sha" }],
        getPullDetail: async () => pull,
      },
    });
    const { threads } = result.removals[0]!.explanation;
    expect(threads.map((t) => t.comments[0]!.author)).toEqual(["old"]);
  }, 30_000);
});

describe("parsePatch", () => {
  it("is not fooled by code that looks like a header", () => {
    const [change, ...rest] = parsePatch(
      "diff --git a/x.sql b/x.sql\n--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1 @@\n--- a/old\n-gone\n+++ b/new\n",
    );
    expect(rest).toEqual([]);
    expect(change).toEqual({
      from: "x.sql",
      to: "x.sql",
      hunks: [{ oldStart: 1, removed: ["-- a/old", "gone"], added: ["++ b/new"] }],
    });
  });
});
