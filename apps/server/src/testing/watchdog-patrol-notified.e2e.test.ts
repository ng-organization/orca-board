import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  FAST_PATROL_TOML, NOW, bootPatrolRig, claudeAt, herdrStatus, stopWatchdogScenes, waitNextPatrolRound, waitUntil,
} from "./watchdog-patrol-test-fixture.ts";
import { LIAISON_ERROR } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

it("状态提醒那一条没送到手机：不算报过，巡检照样推", async () => {
  const waitMinutes = (await loadOrchestrationConfig({ localOverrideToml: FAST_PATROL_TOML })).limits.parentWaitMinutes;
  const rig = await bootPatrolRig({
    toml: FAST_PATROL_TOML,
    terminals: [claudeAt("t-solo", { labels: { "orca.name": "solo-lost" } })],
  });
  const patrolMayRead = Promise.withResolvers<undefined>();
  rig.scene.client.readTerminalScreen = async () => {
    await patrolMayRead.promise;
    return { text: LIAISON_ERROR, complete: true, how: "fake-tail", why: null };
  };
  rig.inbox.script(400);
  await rig.scene.core.setStatus("t-solo", herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }), NOW);
  await waitUntil(() => { expect(rig.inbox.requests).toHaveLength(1); }, "等待状态提醒那一条发出、被推送服务拒绝");
  rig.inbox.script(201);
  patrolMayRead.resolve(undefined);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(1);
  rig.advanceMinutes(waitMinutes - 0.5);
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(1);
  rig.advanceMinutes(0.5);
  await waitUntil(() => { expect(rig.inbox.requests).toHaveLength(2); }, "等待巡检补推");
  await waitNextPatrolRound(rig.server);
  expect(rig.inbox.requests).toHaveLength(2);
});
