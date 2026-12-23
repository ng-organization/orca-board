import { expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { CONFIRMABLE_TRUST_SCREENS } from "../testing/watchdog-trust-screens-test-fixture.ts";
import { inspectTerminals } from "./watchdog-engine.ts";

const NOW = Date.UTC(2026, 11, 22, 12);

async function actionFor(status: HerdrStatus) {
  const terminal: HerdrTerminal = {
    address: "t1", parent: null, labels: {}, argv: ["claude"], cwd: "/work/repo", state: "live", title: "", turn: 0, reported: true,
    created_ms: NOW - 60_000, status_ms: NOW - 1_000, pid: 100, status,
  };
  const [judgement] = await inspectTerminals({
    snapshots: [{ terminal, aiProgram: "claude", lastActivityAtMs: null, waitingOn: null, activityUnread: false, onThisMachine: true }],
    probes: {
      readScreen: () => Promise.resolve(CONFIRMABLE_TRUST_SCREENS.cap1), screenDeadline: new AbortController().signal,
      cpu: { sample: (roots) => Promise.resolve(roots.map(() => ({ active: false, summary: "measured", processes: [] }))) },
    },
    stallMinutes: 20, backgroundWaitMinutes: 60, nowMs: NOW,
  });
  return judgement?.actionKind;
}

it.each(["question", "auth"])("#1497 标准1：终端报停在别的事上（blocked + %s），没写说明也不许自动确认信任框", async (kind) => {
  const status: HerdrStatus = { state: "blocked", app: "claude-code", kind };
  expect(await actionFor({ ...status, msg: "something else" }), "写了说明").not.toBe("auto_trust_confirm");
  expect(await actionFor(status), "没写说明").not.toBe("auto_trust_confirm");
});
