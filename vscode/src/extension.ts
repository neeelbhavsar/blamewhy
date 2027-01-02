import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import { distinct, renderDiff, renderExplanation, renderHistory } from "../../src/cli/render.js";
import type { LineExplanation } from "../../src/core/explain.js";
import { resolveCredential } from "../../src/forge/auth.js";
import { hoverMarkdown } from "./hover.js";
import { savedLine } from "./lines.js";
import { Service, type Result } from "./service.js";

const SCHEME = "blamewhy";
const GITHUB_SCOPES = ["repo"];
const MAX_LINES = 200;
const HOVER_DELAY_MS = 250;
const KEEP_MS = 5 * 60_000;
/** Lines without a PR may gain one soon: a commit, a push, a sign-in. */
const KEEP_INCOMPLETE_MS = 15_000;
const WIDTH = 90;

interface Remembered {
  until: number;
  result: Promise<Result<LineExplanation[]>>;
}

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("blamewhy");
  const hovers = new Map<string, Remembered>();
  const pages = new Map<string, string>();
  let token: { value: string; until: number } | null = null;

  const service = new Service(async () => {
    if (token && token.until > Date.now()) return token.value;
    const value =
      (await resolveCredential("github.com"))?.token ??
      (await vscode.authentication.getSession("github", GITHUB_SCOPES, { silent: true }))
        ?.accessToken;
    token = value ? { value, until: Date.now() + KEEP_MS } : null;
    return value ?? null;
  });
  const forget = (): void => {
    token = null;
    hovers.clear();
  };

  /** One line for a hover, remembered because the mouse keeps coming back. */
  const lookUp = async (file: string, line: number): Promise<Result<LineExplanation[]>> => {
    const { mtimeMs } = await fs.stat(file);
    const key = `${file}\0${mtimeMs}\0${line}`;
    const known = hovers.get(key);
    if (known && known.until > Date.now()) return known.result;

    if (hovers.size > 500) hovers.clear();
    const entry: Remembered = { until: Infinity, result: service.lines(file, [line]) };
    hovers.set(key, entry);
    entry.result.then(
      ({ value }) => {
        entry.until = Date.now() + (value[0]?.pull ? KEEP_MS : KEEP_INCOMPLETE_MS);
      },
      () => {
        // Untracked file, or not a repository. Don't run git again right away.
        entry.until = Date.now() + KEEP_INCOMPLETE_MS;
      },
    );
    return entry.result;
  };

  /** One-based line numbers on disk for zero-based editor lines; unsaved ones drop out. */
  const onDisk = async (doc: vscode.TextDocument, lines: number[]): Promise<number[]> => {
    if (!doc.isDirty) return lines.map((line) => line + 1);
    const split = (text: string): string[] => text.split(/\r?\n/);
    const saved = split((await fs.readFile(doc.uri.fsPath, "utf8")).replace(/^\uFEFF/, ""));
    const current = split(doc.getText());
    return lines.flatMap((line) => {
      const at = savedLine(saved, current, line);
      return at === null ? [] : [at + 1];
    });
  };

  /** Show plain text in a read-only tab beside the code. */
  const show = async (title: string, text: string): Promise<void> => {
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${title}.txt`, query: `${Date.now()}` });
    pages.set(uri.toString(), text);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
      viewColumn: vscode.ViewColumn.Beside,
      preview: true,
      preserveFocus: true,
    });
  };

  const run = async (title: string, work: () => Promise<void>): Promise<void> => {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `blamewhy: ${title}` },
        work,
      );
    } catch (err) {
      const { message } = err as Error;
      log.appendLine(message);
      void vscode.window.showErrorMessage(`blamewhy: ${message}`);
    }
  };

  const signInHint = (needed: boolean): string =>
    needed ? '\n  ! Run "blamewhy: Sign In to GitHub" to see pull requests and comments\n' : "";

  /** The lines a command is about: a hover link's line, or the selection. */
  const locate = async (
    target: unknown,
  ): Promise<{ doc: vscode.TextDocument; first: number; last: number } | null> => {
    const at = parseTarget(target);
    const editor = vscode.window.activeTextEditor;
    const doc = at ? await vscode.workspace.openTextDocument(at.file) : editor?.document;
    if (!doc || doc.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("blamewhy: open a file first.");
      return null;
    }
    return {
      doc,
      first: at?.line ?? editor!.selection.start.line,
      last: at?.line ?? editor!.selection.end.line,
    };
  };

  const showLine = async (target?: unknown): Promise<void> => {
    const found = await locate(target);
    if (!found) return;
    const { doc, first, last } = found;
    if (last - first >= MAX_LINES) {
      void vscode.window.showInformationMessage(`blamewhy: select at most ${MAX_LINES} lines.`);
      return;
    }

    await run("finding out why", async () => {
      const wanted = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      const lines = await onDisk(doc, wanted);
      if (lines.length === 0) throw new Error("these lines are not saved yet, so git can't see them");
      const { value, needsSignIn } = await service.lines(doc.uri.fsPath, lines);
      const text = distinct(value)
        .map((exp) => renderExplanation(exp, { color: false, unicode: true, width: WIDTH }))
        .join("\n");
      const label = first === last ? `line ${first + 1}` : `lines ${first + 1}-${last + 1}`;
      await show(`Why ${path.basename(doc.uri.fsPath)} ${label}`, text + signInHint(needsSignIn));
    });
  };

  /** History follows one line, so a selection means its first. */
  const showHistory = async (target?: unknown): Promise<void> => {
    const found = await locate(target);
    if (!found) return;
    const { doc, first } = found;

    await run("looking for earlier changes", async () => {
      const [line] = await onDisk(doc, [first]);
      if (line === undefined) throw new Error("this line is not saved yet, so git can't see it");
      const { value, needsSignIn } = await service.history(doc.uri.fsPath, line);
      const name = path.basename(doc.uri.fsPath);
      await show(
        `History of ${name} line ${first + 1}`,
        renderHistory(`${name}:${first + 1}`, value, { color: false, width: WIDTH }) +
          (value.more ? "\n  ! older changes are not shown\n" : "") +
          signInHint(needsSignIn),
      );
    });
  };

  const showDiff = async (against?: string): Promise<void> => {
    const doc = vscode.window.activeTextEditor?.document;
    const folder =
      doc?.uri.scheme === "file"
        ? path.dirname(doc.uri.fsPath)
        : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) {
      void vscode.window.showInformationMessage("blamewhy: open a folder first.");
      return;
    }
    await run("looking up the lines you changed", async () => {
      const { value, needsSignIn } = await service.diff(folder, against);
      const unsaved = vscode.workspace.textDocuments.some(
        (d) => d.isDirty && d.uri.scheme === "file",
      );
      const notes = [
        value.omittedLines > 0 && `large change: ${value.omittedLines} more lines not looked up`,
        unsaved && "unsaved changes are not included",
      ].filter((note) => note !== false);
      await show(
        against ? `Why these lines were there, since ${against.replace(/\W+/g, "-")}` : "Why these lines were there",
        renderDiff(value, { color: false, width: WIDTH }) +
          notes.map((note) => `\n  ! ${note}\n`).join("") +
          signInHint(needsSignIn),
      );
    });
  };

  const commandLink = (command: string, ...args: unknown[]): string =>
    `command:${command}?${encodeURIComponent(JSON.stringify(args))}`;

  const hoverProvider: vscode.HoverProvider = {
    async provideHover(doc, position, cancel) {
      const enabled = vscode.workspace.getConfiguration("blamewhy", doc).get("hover.enabled", true);
      if (!enabled || doc.lineAt(position.line).isEmptyOrWhitespace) return undefined;
      // Skip lines the mouse is only passing over.
      await new Promise((resolve) => setTimeout(resolve, HOVER_DELAY_MS));
      if (cancel.isCancellationRequested) return undefined;

      try {
        const [line] = await onDisk(doc, [position.line]);
        if (line === undefined) return undefined;
        const { value, needsSignIn } = await lookUp(doc.uri.fsPath, line);
        const target = { file: doc.uri.fsPath, line: position.line };
        const text = hoverMarkdown(value[0]!, {
          detailsLink: commandLink("blamewhy.showLine", target),
          historyLink: commandLink("blamewhy.showHistory", target),
          ...(needsSignIn ? { signInLink: commandLink("blamewhy.signIn") } : {}),
        });
        if (!text) return undefined;
        const markdown = new vscode.MarkdownString(text);
        markdown.isTrusted = {
          enabledCommands: ["blamewhy.showLine", "blamewhy.showHistory", "blamewhy.signIn"],
        };
        return new vscode.Hover(markdown);
      } catch (err) {
        // Most often a file git doesn't track. A hover is no place for errors.
        log.appendLine(`${doc.uri.fsPath}: ${(err as Error).message}`);
        return undefined;
      }
    },
  };

  context.subscriptions.push(
    log,
    vscode.languages.registerHoverProvider({ scheme: "file" }, hoverProvider),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: (uri) => pages.get(uri.toString()) ?? "",
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => pages.delete(doc.uri.toString())),
    vscode.authentication.onDidChangeSessions((e) => e.provider.id === "github" && forget()),
    vscode.commands.registerCommand("blamewhy.showLine", showLine),
    vscode.commands.registerCommand("blamewhy.showHistory", showHistory),
    vscode.commands.registerCommand("blamewhy.diff", () => showDiff()),
    vscode.commands.registerCommand("blamewhy.diffBranch", async () => {
      const branch = await vscode.window.showInputBox({
        title: "Explain changes since a branch",
        prompt: "Branch or commit to compare with",
        value: "main",
      });
      if (branch?.trim()) await showDiff(branch.trim());
    }),
    vscode.commands.registerCommand("blamewhy.signIn", async () => {
      await vscode.authentication.getSession("github", GITHUB_SCOPES, { createIfNone: true });
      forget();
    }),
  );
}

/** The argument our own hover links pass. Menus pass a Uri, which is ignored. */
function parseTarget(value: unknown): { file: string; line: number } | null {
  const { file, line } = (value ?? {}) as { file?: unknown; line?: unknown };
  return typeof file === "string" && Number.isInteger(line) && (line as number) >= 0
    ? { file, line: line as number }
    : null;
}
