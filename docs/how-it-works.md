# How blamewhy works

For the short version, see the [README](../README.md#how-it-works).

| Step | Code |
|---|---|
| Read the options | [`src/cli/args.ts`](../src/cli/args.ts) |
| Connect all the steps for one line | [`src/core/explain.ts`](../src/core/explain.ts) |
| Blame the line and walk back | [`src/core/resolve.ts`](../src/core/resolve.ts) |
| Find the lines a diff touches | [`src/core/diff.ts`](../src/core/diff.ts) |
| Follow one line through its changes | [`src/core/history.ts`](../src/core/history.ts) |
| Find removed code | [`src/core/deleted.ts`](../src/core/deleted.ts) |
| Decide if a commit is noise | [`src/core/noise.ts`](../src/core/noise.ts) |
| Get the PR from GitHub | [`src/forge/github.ts`](../src/forge/github.ts) |
| Match comments to the line | [`src/core/anchor.ts`](../src/core/anchor.ts) |
| Print the result | [`src/cli/render.ts`](../src/cli/render.ts) |

## 1. Skipping noise commits

A formatting commit hides the commit you want. `blamewhy` handles this in layers,
cheapest first:

| Layer | How |
|---|---|
| Whitespace changes | `git blame -w` |
| Moved or copied code | `git blame -C -C -C` |
| Commits the project lists as noise | `blame.ignoreRevsFile` or `.git-blame-ignore-revs` |
| Everything else | Automatic detection, below |

A commit is noise **for this file** when its changes to the file are only:

- whitespace,
- re-wrapped lines, quote style or separators, or
- the same lines in a different order, such as sorted imports.

Merge commits and the first commit in a repository are never treated as noise.

After skipping a commit, `blamewhy` blames the version before it. It finds the line there
by **content**, not line number, because a formatter can turn one line into five. It repeats
this up to `--depth` times.

## 2. Finding the pull request

GitHub is asked which PRs contain the commit, and merged PRs are preferred.

"Rebase and merge" changes commit IDs, so this can find nothing. `blamewhy` then searches
for a PR whose title is exactly the commit subject, and labels the result as a guess.

One GraphQL request then fetches the PR, its reviews, comments and linked issues. PRs with
more than 100 review threads need more requests.

## 3. Matching review comments

GitHub stores the line a comment was on when it was written (`originalLine`). `blamewhy`
compares that with the line's position in the commit that wrote it:

1. **Direct:** the comment covers the line.
2. **Nearby:** it's within `--proximity` lines. The distance is shown.
3. **None:** the PR description and review summaries are shown instead, and labelled.

## Looking up many lines

For a range or a diff, all lines step back through history together, so git runs once per
file version instead of once per line. Each commit is looked up on GitHub once.

Neighbouring lines go in separate git calls. Git's copy detection looks at whole blocks, so
blaming lines 280-290 together can give line 283 a different commit than blaming it alone.
Splitting them keeps the answer the same either way.

## `blamewhy diff`

1. **Pick the base:** `HEAD`, or the commit where your branch left the one you name.
2. **Find the touched lines:** every line of the base version that you edited or deleted.
   Staged and unstaged changes both count.
3. **Explain them** as they were in the base version, grouped by file and commit.

It looks up at most 2,000 lines, and says how many it left out.

## `--history`

After finding the commit that wrote a line, `--history` looks at what that commit replaced:

- If one of the replaced lines is similar enough, it's the same line before the edit, and
  the search goes on from there.
- If nothing was replaced, or nothing is similar, the line started here.

Similarity is the share of letter pairs two lines have in common, ignoring spacing and quote
style. Commits that only changed those, or a trailing comma, are left out. It's a judgement call, so a line that was completely rewritten counts as new. At most
20 changes are shown.

## `--deleted`

1. **Find candidates.** `git log -S` lists commits that changed how often the code appears.
2. **Compare each commit's whole diff**, ignoring spacing, quote style and separators. If the
   code was removed more often than it was added, the commit removed it. Otherwise it only
   moved or was reformatted.
3. **Say what happened.** If the commit put a similar line in its place, the line was changed.
   Otherwise it was deleted.

Review comments are matched against the old side of the diff, where removed lines are. It
reads at most 200 commits and shows at most 5 removals. Code removed while resolving a merge
conflict isn't found, because `git log` doesn't look inside merge commits.

## Caching

PR data is stored in `.git/blamewhy/`, which git never tracks. It uses SQLite when
`better-sqlite3` is installed, and a JSON file otherwise.

| Data | Kept for |
|---|---|
| Merged or closed PRs | Indefinitely (`--no-cache` skips the cache) |
| Open PRs | 5 minutes |
| "No PR found" results | 5 minutes |

## When GitHub fails

The commit doesn't depend on GitHub, so it's always shown, with a warning about what went
wrong. If GitHub is unreachable, the rest of a line range doesn't retry it.

## Adding another host

GitHub sits behind the `Forge` interface in
[`src/forge/types.ts`](../src/forge/types.ts). Supporting GitLab means implementing its two
methods and choosing that implementation in [`src/cli/index.ts`](../src/cli/index.ts).
