<div align="center">

# blamewhy

**`git blame` tells you who. `blamewhy` tells you why.**

Point it at a line of code. Get the commit that really wrote it, the pull request,<br>
the linked issue, and what reviewers said about that line.<br>
In your terminal or in VS Code.

[![VS Code extension](docs/assets/badge-vscode.svg)](https://marketplace.visualstudio.com/items?itemName=blamewhy.blamewhy)
[![Tests: Linux, macOS and Windows](docs/assets/badge-tests.svg)](https://github.com/neeelbhavsar/blamewhy/actions)
[![License: MIT](docs/assets/badge-license.svg)](LICENSE)
[![Node.js 18 or later](docs/assets/badge-node.svg)](https://nodejs.org)

[Quick start](#quick-start) · [VS Code](#vs-code-extension) · [Usage](#usage) · [How it works](#how-it-works) · [Project structure](#project-structure) · [Contributing](CONTRIBUTING.md)

<img src="docs/assets/demo.svg" alt="Example output: blamewhy skips a prettier commit, then shows the real commit, pull request, linked issue and review comments" width="800">

<sub>Example output with made-up data.</sub>

</div>

## Why use it?

You find a strange line of code and want to know why it's there. `git blame` says
`chore: apply prettier across repo`. That doesn't help.

The real reason is usually in a pull request, a review comment or an issue.
`blamewhy` finds it for you:

| | `git blame` | `blamewhy` |
|---|:---:|:---:|
| Who last changed the line | ✅ | ✅ |
| Skips formatting commits automatically | ❌ | ✅ |
| Full commit message | ❌ | ✅ |
| Pull request and linked issues | ❌ | ✅ |
| Review comments on that line | ❌ | ✅ |

It only shows what people actually wrote. It uses no AI and never guesses at intent.

## Quick start

Prefer your editor? Go to [VS Code extension](#vs-code-extension).

You need [Node.js](https://nodejs.org) 18 or later, and git.

**1. Install**

```bash
npm install -g @blamewhy/cli
```

**2. Log in to GitHub** (optional, needed for pull requests and comments)

```bash
gh auth login
```

This uses the [GitHub CLI](https://cli.github.com). You can set `GITHUB_TOKEN` instead.

**3. Ask why.** Run it inside any git repository:

```bash
blamewhy src/payments.ts:142
```

To try it without installing, use `npx @blamewhy/cli src/payments.ts:142`.

> [!NOTE]
> The package is `@blamewhy/cli`. `blame-why` on npm is a different project.

## VS Code extension

**[Install it from the Marketplace](https://marketplace.visualstudio.com/items?itemName=blamewhy.blamewhy)**, or search for
`blamewhy` in the Extensions panel. You only need git, not the
command-line tool.

<img src="docs/assets/vscode-demo.png" alt="Hovering over a line in VS Code shows its commit, pull request, issue and review comment, with the full details open beside the code" width="800">

<sub>Illustration with made-up data.</sub>

- **Hover over a line** to see its commit, pull request, issue and review comment.
- **Right-click → Why Is This Line Here?** to open the full details beside your code.
- **Right-click → Show Line History** to see every meaningful change to the line.
- **Explain My Uncommitted Changes** to see why the lines you're changing were there.

To see pull requests, run **blamewhy: Sign In to GitHub** from the Command Palette. You can
skip this if you already use the GitHub CLI.

## Usage

```bash
blamewhy src/payments.ts:142             # one line
blamewhy src/payments.ts:140-160         # a range of lines
blamewhy src/payments.ts:142 --brief     # short view
blamewhy src/payments.ts:142 --history   # every change to the line
blamewhy --deleted "retry("              # when and why this code was removed
blamewhy src/payments.ts:142 --open      # also open the PR in your browser
blamewhy src/payments.ts:142 --json      # for scripts
```

### Check before you change

Editing or deleting code you didn't write? See why it was there first:

```bash
blamewhy diff            # your uncommitted changes
blamewhy diff main       # everything since your branch left main
```

```text
index.js:63
  - signal,
  4875dee  Support `AbortController` (#58)  Gyubong · 17 May 2022
  PR #58  Support `AbortController`  https://github.com/sindresorhus/p-map/pull/58
  #51  Support `AbortController`
  sindresorhus:
     The default value is moot.
```

It covers lines you edited or deleted. New lines and whitespace changes are left out.

### See how a line got here

`--history` shows every meaningful change to one line, newest first, with the pull request
behind each. Formatting commits are skipped, and moved or renamed code is followed.

```bash
blamewhy src/payments.ts:142 --history
```

```text
src/payments.ts:142  3 changes, newest first

Changed
  - await retry(handle, { attempts: 9 });
  + await retry(handle, { attempts: 3 });
  d4e5f6a  fix: cap webhook retries  Priya Shah · 14 Aug 2023
  PR #412  fix: cap webhook retries  https://github.com/acme/web/pull/412

Changed
  - await handle();
  + await retry(handle, { attempts: 9 });
  ...
```

<sub>Example output with made-up data.</sub>

### Find out why code was removed

`git blame` can only show lines that still exist. `--deleted` finds the commits that removed
some code, newest first, with the pull request behind each.

```bash
blamewhy --deleted "verifySignature("               # search the whole repository
blamewhy --deleted "verifySignature(" src/webhooks  # only this file or folder
```

```text
Deleted from src/webhooks/stripe.ts:31
  - verifySignature(request.headers, body);
  a1b2c3d  refactor: verify webhooks at the gateway  Priya Shah · 2 Nov 2023
  PR #437  Verify webhooks at the gateway  https://github.com/acme/web/pull/437
     Every webhook now passes through the gateway, which checks signatures.
```

<sub>Example output with made-up data.</sub>

The file can be gone too. Code that only moved or was reformatted isn't counted as removed.
Capital letters and spaces must match.

<details>
<summary><b>All options</b></summary>

| Option | What it does |
|---|---|
| `--brief` | Short view: commit, PR, issues and the first comment |
| `--history` | Every meaningful change to one line, newest first |
| `--deleted <code>` | The commits that removed this code, newest first |
| `--open` | Also open the pull request in your browser |
| `--json` | Machine-readable output |
| `--rev <rev>` | Look at this revision instead of the working tree |
| `--depth <n>` | How many formatting commits to skip (default 5) |
| `--proximity <n>` | How many lines away a review comment can be (default 5) |
| `--no-walk` | Don't skip formatting commits |
| `--no-cache` | Don't use the cache in `.git/blamewhy/` |
| `--no-color` | Turn off colours |
| `--verbose` | Log every GitHub request |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show the version |

</details>

<details>
<summary><b>Where it looks for a GitHub token</b></summary>

In this order:

1. `gh auth token` (GitHub CLI)
2. `$GITHUB_TOKEN`
3. `$GH_TOKEN`
4. `~/.config/blamewhy/config.json` (`%APPDATA%\blamewhy\config.json` on Windows)

`$GITHUB_TOKEN` and `$GH_TOKEN` are only used for github.com. For GitHub Enterprise, run
`gh auth login --hostname <your host>`.

Private repositories need a token that can read them.

With no token, or when GitHub can't be reached, you still get the commit and its full
message, plus a warning.

</details>

## How it works

```mermaid
flowchart TD
    A["blamewhy src/payments.ts:142"] --> B["git blame the line"]
    B --> C{"Formatting-only<br/>commit?"}
    C -- "Yes: go to the version before it" --> B
    C -- "No" --> D["The commit that wrote the line"]
    D --> E["Find its pull request on GitHub"]
    E --> F["Match review comments to the line"]
    F --> G["Show commit, PR, issues and comments"]
```

1. **Find the real commit.** If a commit only changed whitespace, wrapping, quotes or line
   order, `blamewhy` skips it and looks further back. Skipped commits are always listed,
   with the reason.
2. **Find the pull request.** It asks GitHub which PR contains that commit.
3. **Find the discussion.** It shows review comments left on the line or close to it. If
   there are none, it shows the PR description instead.

Merged PRs are cached inside `.git/`, so asking again is fast. For the details, read
[How blamewhy works](docs/how-it-works.md).

## Project structure

```text
blamewhy/
├── src/
│   ├── cli/          Command line: options, output, opening the browser
│   ├── core/         Main logic: skip noise, find the commit, match comments, cache
│   ├── git/          Runs git and reads blame output
│   ├── forge/        Talks to GitHub: login, API requests
│   └── index.ts      Public exports, for using blamewhy as a library
├── vscode/           VS Code extension, built on src/
├── tests/            Tests
├── docs/             How it works, in depth
└── .github/          CI: tests on Linux, macOS and Windows
```

New here? Start with [`src/core/explain.ts`](src/core/explain.ts). It connects all the steps.

## Limits

- **GitHub only** for now.
- **"Rebase and merge" PRs** may not be found by commit. `blamewhy` then searches by commit
  title and tells you the match is a guess.
- **Very large squashed PRs** make line matching less exact. You get a warning.

## Roadmap

- [ ] GitLab support

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
