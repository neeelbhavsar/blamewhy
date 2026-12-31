import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openCache } from "../../src/core/cache.js";
import { explainLine } from "../../src/core/explain.js";
import { ForgeError } from "../../src/forge/github.js";
import type { Forge, PullDetail, PullRef, RepoRef, ReviewComment } from "../../src/forge/types.js";
import { git, repoContext } from "../../src/git/git.js";
import { renderBrief, renderExplanation } from "../../src/cli/render.js";

let root: string;
let gitDir: string;
let sha: string;

const FILE = "app.js";
const ISSUE_BODY = "<!-- template -->\nOrders stay unpaid after an outage." + "\nmore".repeat(20);
const BODY = "Seeded so the demo has data.\n\nSigned-off-by: Fixture <fixture@example.com>";

function reviewComment(over: Partial<ReviewComment> & { id: string }): ReviewComment {
  return {
    author: "marcus",
    body: "Cap it at 3 or we'll hammer them during an outage.",
    createdAt: "2023-08-13T12:00:00Z",
    url: "https://github.com/acme/web/pull/412#c",
    path: FILE,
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

function stubForge(detail: Partial<PullDetail> = {}, pulls?: PullRef[]): Forge {
  return {
    name: "stub",
    async getPullsForCommit(): Promise<PullRef[]> {
      return pulls ?? [{ number: 412, matchedBy: "sha" }];
    },
    async getPullDetail(): Promise<PullDetail> {
      return {
        number: 412,
        title: "fix: retry Stripe webhook on 5xx",
        body: "Stripe retries webhooks up to 3 times.",
        author: "priya",
        url: "https://github.com/acme/web/pull/412",
        state: "MERGED",
        merged: true,
        mergedAt: "2023-08-14T10:00:00Z",
        createdAt: "2023-08-13T10:00:00Z",
        commitCount: 3,
        changedFiles: 2,
        linkedIssues: [
          { number: 398, title: "Dropped webhook events", body: ISSUE_BODY, state: "CLOSED", url: "u" },
        ],
        reviews: [],
        issueComments: [],
        reviewComments: [],
        ...detail,
      };
    },
  };
}

const repo: RepoRef = { host: "github.com", owner: "acme", repo: "web" };

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-explain-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await git(root, ["config", "user.name", "Fixture"]);
  fs.writeFileSync(path.join(root, FILE), "const a = 1\nconst b = 2\nconst c = 3\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", "feat: seed", "-m", BODY]);
  sha = (await git(root, ["rev-parse", "HEAD"])).trim();
  gitDir = (await repoContext(root)).gitDir;
}, 60_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("explainLine", () => {
  it("anchors a comment left on the blamed line", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(
      root,
      FILE,
      2,
      { forge: stubForge({ reviewComments: [reviewComment({ id: "c1", originalLine: 2 })] }), repo, cache },
    );

    expect(exp.resolution.commit.sha).toBe(sha);
    expect(exp.pull?.number).toBe(412);
    expect(exp.threads).toHaveLength(1);
    expect(exp.threads[0]?.relevance).toBe("direct");

    const output = renderExplanation(exp, { color: false, unicode: false, width: 80 });
    expect(output).toContain("PR #412");
    expect(output).toContain("closes #398");
    expect(output).toContain("Orders stay unpaid after an outage.");
    expect(output).not.toContain("template");
    expect(output).toContain("[...]");
    expect(output).toContain("hammer them during an outage");
  }, 30_000);

  it("falls back to the PR description when nothing is anchored", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, { forge: stubForge(), repo, cache });
    expect(exp.threads).toHaveLength(0);
    const output = renderExplanation(exp, { color: false, unicode: false, width: 80 });
    expect(output).toContain("no review comments on this line");
    expect(output).toContain("Stripe retries webhooks");
  }, 30_000);

  it("says so plainly when the PR has no description and no discussion", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, {
      forge: stubForge({ body: "", linkedIssues: [] }),
      repo,
      cache,
    });
    const output = renderExplanation(exp, { color: false, unicode: false, width: 80 });
    expect(output).toContain("merged with no description and no review discussion");
  }, 30_000);

  it("warns when no PR could be found", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, { forge: stubForge({}, []), repo, cache });
    expect(exp.pull).toBeNull();
    expect(exp.warnings.join(" ")).toMatch(/no pull request found/);
  }, 30_000);

  it("warns when the PR was matched by commit message", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, {
      forge: stubForge({}, [{ number: 412, matchedBy: "message" }]),
      repo,
      cache,
    });
    expect(exp.warnings.join(" ")).toMatch(/matched by commit message/);
  }, 30_000);

  it("keeps the blame result when the forge fails, and stops asking", async () => {
    let calls = 0;
    const forge: Forge = {
      ...stubForge(),
      async getPullsForCommit() {
        calls++;
        throw new ForgeError("could not reach GitHub (ENOTFOUND)", undefined, true);
      },
    };
    const ctx = { forge, repo, cache: openCache(gitDir, false) };
    for (const line of [1, 2]) {
      const exp = await explainLine(root, FILE, line, ctx);
      expect(exp.resolution.commit.sha).toBe(sha);
      expect(exp.pull).toBeNull();
      expect(exp.warnings.join(" ")).toMatch(/PR lookup failed.*ENOTFOUND/);
    }
    expect(calls).toBe(1);
  }, 30_000);

  it("keeps asking after a failure specific to one PR", async () => {
    let calls = 0;
    const forge: Forge = {
      ...stubForge(),
      async getPullDetail() {
        calls++;
        throw new ForgeError("PR #412 not found", 404);
      },
    };
    const ctx = { forge, repo, cache: openCache(gitDir, false) };
    await explainLine(root, FILE, 1, ctx);
    await explainLine(root, FILE, 2, ctx);
    expect(calls).toBe(2);
  }, 30_000);

  it("does not hide bugs as forge failures", async () => {
    const forge: Forge = {
      ...stubForge(),
      async getPullDetail() {
        throw new TypeError("bug");
      },
    };
    const ctx = { forge, repo, cache: openCache(gitDir, false) };
    await expect(explainLine(root, FILE, 1, ctx)).rejects.toThrow("bug");
  }, 30_000);

  it("shows the commit message body without its trailers", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, { forge: null, repo: null, cache });
    expect(exp.commitBody).toBe(BODY);
    const output = renderExplanation(exp, { color: false, unicode: false, width: 80 });
    expect(output).toContain("Seeded so the demo has data.");
    expect(output).not.toContain("Signed-off-by");
  }, 30_000);

  it("does not print a PR description that repeats the commit message", async () => {
    const cache = openCache(gitDir, false);
    const forge = stubForge({ body: "Seeded so the demo has data." });
    const exp = await explainLine(root, FILE, 2, { forge, repo, cache });
    const output = renderExplanation(exp, { color: false, unicode: false, width: 80 });
    expect(output.split("Seeded so the demo has data.")).toHaveLength(2);
    expect(output).toContain("matches the commit message above");
  }, 30_000);

  it("renders a brief view with only the first comment", async () => {
    const cache = openCache(gitDir, false);
    const forge = stubForge({
      reviewComments: [
        reviewComment({ id: "near", originalLine: 3, body: "nearby remark" }),
        reviewComment({
          id: "c1",
          originalLine: 2,
          body: "```suggestion\nx\n```\nCap it, or we'll hammer them during an outage.",
        }),
      ],
    });
    const exp = await explainLine(root, FILE, 2, { forge, repo, cache });
    const output = renderBrief(exp, { color: false, width: 80 });
    expect(output).toContain("PR #412  fix: retry Stripe webhook on 5xx");
    expect(output).toContain("#398  Dropped webhook events");
    expect(output).toContain("hammer them during an outage");
    expect(output).toContain("[suggested a code change]");
    expect(output).not.toContain("nearby remark");
    expect(output).not.toContain("Orders stay unpaid");
  }, 30_000);

  it("works with no forge at all, reporting blame only", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, { forge: null, repo: null, cache });
    expect(exp.pull).toBeNull();
    expect(exp.resolution.commit.sha).toBe(sha);
  }, 30_000);
});
