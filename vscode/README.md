# blamewhy for VS Code

**`git blame` tells you who. blamewhy tells you why.**

Hover over a line of code to see the commit that really wrote it, its pull request, the
linked issue, and what reviewers said about that line.

![Hovering over a line in VS Code shows its commit, pull request, issue and review comment, with the full details open beside the code](https://raw.githubusercontent.com/neeelbhavsar/blamewhy/main/docs/assets/vscode-demo.png)

*Illustration with made-up data.*

## Features

- **Hover over a line** to see why it's there. Commits that only changed formatting are
  skipped.
- **Right-click → Why Is This Line Here?** opens the full details beside your code. Select
  several lines to ask about all of them.
- **Right-click → Show Line History** lists every meaningful change to the line, newest
  first, with the pull request behind each one.
- **Explain My Uncommitted Changes** shows why the lines you're editing or deleting were
  there, before you commit.
- **Explain Changes Since a Branch...** does the same for your whole branch.

Open the Command Palette (`Ctrl+Shift+P`, or `Cmd+Shift+P` on a Mac) and type `blamewhy` to
see every command.

## What you need

- [git](https://git-scm.com)
- A GitHub login, to see pull requests, issues and comments. Without one you still get the
  commit and its message.

If you use the [GitHub CLI](https://cli.github.com), or have set `GITHUB_TOKEN`, it just
works. Otherwise run **blamewhy: Sign In to GitHub**. VS Code will ask for the `repo`
permission, which GitHub requires for reading private repositories. blamewhy only reads.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `blamewhy.hover.enabled` | `true` | Show why a line is there when you hover over it |

## Privacy

blamewhy has no server, no tracking and no AI. It runs git on your computer and sends
requests only to GitHub: commit IDs and titles, to find the pull request. Results are cached
inside the repository's `.git` folder.

## Limits

- Works with repositories on github.com. Elsewhere you get the commit only.
- Lines you haven't saved yet have no history to show.
- It stays off in folders you haven't marked as trusted.

## Also on the command line

```bash
npm install -g @blamewhy/cli
blamewhy src/payments.ts:142
```

[Source code and issues](https://github.com/neeelbhavsar/blamewhy)
