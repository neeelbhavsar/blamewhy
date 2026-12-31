import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openCache } from "./cache.js";
import { explainLine } from "./explain.js";
import type { Forge, PullDetail, PullRef, RepoRef, ReviewComment } from "./forge/types.js";
import { git, repoContext } from "./git.js";
import { renderExplanation } from "./render.js";

let root: string;
let gitDir: string;
let sha: string;

const FILE = "app.js";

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
          { number: 398, title: "Dropped webhook events", state: "CLOSED", url: "u" },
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
  await git(root, ["commit", "-m", "feat: seed"]);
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

  it("works with no forge at all, reporting blame only", async () => {
    const cache = openCache(gitDir, false);
    const exp = await explainLine(root, FILE, 2, { forge: null, repo: null, cache });
    expect(exp.pull).toBeNull();
    expect(exp.resolution.commit.sha).toBe(sha);
  }, 30_000);
});
