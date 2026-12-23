import { AgentIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { rollbackLaunchedRole } from "./work-group-launch-rollback.ts";

async function rollback(code: number) {
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal("t9");
  const logger = createNoopLogger();
  const herdrClient = { ...core.client, execOnMachine: () => Promise.resolve(fakeHcExecResult({ code, stderr: "rm: /work/dir: denied" })) };
  const leftovers = await rollbackLaunchedRole(
    { herdrClient, herdrDispatch: core.dispatch, logger, cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, herdrDispatch: core.dispatch, logger }) },
    "test_rollback",
    {
      staged: { dirPath: "/work/dir", devicePath: "/usr/bin", command: [], credentialFilePath: "/work/dir/credential.json", orcaScriptPath: "/work/dir/orca", settingsFilePath: "/work/dir/settings.json", providerEnv: {} },
      terminalAddress: "t9", agentId: AgentIdSchema.parse("m1:t9"), credentialRegistered: false, tracked: false,
    },
  );
  return { leftovers, terminals: (await core.client.listTerminals(true)).terminals.filter((terminal) => terminal.address === "t9" && terminal.state === "live") };
}

it("撤干净了什么都不剩；删目录的命令没成功就写明剩下角色目录，终端照样停掉", async () => {
  expect(await rollback(0)).toEqual({ leftovers: [], terminals: [] });
  expect(await rollback(1)).toEqual({ leftovers: ["role directory"], terminals: [] });
});
