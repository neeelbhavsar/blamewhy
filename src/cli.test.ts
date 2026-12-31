import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isEntryPoint } from "./cli.js";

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
