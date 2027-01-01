import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCredential, withoutTokens } from "../../src/forge/auth.js";

describe("resolveCredential", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-auth-"));
    vi.stubEnv("PATH", dir); // no gh
    vi.stubEnv("XDG_CONFIG_HOME", dir);
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses the environment variables for github.com", async () => {
    vi.stubEnv("GH_TOKEN", "b");
    expect(await resolveCredential("github.com")).toEqual({ token: "b", source: "GH_TOKEN" });
    vi.stubEnv("GITHUB_TOKEN", "a");
    expect(await resolveCredential("GitHub.com")).toEqual({ token: "a", source: "GITHUB_TOKEN" });
  });

  it.each(["evil-github.com", "github.com.evil.test", "github.com:8443", "github.acme.com"])(
    "never sends them to %s",
    async (host) => {
      vi.stubEnv("GITHUB_TOKEN", "a");
      vi.stubEnv("GH_TOKEN", "b");
      expect(await resolveCredential(host)).toBeNull();
    },
  );

  it("still uses a config entry that names the host", async () => {
    fs.mkdirSync(path.join(dir, "blamewhy"));
    fs.writeFileSync(
      path.join(dir, "blamewhy", "config.json"),
      JSON.stringify({ tokens: { "github.acme.com": "c" } }),
    );
    expect(await resolveCredential("github.acme.com")).toEqual({ token: "c", source: "config-file" });
  });
});

describe("withoutTokens", () => {
  it("drops every GitHub token and nothing else", () => {
    expect(
      withoutTokens({ PATH: "p", GITHUB_TOKEN: "1", Gh_Token: "2", GH_ENTERPRISE_TOKEN: "3", GITHUB_ENTERPRISE_TOKEN: "4" }),
    ).toEqual({ PATH: "p" });
  });
});
