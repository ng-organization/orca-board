import { describe, expect, it } from "vitest";
import {
  MAX_NO_VERSION_RELOADS,
  createEmptyReloadGuard,
  evaluateReloadGuard,
  markReloadGuardConnected,
  parseReloadGuard,
} from "./version-reload-guard.ts";

const PAGE_V1 = "contract-v1";
const PAGE_V2 = "contract-v2";

interface Step {
  readonly connected: boolean;
  readonly serverVersion: string | null;
}

const ALL_STEPS: readonly Step[] = [
  { connected: false, serverVersion: null },
  { connected: true, serverVersion: null },
  { connected: false, serverVersion: "v2" },
  { connected: true, serverVersion: "v2" },
  { connected: false, serverVersion: "v3" },
  { connected: true, serverVersion: "v3" },
];

function runSequence(
  initialRaw: string | null,
  pageVersion: string,
  steps: readonly Step[],
): {
  readonly totalReloads: number;
  readonly byVersion: { readonly none: number; readonly v2: number; readonly v3: number };
} {
  let guard = parseReloadGuard(initialRaw, pageVersion);
  let totalReloads = 0;
  let none = 0;
  let v2 = 0;
  let v3 = 0;
  for (const step of steps) {
    if (step.connected) {
      guard = markReloadGuardConnected(guard) ?? guard;
    }
    const decision = evaluateReloadGuard(guard, step.serverVersion);
    if (decision.kind === "allow") {
      totalReloads += 1;
      if (step.serverVersion === null) none += 1;
      else if (step.serverVersion === "v2") v2 += 1;
      else if (step.serverVersion === "v3") v3 += 1;
      guard = decision.nextGuard;
    }
  }
  return { totalReloads, byVersion: { none, v2, v3 } };
}

function enumerateSequences(length: number): readonly (readonly Step[])[] {
  let current: (readonly Step[])[] = [[]];
  for (let i = 0; i < length; i += 1) {
    const next: (readonly Step[])[] = [];
    for (const seq of current) {
      for (const step of ALL_STEPS) {
        next.push([...seq, step]);
      }
    }
    current = next;
  }
  return current;
}

describe("version-reload-guard", () => {
  it("真升级成功（页面自己的版本变了）以后旧记录整份作废，下次升级照常刷", () => {
    const oldExhausted = JSON.stringify({
      pageVersion: PAGE_V1,
      tried: ["v2", "v3"],
      noVersionReloads: MAX_NO_VERSION_RELOADS,
      connected: false,
    });
    const parsedOnNewPage = parseReloadGuard(oldExhausted, PAGE_V2);
    expect(parsedOnNewPage).toEqual(createEmptyReloadGuard(PAGE_V2));

    const first = evaluateReloadGuard(parsedOnNewPage, "v3");
    expect(first.kind).toBe("allow");
    if (first.kind !== "allow") throw new Error("expected allow");
    const connected = markReloadGuardConnected(first.nextGuard);
    expect(connected).not.toBeNull();
    const second = evaluateReloadGuard(connected ?? first.nextGuard, null);
    expect(second.kind).toBe("allow");
  });

  it("查到新版本时照常刷一次，不许因为改严了变成不刷", () => {
    const initial = createEmptyReloadGuard(PAGE_V1);
    const first = evaluateReloadGuard(initial, "v2");
    expect(first.kind).toBe("allow");
    if (first.kind !== "allow") throw new Error("expected allow");
    expect(first.nextGuard.tried).toEqual(["v2"]);

    const secondSame = evaluateReloadGuard(first.nextGuard, "v2");
    expect(secondSame.kind).toBe("block");

    const thirdNew = evaluateReloadGuard(first.nextGuard, "v3");
    expect(thirdNew.kind).toBe("allow");
    if (thirdNew.kind !== "allow") throw new Error("expected allow");
    expect(thirdNew.nextGuard.tried).toEqual(["v2", "v3"]);
  });

  it("走遍长度到 5 的全部次序（6^5=7776 种），页面版本不变时刷新总数不超过 4（v2/v3 各最多 1 次，查不到最多 2 次）", () => {
    let maxSeen = 0;
    const sequences = enumerateSequences(5);
    expect(sequences.length).toBe(7776);

    for (const seq of sequences) {
      const outcome = runSequence(null, PAGE_V1, seq);
      if (outcome.totalReloads > maxSeen) {
        maxSeen = outcome.totalReloads;
      }
      expect(outcome.byVersion.none).toBeLessThanOrEqual(MAX_NO_VERSION_RELOADS);
      expect(outcome.byVersion.v2).toBeLessThanOrEqual(1);
      expect(outcome.byVersion.v3).toBeLessThanOrEqual(1);
      expect(outcome.totalReloads).toBeLessThanOrEqual(4);
    }
    expect(maxSeen).toBe(4);
  });

  it("存的内容坏了时按已耗尽处理，查不到版本立刻停下，不反复刷新", () => {
    for (const corrupted of ["{broken", "{}", "", "   ", "{\"pageVersion\":123}", "connected:", "pending:"]) {
      const guard = parseReloadGuard(corrupted, PAGE_V1);
      expect(evaluateReloadGuard(guard, null).kind).toBe("block");
      const outcome = runSequence(corrupted, PAGE_V1, [
        { connected: true, serverVersion: null },
        { connected: true, serverVersion: null },
        { connected: false, serverVersion: null },
      ]);
      expect(outcome.totalReloads).toBe(0);
    }
  });

  it("老写法 connected:v2 视为已为 v2 刷过且已连上：再查到 v2 停下，查不到最多再刷一次，查到 v3 照常刷", () => {
    const guard = parseReloadGuard("connected:v2", PAGE_V1);
    expect(evaluateReloadGuard(guard, "v2").kind).toBe("block");

    const afterNullOnce = evaluateReloadGuard(guard, null);
    expect(afterNullOnce.kind).toBe("allow");
    if (afterNullOnce.kind !== "allow") throw new Error("expected allow");
    const connectedAgain = markReloadGuardConnected(afterNullOnce.nextGuard) ?? afterNullOnce.nextGuard;
    expect(evaluateReloadGuard(connectedAgain, null).kind).toBe("allow");
    const thirdNull = runSequence("connected:v2", PAGE_V1, [
      { connected: true, serverVersion: null },
      { connected: true, serverVersion: null },
      { connected: true, serverVersion: null },
    ]);
    expect(thirdNull.totalReloads).toBe(MAX_NO_VERSION_RELOADS);

    expect(evaluateReloadGuard(guard, "v3").kind).toBe("allow");
  });

  it("老写法 pending:v2 视为已为 v2 刷过且未连上：再查到 v2 或查不到版本均停下，查到 v3 照常刷", () => {
    const guard = parseReloadGuard("pending:v2", PAGE_V1);
    expect(evaluateReloadGuard(guard, "v2").kind).toBe("block");
    expect(evaluateReloadGuard(guard, null).kind).toBe("block");
    expect(evaluateReloadGuard(guard, "v3").kind).toBe("allow");
  });

  it("老写法光一个版本号视为已尝试过且未连上：同版本与查不到均停下，换新版本照常刷", () => {
    const versionGuard = parseReloadGuard("v2", PAGE_V1);
    expect(evaluateReloadGuard(versionGuard, "v2").kind).toBe("block");
    expect(evaluateReloadGuard(versionGuard, null).kind).toBe("block");
    expect(evaluateReloadGuard(versionGuard, "v3").kind).toBe("allow");

    const noVersionGuard = parseReloadGuard("__no_version__", PAGE_V1);
    expect(evaluateReloadGuard(noVersionGuard, null).kind).toBe("block");
  });
});
