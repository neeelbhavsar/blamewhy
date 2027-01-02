// Runs suite.cjs inside a real VS Code. Set VSCODE_PATH to use an installed
// copy; otherwise one is downloaded to .vscode-test/.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runTests } from "@vscode/test-electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-vscode-"));
const repo = path.join(temp, "repo");
fs.mkdirSync(repo);
const git = (...args) => execFileSync("git", args, { cwd: repo });
git("init", "-q", "-b", "main");
git("config", "user.email", "fixture@example.com");
git("config", "user.name", "Fixture");
git("config", "core.autocrlf", "false");
fs.writeFileSync(path.join(repo, "pay.js"), "const url = 1;\nconst limit = 10;\nsend(url);\n");
git("add", "-A");
git("commit", "-q", "-m", "feat: send payments");
fs.writeFileSync(path.join(repo, "pay.js"), "const url = 1;\nconst limit = 3;\nsend(url);\n");
git("add", "-A");
git("commit", "-q", "-m", "fix: cap retries", "-m", "Stripe bans clients that retry more.");

delete process.env.ELECTRON_RUN_AS_NODE; // set in VS Code's own terminals
try {
  await runTests({
    ...(process.env.VSCODE_PATH ? { vscodeExecutablePath: process.env.VSCODE_PATH } : {}),
    extensionDevelopmentPath: path.dirname(here),
    extensionTestsPath: process.env.SUITE ?? path.join(here, "suite.cjs"),
    extensionTestsEnv: { BLAMEWHY_REPO: process.env.REPO ?? repo },
    launchArgs: [
      process.env.REPO ?? repo,
      "--disable-extensions",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      `--user-data-dir=${path.join(temp, "user")}`,
      `--extensions-dir=${path.join(temp, "ext")}`,
    ],
  });
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
