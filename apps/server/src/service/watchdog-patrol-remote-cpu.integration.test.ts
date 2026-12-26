import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, bootPatrolRig, claudeAt, hasForbiddenStepOneAction,
  pushTexts, stopWatchdogScenes, waitNextPatrolRound, waitUntil,
} from "../testing/watchdog-patrol-test-fixture.ts";
import { AGY_WORKING } from "../testing/watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STALLED_AT = NOW - 30 * MIN;
const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\nbackground_wait_minutes = 60\n";

it("remote terminal silent for 59 minutes neither wakes nor pushes; local stalled terminal still pushes", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("remote-box/t-remote-silent", {
        status_ms: NOW - 59 * MIN,
        labels: { "orca.name": "remote-silent" },
      }),
      claudeAt("t-local-silent", {
        status_ms: STALLED_AT,
        labels: { "orca.name": "local-silent" },
      }),
    ],
    screens: {
      "remote-box/t-remote-silent": AGY_WORKING,
      "t-local-silent": AGY_WORKING,
    },
  });

  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("local-silent");
  }, "wait for local stalled terminal alert");

  await waitNextPatrolRound(rig.server);

  const text = pushTexts(rig.readPushes());
  expect(text).toContain("local-silent");
  expect(text).not.toContain("remote-silent");
  expect(rig.sentTo("remote-box/t-remote-silent")).toEqual([]);
  expect(hasForbiddenStepOneAction(rig.actionsOn("remote-box/t-remote-silent"))).toBe(false);
});

it("remote terminal silent for 60 minutes notifies once and does not repeat on subsequent rounds", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("remote-box/t-remote-hour", {
        status_ms: NOW - 59 * MIN,
        labels: { "orca.name": "remote-hour" },
      }),
    ],
    screens: {
      "remote-box/t-remote-hour": AGY_WORKING,
    },
  });

  await waitNextPatrolRound(rig.server);
  expect(pushTexts(rig.readPushes())).not.toContain("remote-hour");

  rig.advanceMinutes(1);
  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("remote-hour");
  }, "wait for remote 60-minute alert");

  const pushesAfterHour = rig.readPushes().filter((p) => p.body.includes("remote-hour")).length;
  expect(pushesAfterHour).toBe(1);

  rig.advanceMinutes(5);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);

  expect(rig.readPushes().filter((p) => p.body.includes("remote-hour")).length).toBe(1);
  expect(rig.sentTo("remote-box/t-remote-hour")).toEqual([]);
  expect(hasForbiddenStepOneAction(rig.actionsOn("remote-box/t-remote-hour"))).toBe(false);
});
