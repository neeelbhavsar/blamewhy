import path from "node:path";
import { openCache } from "../../src/core/cache.js";
import { diffBase, explainDiff, type DiffExplanation } from "../../src/core/diff.js";
import { explainLines, type ExplainContext, type LineExplanation } from "../../src/core/explain.js";
import { explainHistory, type LineHistory } from "../../src/core/history.js";
import { GitHubForge } from "../../src/forge/github.js";
import { getRemote, repoContext, toRepoRelative } from "../../src/git/git.js";

export interface Result<T> {
  value: T;
  /** The repository is on GitHub, but there is no token to ask it with. */
  needsSignIn: boolean;
}

/** blamewhy's core, set up for one repository at a time. Knows nothing of VS Code. */
export class Service {
  constructor(private readonly getToken: () => Promise<string | null>) {}

  /** Explain one-based lines of a file on disk. */
  async lines(file: string, lines: number[]): Promise<Result<LineExplanation[]>> {
    return this.inRepo(path.dirname(file), (root, ctx) =>
      explainLines(root, toRepoRelative(root, file), lines, ctx),
    );
  }

  /** Every meaningful change to a one-based line of a file on disk. */
  async history(file: string, line: number): Promise<Result<LineHistory>> {
    return this.inRepo(path.dirname(file), async (root, ctx) => {
      const history = await explainHistory(root, toRepoRelative(root, file), line, ctx);
      if (ctx.forgeDown) {
        // When GitHub is unreachable, say so once rather than under every change.
        const { message } = ctx.forgeDown;
        for (const { explanation } of history.changes.slice(1)) {
          explanation.warnings = explanation.warnings.filter((w) => !w.endsWith(message));
        }
      }
      return history;
    });
  }

  /** Explain uncommitted changes, or everything since leaving `against`. */
  async diff(folder: string, against?: string): Promise<Result<DiffExplanation>> {
    return this.inRepo(folder, async (root, ctx) => {
      const base = await diffBase(root, against);
      if (!base) {
        throw new Error(
          against
            ? `"${against}" is not a branch or commit that shares history with yours`
            : "this repository has no commits yet",
        );
      }
      return explainDiff(root, base, ctx);
    });
  }

  private async inRepo<T>(
    folder: string,
    work: (root: string, ctx: ExplainContext) => Promise<T>,
  ): Promise<Result<T>> {
    const { root, gitDir } = await repoContext(folder);
    const remote = await getRemote(root);
    // Hovering sends requests by itself, so only ever send a token to github.com.
    const onGitHub = remote !== null && /^(www\.)?github\.com$/i.test(remote.host);
    const token = onGitHub ? await this.getToken() : null;

    const cache = openCache(gitDir);
    const ctx: ExplainContext = {
      forge: token ? new GitHubForge({ token }) : null,
      repo: token ? remote : null,
      cache,
    };
    try {
      return { value: await work(root, ctx), needsSignIn: onGitHub && !token };
    } finally {
      try {
        cache.close();
      } catch {
        // Another blamewhy may hold the file. Losing a cache write is harmless.
      }
    }
  }
}
