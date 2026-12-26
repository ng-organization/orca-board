import { AgentIdSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import { inspectTerminals } from "./watchdog-engine.ts";

const AGENT = AgentIdSchema.parse("m1:t1");

const REC_A: HerdrStatus = { state: "working", app: "claude-code", title: "job a" };
const REC_B: HerdrStatus = { state: "working", app: "claude-code", title: "job b" };
const REC_C: HerdrStatus = { state: "working", app: "claude-code", title: "job c" };

const NONE: Readonly<Record<string, HerdrStatus>> = {};
const A_ONLY: Readonly<Record<string, HerdrStatus>> = { a: REC_A };
const AB: Readonly<Record<string, HerdrStatus>> = { a: REC_A, b: REC_B };
const AC: Readonly<Record<string, HerdrStatus>> = { a: REC_A, c: REC_C };
const ABC: Readonly<Record<string, HerdrStatus>> = { a: REC_A, b: REC_B, c: REC_C };

function term(
  state: "working" | "done" | "idle" | "blocked" | "error" | null,
  records: Readonly<Record<string, HerdrStatus>>,
): Pick<HerdrTerminal, "status" | "records"> {
  return {
    status: state === null ? null : { state, app: "claude-code" },
    records,
  };
}

/** Seeds a tracker whose last stop is `done` with `records`, optionally already released after real work. */
function seedAtStop(
  records: Readonly<Record<string, HerdrStatus>>,
  mode: "waiting" | "released",
): BackgroundWaitTracker {
  const tracker = new BackgroundWaitTracker();
  tracker.evaluate(AGENT, term("done", records));
  if (mode === "released") {
    tracker.evaluate(AGENT, term("working", records));
    tracker.evaluate(AGENT, term("done", records));
  }
  return tracker;
}

describe("判定表：working（只记账、置 workedSinceLastStop = true）", () => {
  it("working_no_records_marks_worked", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("working", NONE));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("working_same_records_marks_worked", () => {
    const tracker = seedAtStop(A_ONLY, "waiting");
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("working_new_record_tracks_seen", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("working", AB));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("working_removed_record_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("working_added_and_removed_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("working", AC));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });
});

describe("判定表：done", () => {
  it("done_no_records_not_waiting", () => {
    const tracker = seedAtStop(AB, "waiting");
    expect(tracker.evaluate(AGENT, term("done", NONE))).toBe(false);
  });

  it("done_same_records_after_work_released", () => {
    const tracker = seedAtStop(A_ONLY, "waiting");
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("done_same_records_after_transient_task_waits", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("working", AB));
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("done_same_records_without_work_keeps_last", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    expect(waiting.evaluate(AGENT, term("done", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    expect(released.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("done_first_stop_with_records_waits", () => {
    const tracker = new BackgroundWaitTracker();
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("done_first_stop_after_work_stays_waiting_on_repeat", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
    expect(tracker.evaluate(AGENT, term("done", A_ONLY)), "同一次停下又来一条事件").toBe(true);
  });

  it("done_new_record_waits", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    expect(tracker.evaluate(AGENT, term("done", AB))).toBe(true);
  });

  it("done_removed_record_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("done_added_and_removed_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("done", AC))).toBe(true);
  });
});

describe("判定表：idle", () => {
  it("idle_no_records_not_waiting", () => {
    const tracker = seedAtStop(AB, "waiting");
    expect(tracker.evaluate(AGENT, term("idle", NONE))).toBe(false);
  });

  it("idle_same_records_after_work_released", () => {
    const tracker = seedAtStop(A_ONLY, "waiting");
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("idle", A_ONLY))).toBe(false);
  });

  it("idle_same_records_without_work_keeps_last", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    expect(waiting.evaluate(AGENT, term("idle", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    expect(released.evaluate(AGENT, term("idle", A_ONLY))).toBe(false);
  });

  it("idle_new_record_waits", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    expect(tracker.evaluate(AGENT, term("idle", AB))).toBe(true);
  });

  it("idle_removed_record_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("idle", A_ONLY))).toBe(true);
  });

  it("idle_added_and_removed_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("idle", AC))).toBe(true);
  });
});

describe("判定表：blocked（不算干活，只记账）", () => {
  it("blocked_no_records_not_working", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("blocked", NONE));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("blocked_same_records_not_working", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    waiting.evaluate(AGENT, term("blocked", A_ONLY));
    expect(waiting.evaluate(AGENT, term("done", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    released.evaluate(AGENT, term("blocked", A_ONLY));
    expect(released.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("blocked_new_record_tracks_seen", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("blocked", AB));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("blocked_removed_record_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("blocked", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("blocked_added_and_removed_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("blocked", AC));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });
});

describe("判定表：error（不算干活，只记账）", () => {
  it("error_no_records_not_working", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("error", NONE));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("error_same_records_not_working", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    waiting.evaluate(AGENT, term("error", A_ONLY));
    expect(waiting.evaluate(AGENT, term("done", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    released.evaluate(AGENT, term("error", A_ONLY));
    expect(released.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("error_new_record_tracks_seen", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term("error", AB));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("error_removed_record_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("error", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("error_added_and_removed_marks_ended", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term("error", AC));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });
});

describe("判定表：状态清空 null（保留历史，不算干活）", () => {
  it("status_null_no_records", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term(null, NONE));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("status_null_same_records", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    waiting.evaluate(AGENT, term(null, A_ONLY));
    expect(waiting.evaluate(AGENT, term("done", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    released.evaluate(AGENT, term(null, A_ONLY));
    expect(released.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("status_null_new_record", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    tracker.evaluate(AGENT, term(null, AB));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("status_null_removed_record", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term(null, A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("status_null_added_and_removed", () => {
    const tracker = seedAtStop(AB, "released");
    tracker.evaluate(AGENT, term(null, AC));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });
});

describe("判定表：补来的停下快照（与未干过活的停下一致，不换基线）", () => {
  it("missed_snapshot_no_records_not_waiting", () => {
    const tracker = seedAtStop(AB, "waiting");
    expect(tracker.evaluate(AGENT, term("done", NONE))).toBe(false);
  });

  it("missed_snapshot_same_records_keeps_last", () => {
    const waiting = seedAtStop(A_ONLY, "waiting");
    expect(waiting.evaluate(AGENT, term("done", A_ONLY))).toBe(true);

    const released = seedAtStop(A_ONLY, "released");
    expect(released.evaluate(AGENT, term("done", A_ONLY))).toBe(false);
  });

  it("missed_snapshot_new_record_after_released_waits", () => {
    const tracker = seedAtStop(A_ONLY, "released");
    expect(tracker.evaluate(AGENT, term("done", AB))).toBe(true);
    // Still does not replace baseline until real working: even if C joins, stays waiting.
    expect(tracker.evaluate(AGENT, term("done", ABC))).toBe(true);
    // And if B ends before working, then real working happens and stops with A: still waiting.
    tracker.evaluate(AGENT, term("done", A_ONLY));
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("missed_snapshot_removed_record_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("missed_snapshot_added_and_removed_waits", () => {
    const tracker = seedAtStop(AB, "released");
    expect(tracker.evaluate(AGENT, term("done", AC))).toBe(true);
  });
});

// 单子第 4 条：有命令结束过，只让紧跟着的那次停下算在等；之后又干完一轮、没新挂也没结束的，常驻服务照常放行。
describe("有命令结束过只管到下一次停下，不让常驻服务永远算在等", () => {
  it.each<{ readonly label: string; readonly before: readonly Pick<HerdrTerminal, "status" | "records">[] }>([
    { label: "停着时结束的", before: [term("done", AB), term("done", A_ONLY), term("working", A_ONLY)] },
    { label: "干活时挂上又结束的", before: [term("done", A_ONLY), term("working", AB), term("working", A_ONLY)] },
    { label: "第一次停下之前就结束的", before: [term("working", AB), term("working", A_ONLY)] },
  ])("$label", ({ before }) => {
    const tracker = new BackgroundWaitTracker();
    for (const step of before) tracker.evaluate(AGENT, step);
    expect(tracker.evaluate(AGENT, term("done", A_ONLY)), "紧跟着的这次停下").toBe(true);
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY)), "又干完一轮").toBe(false);
  });
});

describe("返工补充验收场景", () => {
  it("反例：{a,b} 停下在等 → 停着时 b 结束 → AI 被叫醒干活 → 停下 {a} → 仍算在等", () => {
    const tracker = new BackgroundWaitTracker();
    expect(tracker.evaluate(AGENT, term("done", AB))).toBe(true);
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
    tracker.evaluate(AGENT, term("working", A_ONLY));
    expect(tracker.evaluate(AGENT, term("done", A_ONLY))).toBe(true);
  });

  it("屏上认出来「1 shell still running」但没有活跃记录时，即使看板结论是 false 仍照旧计静默", async () => {
    const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    const boxRule = "─".repeat(40);
    const screen = ["✻ Baked for 11s · done 4:14 PM · 1 shell still running", boxRule, "❯", boxRule].join("\n");
    const [judgement] = await inspectTerminals({
      stallMinutes: 20,
      backgroundWaitMinutes: 60,
      nowMs: nowMs + 61 * 60_000,
      snapshots: [
        {
          terminal: {
            address: "t1",
            name: "meadow-worker",
            parent: null,
            labels: {},
            argv: ["claude"],
            cwd: "/work/alpha",
            state: "live",
            created_ms: nowMs - 60_000,
            title: "Run task",
            turn: 1,
            reported: true,
            pid: 4200,
            status: { state: "done", app: "claude-code" },
            status_ms: nowMs,
            foreground: { pid: 4200, name: "claude", argv: ["claude"], cwd: "/work/alpha" },
          },
          aiProgram: "claude",
          lastActivityAtMs: nowMs,
          activityUnread: false,
          waitingOn: null,
          onThisMachine: true,
          waitingForBackground: false,
        },
      ],
      probes: {
        readScreen: () => Promise.resolve(screen),
        cpu: {
          sample: () => Promise.resolve([{
            active: false,
            summary: "idle",
            processes: [
              { pid: 4200, ppid: 1, argv: ["claude"] },
              { pid: 4201, ppid: 4200, argv: ["sleep", "999"] },
            ],
          }]),
        },
        screenDeadline: AbortSignal.timeout(5_000),
      },
    });
    expect(judgement?.verdict).toBe("stuck");
    expect(judgement?.reasonKind).toBe("silent_timeout");
  });
});

