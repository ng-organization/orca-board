// #1965: When a terminal lives on another machine and CPU cannot be measured,
// treat it as unknown: do not push a "stalled" alert or wake it up.
// Pair it with a local stalled terminal in the same scene to confirm patrol still pushes.
import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, bootPatrolRig, claudeAt, hasForbiddenStepOneAction,
  pushTexts, stopWatchdogScenes, waitNextPatrolRound, waitUntil,
} from "../testing/watchdog-patrol-test-fixture.ts";
import { AGY_WORKING } from "../testing/watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STALLED_AT = NOW - 30 * MIN;
const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\n";

it("remote terminal without CPU measurement is treated as unknown; local stalled terminal still pushes", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("remote-box/t-remote-silent", {
        status_ms: STALLED_AT,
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
