import { describe, expect, it } from "vitest";
import { savedLine } from "../../vscode/src/lines.js";

describe("savedLine", () => {
  const saved = ["a", "b", "c", "d"];

  it("keeps lines above an edit and shifts lines below it", () => {
    const current = ["a", "b", "new", "new", "c", "d"];
    expect([0, 1, 2, 3, 4, 5].map((l) => savedLine(saved, current, l))).toEqual([0, 1, null, null, 2, 3]);
  });

  it("handles deletions and rewritten lines", () => {
    expect([0, 1].map((l) => savedLine(saved, ["a", "d"], l))).toEqual([0, 3]);
    expect([1, 2].map((l) => savedLine(saved, ["a", "B", "c", "d"], l))).toEqual([null, 2]);
  });

  it("does not count repeated lines twice", () => {
    expect([0, 1, 2].map((l) => savedLine(["x", "x"], ["x", "x", "x"], l))).toEqual([0, 1, null]);
  });
});
