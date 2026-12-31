import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface Credential {
  token: string;
  source: "gh-cli" | "GITHUB_TOKEN" | "GH_TOKEN" | "config-file";
}

export function configDir(): string {
  const base =
    process.env.XDG_CONFIG_HOME ??
    (process.platform === "win32"
      ? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
      : path.join(os.homedir(), ".config"));
  return path.join(base, "blamewhy");
}

export function configFile(): string {
  return path.join(configDir(), "config.json");
}

async function ghToken(host: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", host], {
      windowsHide: true,
      timeout: 10_000,
    });
    const token = stdout.trim();
    return token || null;
  } catch {
    return null;
  }
}

function fileToken(host: string): string | null {
  try {
    const raw = fs.readFileSync(configFile(), "utf8");
    const parsed = JSON.parse(raw) as { tokens?: Record<string, string> };
    return parsed.tokens?.[host] ?? null;
  } catch {
    return null;
  }
}

export function saveToken(host: string, token: string): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  let parsed: { tokens?: Record<string, string> } = {};
  try {
    parsed = JSON.parse(fs.readFileSync(configFile(), "utf8")) as typeof parsed;
  } catch {
    // fresh file
  }
  parsed.tokens = { ...parsed.tokens, [host]: token };
  fs.writeFileSync(configFile(), JSON.stringify(parsed, null, 2), { mode: 0o600 });
}

/**
 * Zero-config auth: borrow the GitHub CLI's token if it is installed and
 * logged in, then fall back to the usual environment variables, then to our
 * own config file.
 */
export async function resolveCredential(host: string): Promise<Credential | null> {
  const fromGh = await ghToken(host);
  if (fromGh) return { token: fromGh, source: "gh-cli" };
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, source: "GITHUB_TOKEN" };
  if (process.env.GH_TOKEN) return { token: process.env.GH_TOKEN, source: "GH_TOKEN" };
  const fromFile = fileToken(host);
  if (fromFile) return { token: fromFile, source: "config-file" };
  return null;
}
