import { contract, type BearerToken, type ListAgentsOutput } from "@orca-board/contract";
import { expect, it } from "vitest";
import { formatRootHelp, generateCliCommands } from "../api-definition/generator.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { executeSideWaitCommand, isSideTerminalAliveInAgentList } from "./side-command.ts";
import { formatSideHelp, formatSideWaitHelp, parseSideCommandArgs } from "./side-wait-args.ts";
import {
  DEFAULT_SIDE_CONCLUSION_MARKER,
  DEFAULT_SIDE_WAIT_POLL_MS,
  DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS,
} from "./side-wait.ts";

const zh = createI18nCliTranslator("zh-CN");
const en = createI18nCliTranslator("en");
const TEST_TOKEN: BearerToken = "owner_token_1047_unit_test_abcdef0123456789";

function makeAgentList(status: "working" | "error" | "idle"): ListAgentsOutput {
  const shared = {
    machineCode: "m1",
    machineLabel: null,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
  };
  return {
    serverTime: "2026-12-20T00:00:00.000Z",
    latestSeq: 1,
    projects: [{
      kind: "other",
      id: "other",
      machineCode: null,
      name: "Other",
      agents: [{
        ...shared,
        projectId: "other",
        id: "m1:agent-side",
        terminalId: "m1:side-1",
        name: "side-1",
        provider: "claude_code",
        status,
        waitingKind: null,
        statusSince: "2026-12-20T00:00:00.000Z",
        activity: null,
        turnSeq: 1,
      }],
      terminals: [{
        ...shared,
        projectId: "other",
        id: "m1:plain-side",
        name: "plain-side",
        title: "side",
        command: "bash",
        startedAt: "2026-12-20T00:00:00.000Z",
      }],
    }],
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("parseSideCommandArgs parses help, positional file, and explicit flags", () => {
  expect(parseSideCommandArgs([], zh)).toEqual({ ok: true, kind: "help" });
  expect(parseSideCommandArgs(["--help"], zh)).toEqual({ ok: true, kind: "help" });
  expect(parseSideCommandArgs(["wait", "-h"], zh)).toEqual({ ok: true, kind: "wait_help" });
  expect(parseSideCommandArgs(["wait"], zh, true)).toEqual({ ok: true, kind: "wait_help" });

  expect(parseSideCommandArgs(["wait", "/tmp/report.md"], zh)).toEqual({
    ok: true,
    kind: "wait",
    filePath: "/tmp/report.md",
    marker: DEFAULT_SIDE_CONCLUSION_MARKER,
    timeoutSeconds: DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS,
    pollMs: DEFAULT_SIDE_WAIT_POLL_MS,
  });

  expect(
    parseSideCommandArgs(
      [
        "wait", "--file", "/tmp/out.md", "--marker", "DONE-NOW",
        "--timeout-seconds", "30", "--poll-ms", "250",
        "--terminal-id", "m1:side-1", "--since-ms", "1700000000000",
        "--url", "http://127.0.0.1:4190", "--orca-home", "/tmp/home",
      ],
      zh,
    ),
  ).toEqual({
    ok: true,
    kind: "wait",
    filePath: "/tmp/out.md",
    marker: "DONE-NOW",
    timeoutSeconds: 30,
    pollMs: 250,
    terminalId: "m1:side-1",
    sinceMs: 1_700_000_000_000,
    urlOverride: "http://127.0.0.1:4190",
    orcaHomeOverride: "/tmp/home",
  });
});

it("parseSideCommandArgs rejects unknown subcommand, missing/duplicate file, and invalid flags with exit code 2", () => {
  const invalidCases: readonly (readonly string[])[] = [
    ["unknown"], ["wait"], ["wait", "/a.md", "/b.md"], ["wait", "/a.md", "--file", "/b.md"],
    ["wait", "--file", "   "], ["wait", "/a.md", "--marker", "   "],
    ["wait", "/a.md", "--timeout-seconds", "0"], ["wait", "/a.md", "--timeout-seconds=-5"],
    ["wait", "/a.md", "--timeout-seconds", "abc"], ["wait", "/a.md", "--poll-ms", "0"],
    ["wait", "/a.md", "--poll-ms", "9999999"], ["wait", "/a.md", "--since-ms", "-1"],
    ["wait", "/a.md", "--since-ms", "not-a-number"], ["wait", "/a.md", "--terminal-id", "  "],
    ["wait", "/a.md", "--unknown-flag", "1"],
  ];

  for (const argv of invalidCases) {
    expect(parseSideCommandArgs(argv, en), argv.join(" ")).toMatchObject({
      ok: false,
      failure: { exitCode: CLI_EXIT_CODES.USAGE },
    });
  }
});

it("formatRootHelp, formatSideHelp, and formatSideWaitHelp list side, wait, and all options in zh-CN and en", () => {
  const commands = generateCliCommands(contract);
  const zhRoot = formatRootHelp(commands, "v1-test", zh);
  const enRoot = formatRootHelp(commands, "v1-test", en);
  expect(zhRoot).toContain("  side       旁活命令（wait）");
  expect(enRoot).toContain("  side       Side task commands (wait)");

  const zhGroup = formatSideHelp("v1-test", zh);
  const enGroup = formatSideHelp("v1-test", en);
  const zhWait = formatSideWaitHelp("v1-test", zh);
  const enWait = formatSideWaitHelp("v1-test", en);
  expect(zhGroup).toContain("wait");
  expect(enGroup).toContain("wait");
  for (const flag of ["--file", "--marker", "--timeout-seconds", "--poll-ms", "--terminal-id", "--since-ms"]) {
    expect(zhWait).toContain(flag);
    expect(enWait).toContain(flag);
  }
  expect(/\p{Script=Han}/u.test(enGroup)).toBe(false);
  expect(/\p{Script=Han}/u.test(enWait)).toBe(false);
});

it("isSideTerminalAliveInAgentList distinguishes working/idle/plain terminals from error/missing", () => {
  expect(isSideTerminalAliveInAgentList(makeAgentList("working"), "m1:side-1")).toBe(true);
  expect(isSideTerminalAliveInAgentList(makeAgentList("idle"), "m1:agent-side")).toBe(true);
  expect(isSideTerminalAliveInAgentList(makeAgentList("working"), "m1:plain-side")).toBe(true);
  expect(isSideTerminalAliveInAgentList(makeAgentList("error"), "m1:side-1")).toBe(false);
  expect(isSideTerminalAliveInAgentList(makeAgentList("working"), "m1:missing")).toBe(false);
});

it("executeSideWaitCommand maps timeout, stopped_incomplete, and read_failed to distinct exit codes and reasons", async () => {
  let clock = 1_000;
  const sleep = (ms: number): Promise<void> => {
    clock += ms;
    return Promise.resolve();
  };

  const timedOut = await executeSideWaitCommand({
    filePath: "/virtual/a.md", marker: "REVIEW-DONE", timeoutSeconds: 1, pollMs: 500,
    now: () => clock, sleep, statFile: () => Promise.resolve(null), readFile: () => Promise.resolve(null), translator: zh,
  });
  expect(timedOut).toMatchObject({
    ok: false,
    failure: { exitCode: CLI_EXIT_CODES.BACKEND_ERROR, envelope: { error: { params: { reason: "timeout" } } } },
  });

  const stopped = await executeSideWaitCommand({
    filePath: "/virtual/a.md", marker: "REVIEW-DONE", timeoutSeconds: 10, pollMs: 500, terminalId: "m1:side-stopped",
    probeTerminal: () => Promise.resolve("stopped"), now: () => 1_000, sleep,
    statFile: () => Promise.resolve(null), readFile: () => Promise.resolve(null), translator: zh,
  });
  expect(stopped).toMatchObject({
    ok: false,
    failure: {
      exitCode: CLI_EXIT_CODES.ERROR,
      envelope: { error: { params: { reason: "stopped_incomplete", terminalId: "m1:side-stopped" } } },
    },
  });

  const readFailed = await executeSideWaitCommand({
    filePath: "/virtual/denied.md", marker: "REVIEW-DONE", timeoutSeconds: 10, pollMs: 500,
    now: () => 1_000, sleep,
    statFile: () => Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" })),
    readFile: () => Promise.resolve(null), translator: zh,
  });
  expect(readFailed).toMatchObject({
    ok: false,
    failure: {
      exitCode: CLI_EXIT_CODES.ERROR,
      envelope: { error: { params: { reason: "read_failed", fsErrorCode: "EACCES" } } },
    },
  });
});

it("executeSideWaitCommand tolerates retryable probe errors and aborts on non-retryable auth errors", async () => {
  let calls = 0;
  let clock = 1_000;
  const recovered = await executeSideWaitCommand({
    filePath: "/virtual/ok.md", marker: "REVIEW-DONE", timeoutSeconds: 5, pollMs: 500, sinceMs: 900,
    terminalId: "m1:side-1",
    clientOptions: {
      router: contract, apiBaseUrl: "http://127.0.0.1:4190/api", token: TEST_TOKEN,
      fetchImpl: () => {
        calls += 1;
        return Promise.resolve(jsonResponse({ code: "BACKEND_UNAVAILABLE" }, 503));
      },
      translator: en,
    },
    now: () => clock,
    sleep: (ms) => { clock += ms; return Promise.resolve(); },
    statFile: () => Promise.resolve({ isFile: true, mtimeMs: 1_000 }),
    readFile: () => Promise.resolve(calls === 0 ? "Title\nhalf" : "Title\nhalf\nREVIEW-DONE\n"),
    translator: en,
  });
  expect(recovered).toMatchObject({ ok: true, output: { status: "completed", firstLine: "Title" } });

  const unauthorized = await executeSideWaitCommand({
    filePath: "/virtual/unauth.md", marker: "REVIEW-DONE", timeoutSeconds: 5, pollMs: 500, terminalId: "m1:side-1",
    clientOptions: {
      router: contract, apiBaseUrl: "http://127.0.0.1:4190/api", token: TEST_TOKEN,
      fetchImpl: () => Promise.resolve(jsonResponse({ code: "UNAUTHORIZED" }, 401)),
      translator: en,
    },
    now: () => 1_000, sleep: () => Promise.resolve(),
    statFile: () => Promise.resolve(null), readFile: () => Promise.resolve(null), translator: en,
  });
  expect(unauthorized).toMatchObject({ ok: false, failure: { exitCode: CLI_EXIT_CODES.AUTH } });
});

it("executeSideWaitCommand aborts a hung backend terminal probe via AbortSignal within timeoutSeconds", async () => {
  let observedSignal: AbortSignal | undefined;
  const startedAt = performance.now();
  const timedOut = await executeSideWaitCommand({
    filePath: "/virtual/hung.md", marker: "REVIEW-DONE", timeoutSeconds: 1, pollMs: 500, terminalId: "m1:side-1",
    clientOptions: {
      router: contract, apiBaseUrl: "http://127.0.0.1:4190/api", token: TEST_TOKEN,
      fetchImpl: (request) => {
        observedSignal = request.signal;
        return new Promise<Response>((resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
          if (request.signal.aborted) resolve(jsonResponse({}, 200));
        });
      },
      translator: en,
    },
    statFile: () => Promise.resolve(null),
    readFile: () => Promise.resolve(null),
    translator: en,
  });

  expect(performance.now() - startedAt).toBeLessThan(2_000);
  expect(observedSignal?.aborted).toBe(true);
  expect(timedOut).toMatchObject({
    ok: false,
    failure: { exitCode: CLI_EXIT_CODES.BACKEND_ERROR, envelope: { error: { params: { reason: "timeout" } } } },
  });
});
