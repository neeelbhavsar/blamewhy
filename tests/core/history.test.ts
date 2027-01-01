import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderHistory } from "../../src/cli/render.js";
import { openCache } from "../../src/core/cache.js";
import { explainHistory, likeness, resolveHistory } from "../../src/core/history.js";
import { resolveLine } from "../../src/core/resolve.js";
import { git } from "../../src/git/git.js";

let root: string;
const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);

async function commit(message: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
}

const subjects = async (file: string, line: number, rev?: string) => {
  const { steps } = await resolveHistory(root, file, line, rev ? { rev } : {});
  return steps.map(({ resolution }) => resolution.commit.summary);
};

/** The last commit to touch pay.js, whatever other tests have added since. */
const tip = async () => (await git(root, ["log", "-1", "--format=%H", "--", "pay.js"])).trim();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-history-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "core.autocrlf", "false"]);

  write("old.js", "alpha('a')\nsend(url, { retries: 1 })\nomega('z')\n");
  await commit("feat: seed");
  write("old.js", "alpha('a')\nsend(url, { retries: 9 })\nomega('z')\n");
  await commit("fix: more retries");
  write("old.js", 'alpha("a");\nsend(url, { retries: 9 });\nomega("z");\n');
  await commit("chore: prettier");
  await git(root, ["mv", "old.js", "pay.js"]);
  await commit("refactor: rename");
  write("pay.js", '// one\n// two\n// three\nalpha("a");\nsend(url, { retries: 9 });\nomega("z");\n');
  await commit("docs: header");
  write("pay.js", '// one\n// two\n// three\nalpha("a");\nconst extra = compute();\nsend(url, { retries: 3 });\nomega("z");\n');
  await commit("fix: cap retries");
}, 60_000);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("resolveLine", () => {
  it("skips a formatting commit when later commits moved the line", async () => {
    const { commit: found, chain } = await resolveLine(root, "pay.js", 4);
    expect(found.summary).toBe("feat: seed");
    expect(chain.map((step) => step.summary)).toEqual(["chore: prettier", "feat: seed"]);
  }, 30_000);
});

describe("resolveHistory", () => {
  it("follows a line through edits, moves, formatting and a rename", async () => {
    expect(await subjects("pay.js", 6)).toEqual(["fix: cap retries", "fix: more retries", "feat: seed"]);
  }, 30_000);

  it("stops where the line was first written", async () => {
    expect(await subjects("pay.js", 5)).toEqual(["fix: cap retries"]);
    expect(await subjects("pay.js", 1)).toEqual(["docs: header"]);
  }, 30_000);

  it("leaves out commits that only touched the line's punctuation", async () => {
    write("list.js", "const a = [\n  first\n]\n");
    await commit("feat: list");
    write("list.js", "const a = [\n  first,\n  second\n]\n");
    await commit("feat: second item");
    expect(await subjects("list.js", 2)).toEqual(["feat: list"]);
    expect(await subjects("list.js", 3)).toEqual(["feat: second item"]);
  }, 30_000);

  it("starts at the revision it is given", async () => {
    expect(await subjects("pay.js", 5, `${await tip()}~1`)).toEqual(["fix: more retries", "feat: seed"]);
  }, 30_000);
});

describe("explainHistory", () => {
  it("shows each change, starting with uncommitted work", async () => {
    const saved = fs.readFileSync(path.join(root, "pay.js"), "utf8");
    write("pay.js", `// zero\n${saved.replace("retries: 3", "retries: 5")}`);
    try {
      const ctx = { forge: null, repo: null, cache: openCache(root, false) };
      const history = await explainHistory(root, "pay.js", 7, ctx);
      expect(history.more).toBe(false);
      expect(history.changes.map((c) => [c.before, c.after])).toEqual([
        ["send(url, { retries: 3 });", "send(url, { retries: 5 });"],
        ["send(url, { retries: 9 });", "send(url, { retries: 3 });"],
        ["send(url, { retries: 1 })", "send(url, { retries: 9 })"],
        [null, "send(url, { retries: 1 })"],
      ]);

      const output = renderHistory("pay.js:7", history, { color: false, width: 80 });
      expect(output).toContain("pay.js:7  4 changes, newest first");
      expect(output).toContain("Changed\n  - send(url, { retries: 3 });\n  + send(url, { retries: 5 });\n  not committed yet");
      expect(output).toMatch(/Added\n {2}\+ send\(url, \{ retries: 1 \}\)\n.*feat: seed/);
    } finally {
      write("pay.js", saved);
    }
  }, 30_000);
});

describe("likeness", () => {
  it("tells an edited line from an unrelated one", () => {
    expect(likeness("const limit = 9;", "  const limit = 3")).toBeGreaterThan(0.7);
    expect(likeness("return 'a';", 'return "a"')).toBe(1);
    expect(likeness("const extra = compute();", "send(url, { retries: 9 });")).toBeLessThan(0.3);
    expect(likeness("", "")).toBe(0);
  });
});
