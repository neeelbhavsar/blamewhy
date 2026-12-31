import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { git } from "../../src/git/git.js";
import { classifyNoise } from "../../src/core/noise.js";
import { resolveLine, resolveLines } from "../../src/core/resolve.js";

/**
 * A fixture repo with the exact history that makes naive blame useless: a real
 * fix, buried under a repo-wide prettier sweep.
 */
let root: string;

const FILE = "src/payments.ts";

const ORIGINAL = `export async function handleWebhook(event) {
  const result = await stripe.webhooks.handle(event)
  return result
}
`;

/** commit B: the change we actually want blamewhy to find. */
const FIXED = `export async function handleWebhook(event) {
  const result = await retry(() => stripe.webhooks.handle(event), { attempts: 3 })
  return result
}
`;

/** commit C: prettier — single quotes, semicolons, re-wrapped long line. */
const FORMATTED = `export async function handleWebhook(event) {
  const result = await retry(
    () => stripe.webhooks.handle(event),
    { attempts: 3 },
  );

  return result;
}
`;

async function write(file: string, content: string): Promise<void> {
  const abs = path.join(root, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function commit(message: string): Promise<string> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", message]);
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

/** Line number of the retry call in the working tree. */
function lineOf(needle: string): number {
  const lines = fs.readFileSync(path.join(root, FILE), "utf8").split("\n");
  const index = lines.findIndex((l) => l.includes(needle));
  if (index === -1) throw new Error(`fixture line not found: ${needle}`);
  return index + 1;
}

let realSha: string;
let prettierSha: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blamewhy-fixture-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "commit.gpgsign", "false"]);

  await write(FILE, ORIGINAL);
  await write("src/other.ts", "export const a = 1\n");
  await commit("feat: handle stripe webhooks");

  await write(FILE, FIXED);
  realSha = await commit("fix: retry Stripe webhook on 5xx");

  // A repo-wide sweep: this file re-wrapped, plus several unrelated files.
  await write(FILE, FORMATTED);
  for (let i = 0; i < 5; i++) await write(`src/noise${i}.ts`, `export const n${i} = 1;\n`);
  await write("src/other.ts", "export const a = 1;\n");
  prettierSha = await commit("chore: apply prettier across repo");
}, 60_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("noise detection", () => {
  it("classifies the prettier sweep as noise for this file", async () => {
    const verdict = await classifyNoise(root, prettierSha, FILE);
    expect(verdict.noise).toBe(true);
    expect(verdict.kind).toBe("reflow");
    expect(verdict.messageSignal).toBe(true);
    expect(verdict.filesTouched).toBeGreaterThan(3);
  });

  it("does not classify the real fix as noise", async () => {
    const verdict = await classifyNoise(root, realSha, FILE);
    expect(verdict.noise).toBe(false);
  });
});

describe("resolveLine", () => {
  it("walks past the prettier commit to the commit that wrote the line", async () => {
    const result = await resolveLine(root, FILE, lineOf("stripe.webhooks.handle"));

    expect(result.commit.sha).toBe(realSha);
    expect(result.commit.summary).toBe("fix: retry Stripe webhook on 5xx");
    expect(result.commit.status).toBe("authored");

    // The chain shows its work: the skipped sweep, then the real commit.
    expect(result.chain.map((s) => s.status)).toEqual(["skipped", "authored"]);
    expect(result.chain[0]?.sha).toBe(prettierSha);
    expect(result.chain[0]?.reason).toBe("reflow/quote-only");
    expect(result.truncated).toBe(false);
  }, 30_000);

  it("reports the raw blame commit with --no-walk", async () => {
    const result = await resolveLine(root, FILE, lineOf("stripe.webhooks.handle"), {
      noWalk: true,
    });
    expect(result.commit.sha).toBe(prettierSha);
    expect(result.chain).toHaveLength(1);
  }, 30_000);

  it("stops at the real commit and does not keep walking", async () => {
    const result = await resolveLine(root, FILE, lineOf("stripe.webhooks.handle"), {
      maxDepth: 10,
    });
    expect(result.chain.filter((s) => s.status === "skipped")).toHaveLength(1);
  }, 30_000);
});

describe("resolveLines", () => {
  it("gives every line the answer it would get on its own, in order", async () => {
    const total = fs.readFileSync(path.join(root, FILE), "utf8").trimEnd().split("\n").length;
    const lines = Array.from({ length: total }, (_, i) => total - i);
    const together = await resolveLines(root, FILE, lines);
    const alone = await Promise.all(lines.map((line) => resolveLine(root, FILE, line)));
    expect(together).toEqual(alone);
    expect(together.map((r) => r.chain[0]!.line)).toEqual(lines);
  }, 60_000);

  it("fails clearly when a line is past the end of the file", async () => {
    await expect(resolveLines(root, FILE, [1, 9999])).rejects.toThrow(/9999|has only/);
  }, 30_000);
});
