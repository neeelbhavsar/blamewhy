# blamewhy

> `git blame` tells you **who**. `blamewhy` tells you **why**.

```console
$ git blame src/payments.ts -L 142,142
a1b2c3d4 (Bob Chen 2023-11-02) chore: apply prettier across repo

$ blamewhy src/payments.ts:142

src/payments.ts:142

  last touched   a1b2c3d  chore: apply prettier across repo  (skipped: reflow/quote-only)
               ↓
  authored by    d4e5f6a  fix: retry Stripe webhook on 5xx
               Priya Shah · 14 Aug 2023

  PR #412 · priya · merged 14 Aug 2023 · closes #398
  fix: retry Stripe webhook on 5xx
  https://github.com/acme/web/pull/412
  → #398 Dropped webhook events (closed)

  💬 priya on this line:
     Stripe retries webhooks up to 3 times, so this handler has to be
     idempotent. Without the retry here we drop events during their
     incidents — see #398.
  💬 marcus replied:
     Cap it at 3 or we'll hammer them during an outage.
```

The reasoning behind a line of code is almost never in the commit. It's in the PR
description, the review thread on that hunk, and the linked issue. `blamewhy` walks
the line back to the commit that actually wrote it, finds its pull request, and
shows you the comments that discussed *that line*.

## Install

```console
$ npx blamewhy src/payments.ts:142
```

No install step, and no config: if the [GitHub CLI](https://cli.github.com) is
logged in, `blamewhy` borrows its token, so private repos work immediately.

## Usage

```console
$ blamewhy <file>:<line>
$ blamewhy <file>:<start>-<end>
```

| Option | |
|---|---|
| `--brief` | short view: commit, PR, issues and the first comment |
| `--open` | also open the pull request in your browser |
| `--json` | machine-readable output |
| `--no-cache` | bypass the on-disk cache in `.git/blamewhy/` |
| `--no-walk` | report the raw blame commit, without skipping noise commits |
| `--depth <n>` | how many formatting commits to walk past (default 5) |
| `--proximity <n>` | how far a review comment may land and still show (default 5) |
| `--rev <rev>` | blame at this revision instead of the working tree |
| `--no-color` | disable ANSI colour |
| `--verbose` | log every forge request |

### Auth

In order: `gh auth token` → `$GITHUB_TOKEN` → `$GH_TOKEN` →
`~/.config/blamewhy/config.json`. A token needs `repo` scope for private
repositories; public repositories work with any token.

Without a token `blamewhy` still resolves the line to its real commit — it just
can't show you the PR. The same goes when GitHub is unreachable, rate-limited or rejects
the token: you get the commit and its full message, plus a warning.

## The hard part: noise commits

Naive blame on a mature repo returns `chore: run prettier` a shocking fraction of
the time. That's why "commit → PR" tools never felt useful. `blamewhy` defends in
layers, cheapest first:

| Layer | Mechanism |
|---|---|
| Whitespace | `git blame -w` |
| Moved / copied code | `git blame -C -C -C` |
| Declared ignores | honors `blame.ignoreRevsFile` / `.git-blame-ignore-revs` |
| Auto-detected noise | see below |

A commit is noise **for this file** when its diff for that file carries no
semantic change: whitespace only, a reflow or quote-style rewrite, or a pure
reordering (import sorting). `blamewhy` then re-blames at the parent — matching the
line by *content*, not position, because a formatter can turn one line into five —
and repeats, up to `--depth`.

It never picks silently. The chain is always printed, with the reason each commit
was skipped, so you can disagree with it.

There's a test for exactly this: a fixture repo where a real fix is buried under a
repo-wide prettier sweep, asserting `blamewhy` walks past it and lands on the fix —
[`src/resolve.test.ts`](src/resolve.test.ts).

```console
$ npm test
```

## Anchoring review comments

Review comments carry `originalLine` / `originalStartLine` — their position as of
the commit that was reviewed, which is what a historical blame line maps onto.
Matching runs in three steps:

1. **direct** — the comment's line range covers your line.
2. **nearby** — within `--proximity` lines (rebases nudge comments around).
   Rendered dimmed and labelled with the distance.
3. **fallback** — no anchored comments, so the PR description and review summaries
   are shown instead, clearly labelled as such.

Replies are threaded via `replyTo`, so a conversation renders as a conversation.

When a PR was squash-merged with a one-word body and no review comments, `blamewhy`
says so. It does not speculate about intent — the value here is primary sources.

## Honest limits

- **Rebase-merge repos** rewrite SHAs, so `commit → PR` can miss. `blamewhy` falls
  back to searching PRs by commit subject and labels the result
  `matched by commit message, not SHA`.
- **Large squash merges** collapse many logical changes into one commit;
  line-level anchoring degrades, and `blamewhy` warns when it sees one.
- **GitHub only** in v0.1. The `Forge` interface
  ([`src/forge/types.ts`](src/forge/types.ts)) exists so GitLab is an
  implementation, not a refactor.

## Caching

PR data is cached in `.git/blamewhy/` — SQLite when `better-sqlite3` is available,
otherwise a JSON file, so `npx blamewhy` works either way. Merged PRs are immutable
and cached indefinitely; open PRs get a 5-minute TTL. Nothing needs adding to
`.gitignore`: the cache lives inside `.git/`, which git never tracks.

## Roadmap

- **v0.2** — `--file` mode annotating every line in one pass, plus a VS Code hover.
- **v0.3** — GitLab, then an opt-in `--summarize`.

## License

MIT
