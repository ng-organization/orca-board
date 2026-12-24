import type { AgentWaitingOn } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { TreeProcess } from "../adapters/process-cpu-probe.ts";
import { inspectTerminals } from "./watchdog-engine.ts";
import { countBackgroundProcesses, readParkedShellCount } from "./watchdog-parked.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 22, 12);
const RULE = "─".repeat(60);
const PARKED = ["✻ Baked for 11s · done 4:14 PM · 2 shells still running", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on"];

/** The rule above the input box of a session that has a name. */
const NAMED_RULE = "──── demo-session ─";
const NAMED = PARKED.map((line, index) => (index === 1 ? NAMED_RULE : line));

const process = (pid: number, ppid: number, ...argv: string[]): TreeProcess => ({ pid, ppid, argv });
const ROOT = process(100, 1, "claude");
const ENOUGH = [ROOT, process(101, 100, "sleep", "600"), process(102, 100, "pnpm", "test")];

interface Look {
  readonly minutes: number;
  /** null: the terminal reports no status. */
  readonly state?: "working" | "done" | "idle" | null;
  readonly processes?: readonly TreeProcess[];
  readonly waitingOn?: AgentWaitingOn;
  readonly screen?: readonly string[];
}

async function judge({ minutes, state = "working", processes = [], waitingOn, screen = PARKED }: Look) {
  const terminal: HerdrTerminal = {
    address: "t1", parent: null, labels: {}, argv: ["claude"], cwd: "/work/repo", state: "live", title: "", turn: 0, reported: true,
    created_ms: NOW - 600 * MIN, status_ms: NOW - minutes * MIN, pid: 100, status: state === null ? null : { state, app: "claude-code" },
  };
  const [judgement] = await inspectTerminals({
    snapshots: [{ terminal, aiProgram: "claude", lastActivityAtMs: null, waitingOn: waitingOn ?? null, activityUnread: false, onThisMachine: true }],
    probes: {
      readScreen: () => Promise.resolve(screen.join("\n")),
      cpu: { sample: (roots) => Promise.resolve(roots.map(() => ({ active: false, summary: "measured", processes }))) },
      screenDeadline: new AbortController().signal,
    },
    stallMinutes: 20, backgroundWaitMinutes: 60, nowMs: NOW,
  });
  if (judgement === undefined) throw new Error("no judgement");
  return judgement;
}

const FINE = { verdict: "healthy", reasonKind: null, confirmNextRound: false };
const SILENT = { verdict: "stuck", reasonKind: "silent_timeout", confirmNextRound: false };

it("#1168 取不到进程（没读到、根进程不在）：不判卡住、不说条数对不上，满一小时没有新结果才算卡住，done 的一样", async () => {
  for (const state of ["working", "done"] as const) {
    for (const processes of [[], [process(555, 1, "claude")]]) {
      expect(await judge({ minutes: 59, state, processes })).toMatchObject({ ...FINE, evidence: { backgroundShells: null } });
      expect(await judge({ minutes: 60, state, processes })).toMatchObject(SILENT);
    }
  }
});

it("#1168 done 终端挂着够数的后台满一小时没有新结果也算卡住；等手下、等合并队列的照旧不算", async () => {
  expect(await judge({ minutes: 59, state: "done", processes: ENOUGH })).toMatchObject(FINE);
  expect(await judge({ minutes: 60, state: "done", processes: ENOUGH }))
    .toMatchObject({ ...SILENT, actionKind: "escalate_parent", evidence: { backgroundShells: { onScreen: 2, alive: 2 } } });
  const waits: readonly AgentWaitingOn[] = [
    { kind: "children", names: ["wk"], count: 1, since: new Date(NOW).toISOString() },
    { kind: "merge_queue", prNumber: 7, position: 1, since: new Date(NOW).toISOString() },
  ];
  for (const waitingOn of waits) expect(await judge({ minutes: 90, state: "done", processes: ENOUGH, waitingOn })).toMatchObject(FINE);
});

it("#1168 条数对不上也要屏幕静默满阈值才判出来；满了以后在等手下也照报", async () => {
  const short = [ROOT];
  for (const state of ["working", "done"] as const) {
    expect(await judge({ minutes: 19, state, processes: short })).toMatchObject(FINE);
    expect(await judge({ minutes: 20, state, processes: short })).toMatchObject({ reasonKind: "lost_background_wait", confirmNextRound: true });
  }
  const waitingOn: AgentWaitingOn = { kind: "children", names: ["wk"], count: 1, since: new Date(NOW).toISOString() };
  expect(await judge({ minutes: 20, processes: short, waitingOn })).toMatchObject({ reasonKind: "lost_background_wait" });
});

it("#1168 idle 或没报状态的终端也查条数对不对；对得上或取不到进程的照旧不算卡住，满一小时也一样", async () => {
  for (const state of ["idle", null] as const) {
    expect(await judge({ minutes: 19, state, processes: [ROOT] })).toMatchObject(FINE);
    expect(await judge({ minutes: 20, state, processes: [ROOT] })).toMatchObject({ reasonKind: "lost_background_wait", confirmNextRound: true });
    for (const processes of [ENOUGH, []]) expect(await judge({ minutes: 90, state, processes })).toMatchObject(FINE);
  }
});

it("#1168 会话起过名字（输入框上边那条线带名字）：挂着等候不判卡住，条数对不上照样报", async () => {
  expect(await judge({ minutes: 25, processes: ENOUGH, screen: NAMED })).toMatchObject(FINE);
  expect(await judge({ minutes: 25, processes: [ROOT], screen: NAMED })).toMatchObject({ reasonKind: "lost_background_wait" });
  expect(readParkedShellCount([PARKED[0] ?? "", `${"─".repeat(40)} fix the login page ─`, "❯ ", RULE])).toBe(2);
  expect(readParkedShellCount([PARKED[0] ?? "", RULE, "❯ ", NAMED_RULE]), "下边那条线不带名字").toBeNull();
});

it("#1168 认屏幕：输入框里打着几行字仍认得；输入框上面不是那一句、或没有输入框的不认", () => {
  expect(readParkedShellCount(PARKED)).toBe(2);
  expect(readParkedShellCount([PARKED[0] ?? "", RULE, "❯ first line", "  second line", RULE])).toBe(2);
  expect(readParkedShellCount([PARKED[0] ?? "", "⏺ more output", RULE, "❯ ", RULE])).toBeNull();
  expect(readParkedShellCount([PARKED[0] ?? "", RULE, "  Do you want to proceed?", RULE])).toBeNull();
  expect(readParkedShellCount([PARKED[0] ?? ""])).toBeNull();
});

it("#1168 数进程：npm 装的 Claude 也认得出；路上有读不到命令行的进程就不下结论", () => {
  const npm = process(100, 1, "/usr/bin/node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js");
  expect(countBackgroundProcesses([npm, process(101, 100)], 100)).toBe(1);
  expect(countBackgroundProcesses([process(100, 1), process(101, 100, "claude")], 100)).toBeNull();
  expect(countBackgroundProcesses([process(100, 1, "bash"), process(101, 100, "sleep")], 100)).toBeNull();
  expect(countBackgroundProcesses([ROOT], null)).toBeNull();
});
