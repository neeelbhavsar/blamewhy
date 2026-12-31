import type {
  Comment,
  Forge,
  Issue,
  PullDetail,
  PullRef,
  RepoRef,
  ReviewComment,
  ReviewSummary,
} from "./types.js";

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** Every further request would fail too: offline, bad token, rate limit. */
    readonly unavailable = false,
  ) {
    super(message);
    this.name = "ForgeError";
  }
}

export interface GitHubOptions {
  token: string;
  /** Called with every request path, for --verbose. */
  onRequest?: (label: string) => void;
  fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 15_000;

function apiBase(host: string): string {
  return host === "github.com" || host === "www.github.com"
    ? "https://api.github.com"
    : `https://${host}/api/v3`;
}

function graphqlUrl(host: string): string {
  return host === "github.com" || host === "www.github.com"
    ? "https://api.github.com/graphql"
    : `https://${host}/api/graphql`;
}

const PR_QUERY = `
query PR($owner: String!, $name: String!, $number: Int!, $threadCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      title
      body
      url
      state
      merged
      mergedAt
      createdAt
      changedFiles
      author { login }
      commits { totalCount }
      closingIssuesReferences(first: 20) {
        nodes { number title body state url }
      }
      reviews(first: 50) {
        nodes {
          id
          state
          body
          createdAt
          url
          author { login }
        }
      }
      comments(first: 100) {
        nodes { id body createdAt url author { login } }
      }
      reviewThreads(first: 100, after: $threadCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isOutdated
          diffSide
          comments(first: 100) {
            nodes {
              id
              body
              createdAt
              url
              path
              line
              startLine
              originalLine
              originalStartLine
              outdated
              diffHunk
              author { login }
              replyTo { id }
            }
          }
        }
      }
    }
  }
}`;

interface GqlAuthor {
  login?: string | null;
}

interface GqlReviewComment {
  id: string;
  body: string;
  createdAt: string;
  url: string;
  path: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  outdated: boolean;
  diffHunk: string;
  author: GqlAuthor | null;
  replyTo: { id: string } | null;
}

interface GqlPullRequest {
  number: number;
  title: string;
  body: string | null;
  url: string;
  state: string;
  merged: boolean;
  mergedAt: string | null;
  createdAt: string;
  changedFiles: number;
  author: GqlAuthor | null;
  commits: { totalCount: number };
  closingIssuesReferences: { nodes: Array<Omit<Issue, "body"> & { body: string | null }> };
  reviews: {
    nodes: Array<{
      id: string;
      state: string;
      body: string;
      createdAt: string;
      url: string;
      author: GqlAuthor | null;
    }>;
  };
  comments: {
    nodes: Array<{
      id: string;
      body: string;
      createdAt: string;
      url: string;
      author: GqlAuthor | null;
    }>;
  };
  reviewThreads: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      isOutdated: boolean;
      diffSide: "LEFT" | "RIGHT";
      comments: { nodes: GqlReviewComment[] };
    }>;
  };
}

const login = (a: GqlAuthor | null | undefined): string => a?.login ?? "ghost";

export class GitHubForge implements Forge {
  readonly name = "github";
  private readonly token: string;
  private readonly onRequest: (label: string) => void;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubOptions) {
    this.token = options.token;
    this.onRequest = options.onRequest ?? (() => {});
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "user-agent": "blamewhy",
      "x-github-api-version": "2022-11-28",
      ...extra,
    };
  }

  /** fetch, with network failures and timeouts reported as ForgeError. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const why = e.name === "TimeoutError" ? "timed out" : (e.cause?.code ?? e.message);
      throw new ForgeError(`could not reach GitHub (${why})`, undefined, true);
    }
  }

  private async parse<T>(res: Response): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch {
      throw new ForgeError("GitHub sent an unreadable response", res.status, true);
    }
  }

  private async rest<T>(repo: RepoRef, path: string): Promise<T> {
    const url = `${apiBase(repo.host)}${path}`;
    this.onRequest(`REST ${path}`);
    const res = await this.send(url, { headers: this.headers() });
    if (!res.ok) throw await this.toError(res, path);
    return this.parse<T>(res);
  }

  private async graphql<T>(repo: RepoRef, query: string, variables: unknown): Promise<T> {
    this.onRequest("GraphQL pullRequest");
    const res = await this.send(graphqlUrl(repo.host), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw await this.toError(res, "graphql");
    const payload = await this.parse<{ data?: T; errors?: Array<{ message: string }> }>(res);
    if (payload.errors?.length) {
      throw new ForgeError(payload.errors.map((e) => e.message).join("; "));
    }
    if (!payload.data) throw new ForgeError("Empty GraphQL response");
    return payload.data;
  }

  private async toError(res: Response, label: string): Promise<ForgeError> {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if ((res.status === 403 || res.status === 429) && remaining === "0") {
      const reset = res.headers.get("x-ratelimit-reset");
      const when = reset ? new Date(Number(reset) * 1000).toLocaleTimeString() : "soon";
      return new ForgeError(`GitHub rate limit exhausted; resets at ${when}`, res.status, true);
    }
    if (res.status === 401) {
      return new ForgeError("GitHub rejected the token (401). Try `gh auth login`.", 401, true);
    }
    if (res.status === 404) {
      return new ForgeError(`Not found: ${label}`, 404);
    }
    let detail = "";
    try {
      const body = (await res.json()) as { message?: string };
      detail = body.message ? ` — ${body.message}` : "";
    } catch {
      // non-JSON body
    }
    return new ForgeError(`GitHub ${res.status} on ${label}${detail}`, res.status, res.status >= 500);
  }

  async getPullsForCommit(repo: RepoRef, sha: string, subject?: string): Promise<PullRef[]> {
    const prs = await this.rest<Array<{ number: number; merged_at: string | null }>>(
      repo,
      `/repos/${repo.owner}/${repo.repo}/commits/${sha}/pulls?per_page=10`,
    );
    if (prs.length > 0) {
      // Prefer merged PRs; a commit can also appear in later branch PRs.
      const sorted = [...prs].sort((a, b) => {
        const am = a.merged_at ? 0 : 1;
        const bm = b.merged_at ? 0 : 1;
        return am - bm || a.number - b.number;
      });
      return sorted.map((p) => ({ number: p.number, matchedBy: "sha" as const }));
    }
    // Rebase-merge repos rewrite SHAs, so fall back to the commit subject.
    if (!subject) return [];
    return this.searchBySubject(repo, subject);
  }

  private async searchBySubject(repo: RepoRef, subject: string): Promise<PullRef[]> {
    const q = `repo:${repo.owner}/${repo.repo} type:pr in:title ${JSON.stringify(subject)}`;
    const res = await this.rest<{ items: Array<{ number: number; title: string }> }>(
      repo,
      `/search/issues?per_page=5&q=${encodeURIComponent(q)}`,
    );
    return res.items
      .filter((item) => item.title.trim() === subject.trim())
      .map((item) => ({ number: item.number, matchedBy: "message" as const }));
  }

  async getPullDetail(repo: RepoRef, number: number): Promise<PullDetail> {
    const threads: GqlPullRequest["reviewThreads"]["nodes"] = [];
    let cursor: string | null = null;
    let pr: GqlPullRequest | null = null;

    for (;;) {
      const data: { repository: { pullRequest: GqlPullRequest | null } } = await this.graphql(
        repo,
        PR_QUERY,
        { owner: repo.owner, name: repo.repo, number, threadCursor: cursor },
      );
      const node = data.repository?.pullRequest;
      if (!node) throw new ForgeError(`PR #${number} not found`, 404);
      pr = pr ?? node;
      threads.push(...node.reviewThreads.nodes);
      if (!node.reviewThreads.pageInfo.hasNextPage) break;
      cursor = node.reviewThreads.pageInfo.endCursor;
      if (!cursor) break;
    }

    const reviewComments: ReviewComment[] = [];
    for (const thread of threads) {
      for (const c of thread.comments.nodes) {
        reviewComments.push({
          id: c.id,
          author: login(c.author),
          body: c.body,
          createdAt: c.createdAt,
          url: c.url,
          path: c.path,
          line: c.line,
          startLine: c.startLine,
          originalLine: c.originalLine,
          originalStartLine: c.originalStartLine,
          side: thread.diffSide,
          diffHunk: c.diffHunk ?? "",
          inReplyToId: c.replyTo?.id ?? null,
          outdated: c.outdated ?? thread.isOutdated,
        });
      }
    }

    const reviews: ReviewSummary[] = pr!.reviews.nodes
      .filter((r) => r.body.trim() !== "")
      .map((r) => ({
        id: r.id,
        author: login(r.author),
        body: r.body,
        createdAt: r.createdAt,
        url: r.url,
        state: r.state,
      }));

    const issueComments: Comment[] = pr!.comments.nodes.map((c) => ({
      id: c.id,
      author: login(c.author),
      body: c.body,
      createdAt: c.createdAt,
      url: c.url,
    }));

    return {
      number: pr!.number,
      title: pr!.title,
      body: pr!.body ?? "",
      author: login(pr!.author),
      url: pr!.url,
      state: pr!.state,
      merged: pr!.merged,
      mergedAt: pr!.mergedAt,
      createdAt: pr!.createdAt,
      commitCount: pr!.commits.totalCount,
      changedFiles: pr!.changedFiles,
      linkedIssues: pr!.closingIssuesReferences.nodes.map((i) => ({ ...i, body: i.body ?? "" })),
      reviews,
      issueComments,
      reviewComments,
    };
  }
}
