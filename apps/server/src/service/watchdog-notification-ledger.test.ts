import { describe, expect, it } from "vitest";
import { createWatchdogNotificationLedger } from "./watchdog-notification-ledger.ts";

const T0 = 1_700_000_000_000;
const T_WORK = T0 + 60_000;
const T_NEXT = T0 + 120_000;

describe("watchdog-notification-ledger active quota allowlist", () => {
  const cases = [
    { scenario: "error", statusState: "error", workFirst: false, expectedReport: false },
    { scenario: "waiting", statusState: "waiting", workFirst: false, expectedReport: false },
    { scenario: "blocked", statusState: "blocked", workFirst: false, expectedReport: false },
    { scenario: "done", statusState: "done", workFirst: false, expectedReport: true },
    { scenario: "finished", statusState: "finished", workFirst: false, expectedReport: true },
    { scenario: "null_status", statusState: null, workFirst: false, expectedReport: true },
    { scenario: "unknown_future_state", statusState: "paused_future", workFirst: false, expectedReport: true },
    { scenario: "working_then_error", statusState: "error", workFirst: true, expectedReport: true },
  ] as const;

  const audiences = ["supervisor", "owner"] as const;

  const matrix = audiences.flatMap((audience) =>
    cases.map((c) => ({ audience, ...c })),
  );

  it.each(matrix)(
    "after quota_prompt, audience=$audience scenario=$scenario -> report=$expectedReport",
    ({ audience, statusState, workFirst, expectedReport }) => {
      const ledger = createWatchdogNotificationLedger();
      ledger.markReported({
        terminalId: "m1:t-quota",
        statusMs: T0,
        audience,
        category: "specific",
        statusState: "error",
        reasonKind: "quota_prompt",
        reportedAtMs: T0,
        lastOutputMsAtReport: T0,
      });

      if (workFirst) {
        ledger.observeWorking("m1:t-quota", T_WORK);
      }

      const suppressed = ledger.hasReported({
        terminalId: "m1:t-quota",
        statusMs: T_NEXT,
        audience,
        category: "specific",
        statusState,
        currentLastOutputMs: T_NEXT,
      });

      expect(!suppressed).toBe(expectedReport);
    },
  );

  it("ignores markReported when both statusMs and lastOutputMsAtReport are null", () => {
    const ledger = createWatchdogNotificationLedger();
    ledger.markReported({
      terminalId: "m1:t-no-ts",
      statusMs: null,
      audience: "supervisor",
      category: "specific",
      statusState: "error",
      reasonKind: "quota_prompt",
      reportedAtMs: T0,
      lastOutputMsAtReport: null,
    });

    expect(
      ledger.hasReported({
        terminalId: "m1:t-no-ts",
        statusMs: T0,
        audience: "supervisor",
        category: "specific",
        statusState: "error",
        currentLastOutputMs: T0,
      }),
    ).toBe(false);
  });
});
