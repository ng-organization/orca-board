import { describe, expect, it } from "vitest";
import { createWorktreeReapGate } from "./work-group-gc-sweep.ts";

describe("巡检清扫：工作目录冷却门", () => {
  it("记下「不能收」后在间隔内歇着，过了间隔再判", () => {
    let now = 10_000;
    const gate = createWorktreeReapGate({ gapSeconds: 60, nowMs: () => now });
    expect(gate.isCoolingDown("a")).toBe(false);
    gate.recordSkip("a");
    now += 59_000;
    expect(gate.isCoolingDown("a")).toBe(true);
    expect(gate.isCoolingDown("b")).toBe(false);
    now += 1_000;
    expect(gate.isCoolingDown("a")).toBe(false);
  });

  it("间隔填 0 就从不歇", () => {
    const gate = createWorktreeReapGate({ gapSeconds: 0, nowMs: () => 5_000 });
    gate.recordSkip("a");
    expect(gate.isCoolingDown("a")).toBe(false);
  });
});
