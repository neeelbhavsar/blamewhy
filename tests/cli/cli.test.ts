import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.js";
import { isEntryPoint } from "../../src/cli/index.js";
import { openCommand } from "../../src/cli/open.js";

describe("parseArgs", () => {
  it("reads numeric options", () => {
    expect(parseArgs(["a.ts:1", "--depth", "0", "--proximity", "12"])).toMatchObject({
      depth: 0,
      proximity: 12,
    });
  });

  it.each([["abc"], ["-1"], ["1.5"], [""], [undefined]])("rejects --depth %s", (value) => {
    const argv = ["a.ts:1", "--depth", ...(value === undefined ? [] : [value])];
    expect(() => parseArgs(argv)).toThrow(/--depth needs a whole number/);
  });

  it("reads the diff command and its optional base", () => {
    expect(parseArgs(["diff"])).toMatchObject({ diff: true, base: undefined, target: null });
    expect(parseArgs(["diff", "main", "--json"])).toMatchObject({ diff: true, base: "main" });
    expect(parseArgs(["diff.ts:3"])).toMatchObject({ diff: false, target: "diff.ts:3" });
    expect(() => parseArgs(["diff", "a", "b"])).toThrow(/one branch or commit/);
    expect(() => parseArgs(["diff", "--rev", "HEAD"])).toThrow(/does not take --rev/);
    expect(() => parseArgs(["diff", "--open"])).toThrow(/--open works on a line/);
  });

  it("rejects options that make no sense with --history", () => {
    expect(parseArgs(["a.ts:1", "--history"])).toMatchObject({ history: true });
    expect(() => parseArgs(["diff", "--history"])).toThrow(/works on a line/);
    expect(() => parseArgs(["a.ts:1", "--history", "--open"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["a.ts:1", "--history", "--brief"])).toThrow(/already brief/);
  });

  it("reads --deleted, even for code that looks like an option", () => {
    expect(parseArgs(["--deleted", " retry( ", "src"])).toMatchObject({ deleted: "retry(", target: "src" });
    expect(parseArgs(["--deleted", "--force"])).toMatchObject({ deleted: "--force" });
    for (const bad of [[], [" "], [";"], ["a\nb"]]) {
      expect(() => parseArgs(["--deleted", ...bad])).toThrow(/needs one line of code/);
    }
    expect(() => parseArgs(["--deleted", "x", "a.ts:3"])).toThrow(/without a line number/);
    expect(() => parseArgs(["diff", "--deleted", "x"])).toThrow(/with diff/);
    expect(() => parseArgs(["--deleted", "x", "--history"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--deleted", "x", "--open"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--deleted", "x", "--brief"])).toThrow(/already brief/);
  });

  it("rejects a missing --rev and contradictory output modes", () => {
    expect(() => parseArgs(["a.ts:1", "--rev"])).toThrow(/--rev needs/);
    expect(() => parseArgs(["a.ts:1", "--rev", "--json"])).toThrow(/--rev needs/);
    expect(() => parseArgs(["a.ts:1", "--json", "--brief"])).toThrow(/cannot be combined/);
  });
});

describe("openCommand", () => {
  const url = "https://github.com/acme/web/pull/412";

  it("picks the opener for each platform", () => {
    expect(openCommand(url, "win32")).toEqual(["rundll32", ["url.dll,FileProtocolHandler", url]]);
    expect(openCommand(url, "darwin")).toEqual(["open", [url]]);
    expect(openCommand(url, "linux")).toEqual(["xdg-open", [url]]);
  });

  it("refuses anything but a web address", () => {
    expect(() => openCommand("file:///C:/Windows/System32/calc.exe", "win32")).toThrow(/web address/);
    expect(() => openCommand("calc.exe", "win32")).toThrow();
  });
});

describe("isEntryPoint", () => {
  let dir: string;
  let script: string;
  let moduleUrl: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-cli-"));
    fs.mkdirSync(path.join(dir, "real"));
    script = path.join(dir, "real", "cli.js");
    fs.writeFileSync(script, "");
    fs.writeFileSync(path.join(dir, "real", "other.js"), "");
    // "junction" needs no admin rights on Windows and is ignored elsewhere.
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "linked"), "junction");
    moduleUrl = pathToFileURL(fs.realpathSync.native(script)).href;
  });

  afterAll(() => {
    fs.unlinkSync(path.join(dir, "linked"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recognises a direct run", () => {
    expect(isEntryPoint(script, moduleUrl)).toBe(true);
  });

  it("recognises a run through a link, as npm link and npx do", () => {
    expect(isEntryPoint(path.join(dir, "linked", "cli.js"), moduleUrl)).toBe(true);
  });

  it("is false when another script imports the module", () => {
    expect(isEntryPoint(path.join(dir, "real", "other.js"), moduleUrl)).toBe(false);
    expect(isEntryPoint(undefined, moduleUrl)).toBe(false);
  });
});
