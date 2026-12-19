import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientPort,
  HerdrExecResult,
  HerdrReadResult,
  HerdrRunParams,
  HerdrTerminal,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";
import type { HerdrWaitParams, HerdrWaitResult } from "../adapters/herdr-cross-machine-types.ts";
import {
  acquireGeminiAppSlots,
  formatGeminiAppOsc,
  geminiAppSlotScope,
  releaseGeminiAppSlots,
  runGeminiAppAdapter,
  selectGeminiAppDevice,
} from "./work-group-gemini-adapter.ts";
import {
  createGeminiAppPreflightChecker,
  type GeminiAppConsentStore,
} from "./work-group-gemini-preflight.ts";

class BoundClient implements Pick<HerdrClientPort, "execOnMachine" | "waitTerminal" | "readTerminalScreen"> {
  private readonly marker: string;
  private readonly screenText: string;
  private readonly timedOut: boolean;

  constructor(options: { readonly screenText?: string; readonly timedOut?: boolean } = {}) {
    this.marker = "bound-ok";
    this.screenText =
      options.screenText ??
      JSON.stringify({ ok: true, command: "permissions", data: { accessibility: { state: "granted" } } });
    this.timedOut = options.timedOut === true;
  }

  private assertBound(): void {
    if (this.marker !== "bound-ok") {
      throw new Error("HerdrClientPort method lost this binding");
    }
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    this.assertBound();
    if (this.timedOut) {
      return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
    }
    const bin = params.argv[0] ?? "";
    if (bin === "uname") return Promise.resolve(fakeHcExecResult({ stdout: "Darwin\n" }));
    if (bin === "printenv") return Promise.resolve(fakeHcExecResult({ stdout: "/home/tester\n" }));
    if (bin === "ioreg") return Promise.resolve(fakeHcExecResult({ stdout: "<plist></plist>\n" }));
    if (bin === "which") return Promise.resolve(fakeHcExecResult({ code: 1 }));
    if (bin === "test") return Promise.resolve(fakeHcExecResult({ code: 0 }));
    return Promise.resolve(fakeHcExecResult({ code: 0 }));
  }

  waitTerminal(params: HerdrWaitParams): Promise<HerdrWaitResult> {
    this.assertBound();
    return Promise.resolve({ terminal: params.terminal, ended: true, reason: "exited", exit_code: 0 });
  }

  readTerminalScreen(): Promise<HerdrReadResult> {
    this.assertBound();
    return Promise.resolve({ text: this.screenText, complete: true, how: "plain" });
  }
}

function makeTerminal(address: string, params: HerdrRunParams): HerdrTerminal {
  return {
    address,
    parent: null,
    labels: { ...(params.labels ?? {}) },
    argv: [...params.argv],
    cwd: params.cwd ?? "/home/tester",
    state: "live",
    created_ms: 1,
    title: "",
    turn: 0,
    reported: false,
  };
}

function makeDispatch(options: { readonly failCleanup?: boolean } = {}) {
  const runs: HerdrRunParams[] = [];
  return {
    runs,
    dispatch: {
      runTerminal: (params: HerdrRunParams): Promise<HerdrTerminal> => {
        runs.push(params);
        return Promise.resolve(makeTerminal("t900", params));
      },
      killTerminal: (params: { readonly terminal: string }): Promise<HerdrTerminal> => {
        if (options.failCleanup === true) return Promise.reject(new Error("kill denied"));
        return Promise.resolve({ ...makeTerminal(params.terminal, { argv: [] }), state: "finished" });
      },
      removeTerminal: (params: { readonly terminal: string }): Promise<{ readonly removed: string }> => {
        if (options.failCleanup === true) return Promise.reject(new Error("remove denied"));
        return Promise.resolve({ removed: params.terminal });
      },
    },
  };
}

function makeSharedConsentDeps(consentStore: GeminiAppConsentStore) {
  return {
    client: {
      execOnMachine: (params: RemoteExecParams): Promise<HerdrExecResult> => {
        const bin = params.argv[0] ?? "";
        if (bin === "uname") return Promise.resolve(fakeHcExecResult({ stdout: "Darwin\n" }));
        if (bin === "printenv") return Promise.resolve(fakeHcExecResult({ stdout: "/home/tester\n" }));
        if (bin === "ioreg") return Promise.resolve(fakeHcExecResult({ stdout: "<plist></plist>\n" }));
        if (bin === "which") return Promise.resolve(fakeHcExecResult({ stdout: "/home/tester/.local/bin/agent-desktop\n" }));
        if (bin === "test" && (params.argv[2] ?? "").includes("gemini-task-worker")) {
          return Promise.resolve(fakeHcExecResult({ code: 1 }));
        }
        return Promise.resolve(fakeHcExecResult({ code: 0 }));
      },
      waitTerminal: (params: HerdrWaitParams): Promise<HerdrWaitResult> =>
        Promise.resolve({ terminal: params.terminal, ended: true, reason: "exited", exit_code: 0 }),
      readTerminalScreen: (): Promise<HerdrReadResult> =>
        Promise.resolve({
          text: JSON.stringify({ ok: true, data: { permissions: { accessibility: { state: "granted" } } } }),
          complete: true,
          how: "plain",
        }),
    },
    dispatch: makeDispatch().dispatch,
    isGeminiLoggedIn: () => Promise.resolve(true),
    consentStore,
  };
}

describe("gemini app preflight edge cases", () => {
  it("preserves HerdrClientPort this binding and accepts agent-desktop in ~/.local/bin", async () => {
    const client = new BoundClient();
    const { dispatch, runs } = makeDispatch({ failCleanup: true });
    const checker = createGeminiAppPreflightChecker({
      client,
      dispatch,
      isGeminiLoggedIn: () => Promise.resolve(true),
    });
    const result = await checker.check({ machine: "m1" });
    expect(result.ok).toBe(true);
    expect(result.missingDependencies).toEqual([]);
    expect(runs[0]?.on).toBeUndefined();
    const axCheck = result.checks.find((item) => item.id === "accessibility");
    expect(axCheck?.message).toContain("kill denied");
    expect(axCheck?.message).toContain("remove denied");
  });

  it("reports exec timeout cleanly without throwing", async () => {
    const checker = createGeminiAppPreflightChecker({
      client: new BoundClient({ timedOut: true }),
      dispatch: makeDispatch().dispatch,
      isGeminiLoggedIn: () => Promise.resolve(true),
    });
    const result = await checker.check({ machine: "mac-timeout" });
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.message).toContain("timed out");
  });

  it("surfaces isGeminiLoggedIn error instead of swallowing it", async () => {
    const checker = createGeminiAppPreflightChecker({
      client: new BoundClient(),
      dispatch: makeDispatch().dispatch,
      isGeminiLoggedIn: () => Promise.reject(new Error("window bridge unreachable")),
    });
    const result = await checker.check({ machine: "mac-err" });
    const geminiCheck = result.checks.find((item) => item.id === "gemini_app");
    expect(geminiCheck?.status).toBe("fail");
    expect(geminiCheck?.message).toContain("window bridge unreachable");
  });

  it("fails accessibility check when fresh terminal output is not valid JSON", async () => {
    const checker = createGeminiAppPreflightChecker({
      client: new BoundClient({ screenText: "not json at all" }),
      dispatch: makeDispatch().dispatch,
      isGeminiLoggedIn: () => Promise.resolve(true),
    });
    const result = await checker.check({ machine: "mac-bad-json" });
    const axCheck = result.checks.find((item) => item.id === "accessibility");
    expect(axCheck?.status).toBe("fail");
    expect(axCheck?.message).toContain("no JSON object");
  });
});

describe("gemini app consent edge cases", () => {
  it("shares consent decision across checker instances via injected consentStore", async () => {
    const storeMap = new Map<string, boolean>();
    const consentStore: GeminiAppConsentStore = {
      hasAnswered: (machine) => storeMap.has(machine),
      recordAnswer: (machine, consent) => {
        storeMap.set(machine, consent);
      },
    };
    const deps = makeSharedConsentDeps(consentStore);
    const first = createGeminiAppPreflightChecker(deps);
    expect((await first.check({ machine: "mac-s" })).needsInstallConsent).toBe(true);
    await first.answerInstallConsent({ machine: "mac-s", consent: false });
    const second = createGeminiAppPreflightChecker(deps);
    expect((await second.check({ machine: "mac-s" })).needsInstallConsent).toBe(false);
  });

  it("refuses to install dependencies on non-macOS even when consent is true", async () => {
    const checker = createGeminiAppPreflightChecker({
      client: {
        execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: "Linux\n" })),
        waitTerminal: (params) => Promise.resolve({ terminal: params.terminal, ended: true, reason: "exited", exit_code: 0 }),
        readTerminalScreen: () => Promise.resolve({ text: "", complete: true, how: "plain" }),
      },
      dispatch: makeDispatch().dispatch,
      isGeminiLoggedIn: () => Promise.resolve(false),
    });
    const res = await checker.answerInstallConsent({ machine: "linux-box", consent: true });
    expect(res.installed).toEqual([]);
    expect(res.message).toContain("non-macOS");
  });
});

describe("gemini app adapter edge cases", () => {
  it("preserves optional OSC 7501 fields", () => {
    const seq = formatGeminiAppOsc({ state: "working", kind: null, title: "Task", progress: 42, msg: "Running" });
    expect(seq).toBe('\u001b]7501;{"state":"working","app":"gemini_app","kind":null,"msg":"Running","title":"Task","progress":42}\u0007');
  });

  it("emits error without stuck report for non-stuck driver failure and thrown error", async () => {
    const stuck: unknown[] = [];
    const writes: string[] = [];
    const res1 = await runGeminiAppAdapter(
      {
        driver: { run: () => Promise.resolve({ ok: false, code: "BRIDGE_IO", message: "disk full" }) },
        write: (chunk) => { writes.push(chunk); },
        reportStuck: (payload) => { stuck.push(payload); },
      },
      { task: "t1" },
    );
    expect(res1).toEqual({ state: "error", code: "BRIDGE_IO" });
    const res2 = await runGeminiAppAdapter(
      {
        driver: { run: () => Promise.reject(new Error("unexpected crash")) },
        write: (chunk) => { writes.push(chunk); },
        reportStuck: (payload) => { stuck.push(payload); },
      },
      { task: "t2" },
    );
    expect(res2).toEqual({ state: "error" });
    expect(stuck).toEqual([]);
    expect(writes.some((item) => item.includes('"state":"error"'))).toBe(true);
  });

  it("returns stuck when no candidate devices are supplied", async () => {
    const checker = createGeminiAppPreflightChecker({
      client: new BoundClient(),
      dispatch: makeDispatch().dispatch,
      isGeminiLoggedIn: () => Promise.resolve(true),
    });
    const res = await selectGeminiAppDevice({ checker }, { candidates: [] });
    expect(res).toMatchObject({ ok: false, kind: "stuck", devices: [] });
    expect(geminiAppSlotScope("mac-1")).toBe("resource:mac-1:gemini_app");
  });
});

describe("gemini app slot edge cases", () => {
  it("queues when project layer is full even if resource layer acquires, and releases both", async () => {
    const released: string[] = [];
    const ports = {
      acquire: (input: { readonly scope: string; readonly holder: string }) =>
        Promise.resolve({
          scope: input.scope,
          holder: input.holder,
          status: input.scope.startsWith("project:") ? ("queued" as const) : ("acquired" as const),
          position: input.scope.startsWith("project:") ? 1 : 0,
        }),
      release: (input: { readonly scope: string }) => {
        released.push(input.scope);
        return Promise.resolve();
      },
    };
    const acquired = await acquireGeminiAppSlots(ports, {
      projectId: "repo:0123456789abcdef",
      machineId: "mac-1",
      holder: "m1:t1",
      projectLimit: 1,
    });
    expect(acquired).toEqual({ status: "queued" });
    await releaseGeminiAppSlots(ports, {
      projectId: "repo:0123456789abcdef",
      machineId: "mac-1",
      holder: "m1:t1",
    });
    expect(released).toEqual(["resource:mac-1:gemini_app", "project:repo:0123456789abcdef"]);
  });
});
