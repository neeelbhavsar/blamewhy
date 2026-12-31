/**
 * The forge abstraction. v0.1 ships GitHub only, but every call site talks to
 * this interface so GitLab/Bitbucket are an implementation, not a refactor.
 */

export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
}

export interface PullRef {
  number: number;
  /** How we tied the commit to this PR — surfaced to the user when guessing. */
  matchedBy: "sha" | "message";
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
}

export interface PullDetail {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
  state: string;
  merged: boolean;
  mergedAt: string | null;
  createdAt: string;
  /** Commits in the PR; used to detect large squashes. */
  commitCount: number;
  changedFiles: number;
  linkedIssues: Issue[];
  /** Top-level review summaries (APPROVED/CHANGES_REQUESTED with a body). */
  reviews: ReviewSummary[];
  /** PR conversation comments, not anchored to any line. */
  issueComments: Comment[];
  /** Inline review comments, anchored to a file and line range. */
  reviewComments: ReviewComment[];
}

export interface Comment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
}

export interface ReviewSummary extends Comment {
  state: string;
}

export interface ReviewComment extends Comment {
  path: string;
  /** Position as of the reviewed commit — what we can map back to. */
  originalLine: number | null;
  originalStartLine: number | null;
  /** Position in the current head, if the comment is not outdated. */
  line: number | null;
  startLine: number | null;
  side: "LEFT" | "RIGHT" | null;
  diffHunk: string;
  inReplyToId: string | null;
  outdated: boolean;
}

export interface Forge {
  readonly name: string;
  /** PRs that contain this commit, best match first. */
  getPullsForCommit(repo: RepoRef, sha: string, subject?: string): Promise<PullRef[]>;
  /** Everything about a PR in as few round trips as possible. */
  getPullDetail(repo: RepoRef, number: number): Promise<PullDetail>;
}
