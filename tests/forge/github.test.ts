import { describe, expect, it, vi } from "vitest";
import { GitHubForge } from "../../src/forge/github.js";
import type { RepoRef } from "../../src/forge/types.js";

const repo: RepoRef = { host: "github.com", owner: "acme", repo: "web" };

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

function prPayload(over: Record<string, unknown> = {}) {
  return {
    data: {
      repository: {
        pullRequest: {
          number: 412,
          title: "fix: retry Stripe webhook on 5xx",
          body: "Stripe retries webhooks; make the handler idempotent.",
          url: "https://github.com/acme/web/pull/412",
          state: "MERGED",
          merged: true,
          mergedAt: "2023-08-14T10:00:00Z",
          createdAt: "2023-08-13T10:00:00Z",
          changedFiles: 2,
          author: { login: "priya" },
          commits: { totalCount: 3 },
          closingIssuesReferences: {
            nodes: [
              {
                number: 398,
                title: "Dropped webhook events",
                body: null,
                state: "CLOSED",
                url: "https://github.com/acme/web/issues/398",
              },
            ],
          },
          reviews: { nodes: [] },
          comments: { nodes: [] },
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null as string | null },
            nodes: [
              {
                isOutdated: false,
                diffSide: "LEFT",
                comments: {
                  nodes: [
                    {
                      id: "c1",
                      body: "Has to be idempotent.",
                      createdAt: "2023-08-13T11:00:00Z",
                      url: "https://github.com/acme/web/pull/412#c1",
                      path: "src/payments.ts",
                      line: 142,
                      startLine: null,
                      originalLine: 140,
                      originalStartLine: null,
                      outdated: false,
                      diffHunk: "@@ -1 +1 @@",
                      author: { login: "priya" },
                      replyTo: null,
                    },
                  ],
                },
              },
            ],
          },
          ...over,
        },
      },
    },
  };
}

describe("GitHubForge.getPullsForCommit", () => {
  it("prefers merged PRs and reports a SHA match", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse([
        { number: 500, merged_at: null },
        { number: 412, merged_at: "2023-08-14T10:00:00Z" },
      ]),
    );
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    const pulls = await forge.getPullsForCommit(repo, "d4e5f6a");
    expect(pulls[0]).toEqual({ number: 412, matchedBy: "sha" });
  });

  it("falls back to a commit-subject search and labels the guess", async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/pulls")) return jsonResponse([]);
      return jsonResponse({
        items: [
          { number: 412, title: "fix: retry Stripe webhook on 5xx" },
          { number: 9, title: "something else" },
        ],
      });
    });
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    const pulls = await forge.getPullsForCommit(repo, "rewritten", "fix: retry Stripe webhook on 5xx");
    expect(pulls).toEqual([{ number: 412, matchedBy: "message" }]);
  });

  it("returns nothing when there is no PR and no subject to search", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([]));
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await forge.getPullsForCommit(repo, "abc")).toEqual([]);
  });
});

describe("GitHubForge.getPullDetail", () => {
  it("flattens threads, reviews and linked issues", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(prPayload()));
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    const detail = await forge.getPullDetail(repo, 412);

    expect(detail).toMatchObject({ number: 412, merged: true, author: "priya", commitCount: 3 });
    expect(detail.linkedIssues[0]).toMatchObject({ number: 398, body: "" });
    expect(detail.reviewComments).toHaveLength(1);
    expect(detail.reviewComments[0]).toMatchObject({ originalLine: 140, path: "src/payments.ts" });
    // One GraphQL round trip, not four REST calls.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("requests diffSide on the thread, where GitHub's schema defines it", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse(prPayload()));
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    const detail = await forge.getPullDetail(repo, 412);

    const { query } = JSON.parse(String(fetchImpl.mock.calls[0]![1].body)) as { query: string };
    const threadFields = query.slice(query.indexOf("reviewThreads("));
    const commentsAt = threadFields.indexOf("comments(");
    expect(threadFields.slice(0, commentsAt)).toContain("diffSide");
    // PullRequestReviewComment has no such field; GitHub rejects the whole query.
    expect(threadFields.slice(commentsAt)).not.toContain("diffSide");
    expect(detail.reviewComments[0]?.side).toBe("LEFT");
  });

  it("pages through review threads", async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call++;
      if (call === 1) {
        const first = prPayload();
        first.data.repository.pullRequest.reviewThreads.pageInfo = {
          hasNextPage: true,
          endCursor: "cursor1",
        };
        return jsonResponse(first);
      }
      return jsonResponse(prPayload());
    });
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    const detail = await forge.getPullDetail(repo, 412);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(detail.reviewComments).toHaveLength(2);
  });

  it("surfaces GraphQL errors", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ errors: [{ message: "Bad credentials" }] }));
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(forge.getPullDetail(repo, 412)).rejects.toThrow("Bad credentials");
  });
});

describe("error mapping", () => {
  it("reports a network failure as an unavailable forge", async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    });
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(forge.getPullDetail(repo, 412)).rejects.toMatchObject({
      name: "ForgeError",
      message: "could not reach GitHub (ENOTFOUND)",
      unavailable: true,
    });
  });

  it("explains an exhausted rate limit", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" } },
      ),
    );
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(forge.getPullsForCommit(repo, "abc")).rejects.toThrow(/rate limit exhausted/);
  });

  it("explains a bad token", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: "Bad credentials" }, { status: 401 }));
    const forge = new GitHubForge({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(forge.getPullsForCommit(repo, "abc")).rejects.toThrow(/gh auth login/);
  });
});
