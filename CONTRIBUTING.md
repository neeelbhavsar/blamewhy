# Contributing to blamewhy

Thanks for helping! You need Node.js 18 or later, and git.

## Set up

```bash
git clone https://github.com/neeelbhavsar/blamewhy.git
cd blamewhy
npm install
npm test
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev -- <file>:<line>` | Run from source, without building |
| `npm test` | Run all tests |
| `npm run test:watch` | Re-run tests as you edit |
| `npm run typecheck` | Check types in the source and tests |
| `npm run build` | Build into `dist/` |

The tests create small temporary git repositories and use fake GitHub responses, so you
don't need a token or a network connection.

## Where things go

| Folder | Put here |
|---|---|
| `src/cli/` | Options, printing, anything about the terminal |
| `src/core/` | Logic that doesn't print anything |
| `src/git/` | Running git and reading its output |
| `src/forge/` | GitHub and other hosts |
| `vscode/` | The VS Code extension, which reuses `src/` |
| `tests/` | Tests, in the folder matching the source |

[How blamewhy works](docs/how-it-works.md) explains the design.

To use your local copy as the `blamewhy` command, run `npm run build` and `npm link`.

## VS Code extension

It has its own `package.json`. Run `npm install` in `vscode/`, then:

| Command | What it does |
|---|---|
| `npm run typecheck` | Check types |
| `npm run test:editor` | Run tests inside a real VS Code. A window opens briefly |
| `npm run package` | Build a `.vsix` file you can install |

`test:editor` downloads a copy of VS Code, unless `VSCODE_PATH` points to one.

## Pull requests

1. Create a branch from `main`.
2. Add a test for your change.
3. Run `npm run typecheck` and `npm test`.
4. Open a pull request that says what changed and **why**. This project depends on good PR
   descriptions!

## Releasing

For maintainers. To release the command-line tool:

1. In a pull request, run `npm version <new version> --no-git-tag-version`, then merge it.
2. Publish a GitHub release from `main`, with the tag `v<new version>`.

[`publish.yml`](.github/workflows/publish.yml) then tests the package and publishes it to
npm. It stops if the tag doesn't match `package.json` or isn't on `main`, and it ignores
pre-releases.

The VS Code extension has its own version and is uploaded by hand: run `npm run package` in
`vscode/`, then upload the `.vsix` file to the
[Marketplace](https://marketplace.visualstudio.com/manage).
