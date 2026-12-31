import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderDiff } from "../../src/cli/render.js";
import { openCache } from "../../src/core/cache.js";
import { diffBase, explainDiff, touchedLines } from "../../src/core/diff.js";
import type { ExplainContext } from "../../src/core/explain.js";
import { git } from "../../src/git/git.js";

let root: string;
let seed: string;
let fix: string;

const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
const context = (): ExplainContext => ({ forge: null, repo: null, cache: openCache(root, false) });

async function commit(message: string): Promise<string> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

/** main: seed, fix, then a commit made after `feature` branched off. */
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-diff-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "core.autocrlf", "false"]);
  write("pay.js", "const url = 1;\nconst limit = 9;\n\nsend(url);\nlog(url);\n");
  write("old name.js", "alpha();\nbravo();\ncharlie();\ndelta();\necho();\n");
  write("gone.js", "remove(me);\n");
  write("indent.js", "if (a) {\nb();\n}\n");
  seed = await commit("feat: seed");
  write("pay.js", "const url = 1;\nconst limit = 3;\n\nsend(url);\nlog(url);\n");
  fix = await commit("fix: cap retries at 3");

  await git(root, ["switch", "-c", "feature"]);
  await git(root, ["switch", "main"]);
  write("pay.js", "const url = 1;\nconst limit = 3;\n\nsend(url);\nlog(url, 2);\n");
  await commit("chore: only on main");
  await git(root, ["switch", "feature"]);

  // Uncommitted work: edit, deletion, rename with an edit, re-indent, new file.
  write("pay.js", "const url = 1;\nconst limit = 50;\nlog(url);\n");
  fs.rmSync(path.join(root, "gone.js"));
  await git(root, ["mv", "old name.js", "new name.js"]);
  write("new name.js", "alpha();\nbravo();\ncharlie(1);\ndelta();\necho();\n");
  write("indent.js", "if (a) {\n  b();\n}\n");
  write("added.js", "brand(new);\n");
}, 60_000);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("touchedLines", () => {
  it("finds edited and deleted lines, but not new files or re-indenting", async () => {
    const touched = await touchedLines(root, (await diffBase(root))!);
    const byFile = Object.fromEntries(touched.map((t) => [t.file, t.lines]));
    expect(Object.keys(byFile).sort()).toEqual(["gone.js", "old name.js", "pay.js"]);
    expect(byFile["gone.js"]).toEqual([1]);
    expect(byFile["old name.js"]).toEqual([3]);
    expect(byFile["pay.js"]).toEqual(expect.arrayContaining([2, 4]));
    expect(byFile["pay.js"]).not.toContain(5);
  }, 30_000);
});

describe("diffBase", () => {
  it("compares with where the branch started, not the other branch's tip", async () => {
    expect(await diffBase(root, "main")).toBe(fix);
    expect(await diffBase(root)).toBe(fix);
  }, 30_000);

  it("returns null for an unknown branch", async () => {
    expect(await diffBase(root, "no-such-branch")).toBeNull();
  }, 30_000);
});

describe("explainDiff", () => {
  it("groups touched lines by the commit that wrote them", async () => {
    const diff = await explainDiff(root, fix, context());
    const pay = diff.groups.filter((g) => g.file === "pay.js");
    expect(pay.map((g) => [g.explanation.resolution.commit.sha, g.ranges, g.sample])).toEqual([
      [fix, [[2, 2]], "const limit = 3;"],
      [seed, [[4, 4]], "send(url);"],
    ]);

    const output = renderDiff(diff, { color: false, width: 80 });
    expect(output).toContain("pay.js:2\n  - const limit = 3;\n");
    expect(output).toContain("fix: cap retries at 3");
    expect(output).toContain("old name.js:3");
  }, 30_000);

  it("says so when no existing line was touched", async () => {
    const diff = { base: fix, groups: [], omittedLines: 0 };
    expect(renderDiff(diff, { color: false })).toMatch(/No existing lines edited or deleted/);
  });
});
