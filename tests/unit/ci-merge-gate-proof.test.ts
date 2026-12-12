import { describe, expect, it } from "vitest";

describe("CI merge-gate proof", () => {
  it("fails on purpose so the required unit gate reports failure", () => {
    expect(true).toBe(false);
  });
});
