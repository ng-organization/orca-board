import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrExecResult,
  HerdrReadResult,
  HerdrRunParams,
  HerdrTerminal,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";
import type { HerdrWaitParams, HerdrWaitResult } from "../adapters/herdr-cross-machine-types.ts";
import { createGeminiAppPreflightChecker, type GeminiAppPreflightDeps } from "./work-group-gemini-preflight.ts";

function makeTerminal(address: string, params: HerdrRunParams): HerdrTerminal {
  return {
    address,
    parent: null,
    labels: { ...(params.labels ?? {}) },
    argv: [...params.argv],
    cwd: params.cwd ?? "/Users/tester",
    state: "live",
    created_ms: 1,
    title: "",
    turn: 0,
    reported: false,
  };
}

interface ExecRig {
  readonly calls: RemoteExecParams[];
  readonly killed: string[];
  readonly removed: string[];
  readonly deps: GeminiAppPreflightDeps;
}

function makeRig(options: {
  readonly exec: (params: RemoteExecParams) => Promise<HerdrExecResult>;
  readonly omitRemove?: boolean;
  readonly waitResult?: Partial<HerdrWaitResult>;
  readonly skillSource?: string;
}): ExecRig {
  const calls: RemoteExecParams[] = [];
  const killed: string[] = [];
  const removed: string[] = [];
  const axScreen = JSON.stringify({ ok: true, data: { permissions: { accessibility: { state: "granted" } } } });
  const dispatch: GeminiAppPreflightDeps["dispatch"] = {
    runTerminal: (params: HerdrRunParams) => Promise.resolve(makeTerminal("mac-a/t42", params)),
    killTerminal: (params: { readonly terminal: string }) => {
      killed.push(params.terminal);
      return Promise.resolve({ ...makeTerminal(params.terminal, { argv: [] }), state: "finished" });
    },
    ...(options.omitRemove === true
      ? {}
      : {
          removeTerminal: (params: { readonly terminal: string }) => {
            removed.push(params.terminal);
            return Promise.resolve({ removed: params.terminal });
          },
        }),
  };
  return {
    calls,
    killed,
    removed,
    deps: {
      client: {
        execOnMachine: (params: RemoteExecParams) => {
          calls.push(params);
          return options.exec(params);
        },
        waitTerminal: (params: HerdrWaitParams): Promise<HerdrWaitResult> =>
          Promise.resolve({
            terminal: params.terminal,
            ended: options.waitResult?.ended ?? true,
            reason: options.waitResult?.reason ?? "exited",
            exit_code: options.waitResult?.exit_code === undefined ? 0 : options.waitResult.exit_code,
          }),
        readTerminalScreen: (): Promise<HerdrReadResult> =>
          Promise.resolve({ text: axScreen, complete: true, how: "plain" }),
      },
      dispatch,
      isGeminiLoggedIn: () => Promise.resolve(true),
      ...(options.skillSource !== undefined ? { skillSource: options.skillSource } : {}),
    },
  };
}

function baseDarwinReply(params: RemoteExecParams, home = "/Users/tester"): HerdrExecResult {
  const bin = params.argv[0] ?? "";
  if (bin === "uname") return fakeHcExecResult({ stdout: "Darwin\n" });
  if (bin === "printenv") return fakeHcExecResult({ stdout: `${home}\n` });
  if (bin === "ioreg") return fakeHcExecResult({ stdout: "<plist></plist>\n" });
  if (bin === "which") return fakeHcExecResult({ stdout: `${home}/.local/bin/agent-desktop\n` });
  return fakeHcExecResult({ code: 0 });
}

describe("gemini app preflight HOME and probe safety", () => {
  it.each(["", "relative/home", "~"])(
    "refuses to install when HOME is invalid (%j) and never writes literal ~",
    async (badHome) => {
      const rig = makeRig({ exec: (params) => Promise.resolve(baseDarwinReply(params, badHome)) });
      const res = await createGeminiAppPreflightChecker(rig.deps).answerInstallConsent({ machine: "mac-a", consent: true });
      expect(res.installed).toEqual([]);
      expect(res.message).toContain("HOME");
      expect(rig.calls.some((c) => c.argv[0] === "mkdir" || c.argv[0] === "npm" || c.argv[0] === "git")).toBe(false);
    },
  );

  it("does not misclassify timed out or exit-2 dependency probes as missing and preserves the single ask", async () => {
    let failSkillProbe = true;
    const rig = makeRig({
      exec: (params) => {
        if (params.argv[0] === "test" && (params.argv[2] ?? "").includes("SKILL.md")) {
          return Promise.resolve(fakeHcExecResult(failSkillProbe ? { code: 2, stderr: "permission error" } : { code: 1 }));
        }
        return Promise.resolve(baseDarwinReply(params));
      },
    });
    const checker = createGeminiAppPreflightChecker(rig.deps);
    const first = await checker.check({ machine: "mac-a" });
    expect(first).toMatchObject({ ok: false, missingDependencies: [], needsInstallConsent: false });
    expect(first.probeErrors?.join(" ")).toContain("permission error");

    failSkillProbe = false;
    const second = await checker.check({ machine: "mac-a" });
    expect(second).toMatchObject({ missingDependencies: ["gemini-task-worker"], needsInstallConsent: true });
  });

  it("reports Gemini.app probe error instead of claiming it is not installed on timeout", async () => {
    const rig = makeRig({
      exec: (params) =>
        params.argv[0] === "test" && params.argv[2] === "/Applications/Gemini.app"
          ? Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }))
          : Promise.resolve(baseDarwinReply(params)),
    });
    const result = await createGeminiAppPreflightChecker(rig.deps).check({ machine: "mac-a" });
    const gemini = result.checks.find((c) => c.id === "gemini_app");
    expect(gemini?.status).toBe("fail");
    expect(gemini?.message).toContain("timed out");
    expect(gemini?.message).not.toContain("not installed");
  });
});

describe("gemini app consent pending window and skill install", () => {
  it("suppresses duplicate consent prompts while the first ask awaits a reply", async () => {
    const rig = makeRig({
      exec: (params) =>
        params.argv[0] === "test" && (params.argv[2] ?? "").includes("SKILL.md")
          ? Promise.resolve(fakeHcExecResult({ code: 1 }))
          : Promise.resolve(baseDarwinReply(params)),
    });
    const checker = createGeminiAppPreflightChecker(rig.deps);
    expect((await checker.check({ machine: "mac-a" })).needsInstallConsent).toBe(true);
    const pending = await checker.check({ machine: "mac-a" });
    expect(pending.needsInstallConsent).toBe(false);
    expect(pending.message).toContain("pending reply");
    expect((await checker.check({ machine: "mac-b" })).needsInstallConsent).toBe(true);
  });

  it("treats an empty skill directory without SKILL.md or gemini_ctl.py as missing and refuses mkdir-p fake install", async () => {
    const rig = makeRig({
      exec: (params) =>
        params.argv[0] === "test" && params.argv[1] === "-f" && (params.argv[2] ?? "").includes("gemini_ctl.py")
          ? Promise.resolve(fakeHcExecResult({ code: 1 }))
          : Promise.resolve(baseDarwinReply(params)),
    });
    const checker = createGeminiAppPreflightChecker(rig.deps);
    expect((await checker.check({ machine: "mac-a" })).missingDependencies).toEqual(["gemini-task-worker"]);

    const consent = await checker.answerInstallConsent({ machine: "mac-a", consent: true });
    expect(consent.installed).toEqual([]);
    expect(consent.failed[0]?.reason).toContain("skillSource");
    expect(consent.retryHint).toBeDefined();
    expect(rig.calls.some((c) => c.argv[0] === "mkdir")).toBe(false);

    const after = await checker.check({ machine: "mac-a" });
    expect(after.needsInstallConsent).toBe(false);
    expect(after.message).toContain("prior consented install failed");
  });
});

describe("gemini app install error pass-through and terminal cleanup", () => {
  it("clones skillSource into home directory and propagates npm/git stderr without swallowing", async () => {
    const rig = makeRig({
      skillSource: "https://example.invalid/skills/gemini-task-worker.git",
      exec: (params) => {
        if (params.argv[0] === "test" && (params.argv[2] ?? "").includes("gemini-task-worker")) return Promise.resolve(fakeHcExecResult({ code: 1 }));
        if (params.argv[0] === "which") return Promise.resolve(fakeHcExecResult({ code: 1 }));
        if (params.argv[0] === "test" && (params.argv[2] ?? "").includes(".local/bin/agent-desktop")) return Promise.resolve(fakeHcExecResult({ code: 1 }));
        if (params.argv[0] === "git") return Promise.resolve(fakeHcExecResult({ code: 128, stderr: "repository not found" }));
        if (params.argv[0] === "npm") return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "EACCES prefix denied" }));
        return Promise.resolve(baseDarwinReply(params));
      },
    });
    const consent = await createGeminiAppPreflightChecker(rig.deps).answerInstallConsent({ machine: "mac-a", consent: true });
    expect(consent.installed).toEqual([]);
    expect(consent.failed).toEqual([
      { dependency: "gemini-task-worker", reason: "git clone failed: repository not found" },
      { dependency: "agent-desktop", reason: "npm install failed: EACCES prefix denied" },
    ]);
    expect(consent.message).toContain("repository not found");
    expect(consent.message).toContain("EACCES prefix denied");
  });

  it("cleans up the probe terminal by address on pass, warns if removeTerminal is absent, and distinguishes wait timeout", async () => {
    const okRig = makeRig({ exec: (params) => Promise.resolve(baseDarwinReply(params)) });
    expect((await createGeminiAppPreflightChecker(okRig.deps).check({ machine: "mac-a" })).ok).toBe(true);
    expect(okRig.killed).toEqual(["mac-a/t42"]);
    expect(okRig.removed).toEqual(["mac-a/t42"]);

    const noRemoveRig = makeRig({ exec: (params) => Promise.resolve(baseDarwinReply(params)), omitRemove: true });
    expect((await createGeminiAppPreflightChecker(noRemoveRig.deps).check({ machine: "mac-a" })).checks.find((c) => c.id === "accessibility")?.message).toContain("no removeTerminal");

    const timeoutRig = makeRig({ exec: (params) => Promise.resolve(baseDarwinReply(params)), waitResult: { ended: false, reason: "timeout", exit_code: null } });
    expect((await createGeminiAppPreflightChecker(timeoutRig.deps).check({ machine: "mac-a" })).checks.find((c) => c.id === "accessibility")?.message).toContain("timed out");
  });
});

describe("gemini app OS probe failure during consented install", () => {
  it("propagates uname timeout/disconnect during consented install instead of misreporting non-macOS", async () => {
    let unameFailure: "none" | "timeout" | "disconnect" = "none";
    const rig = makeRig({
      exec: (params) => {
        if (params.argv[0] === "uname") {
          if (unameFailure === "timeout") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
          if (unameFailure === "disconnect") return Promise.reject(new Error("ssh connection reset"));
        }
        if (params.argv[0] === "test" && (params.argv[2] ?? "").includes("SKILL.md")) {
          return Promise.resolve(fakeHcExecResult({ code: 1 }));
        }
        return Promise.resolve(baseDarwinReply(params));
      },
    });
    const checker = createGeminiAppPreflightChecker(rig.deps);
    expect((await checker.check({ machine: "mac-a" })).needsInstallConsent).toBe(true);

    unameFailure = "timeout";
    const timedOut = await checker.answerInstallConsent({ machine: "mac-a", consent: true });
    expect(timedOut.installed).toEqual([]);
    expect(timedOut.message).toContain("timed out");
    expect(timedOut.message).not.toContain("non-macOS");
    expect(timedOut.retryHint).toBeDefined();

    unameFailure = "none";
    const afterTimeout = await checker.check({ machine: "mac-a" });
    expect(afterTimeout.needsInstallConsent).toBe(false);
    expect(afterTimeout.message).toContain("prior consented install failed");
    expect(afterTimeout.message).toContain("timed out");

    unameFailure = "disconnect";
    const disconnected = await checker.answerInstallConsent({ machine: "mac-a", consent: true });
    expect(disconnected.installed).toEqual([]);
    expect(disconnected.message).toContain("ssh connection reset");
    expect(disconnected.message).not.toContain("non-macOS");
    expect(disconnected.retryHint).toBeDefined();

    unameFailure = "none";
    const afterDisconnect = await checker.check({ machine: "mac-a" });
    expect(afterDisconnect.needsInstallConsent).toBe(false);
    expect(afterDisconnect.message).toContain("prior consented install failed");
    expect(afterDisconnect.message).toContain("ssh connection reset");
  });
});
