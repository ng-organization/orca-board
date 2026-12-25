// 换号重起测试共用夹具：直接调 relaunchQuotaExhaustedLead 的验收测试，从这里拿跟宿主打交道的那几项入参。
// 重起多要后台接线、或假核心要多补能力时只改这里，测试本身不动。
import { onTestFinished } from "vitest";
import type { HerdrWire } from "../adapters/herdr/herdr-wire-test-fixture.ts";
import type { HerdrSendParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { WorkGroupCleanupTracker } from "../service/work-group-cleanup.ts";
import { createLeadLauncher } from "../service/work-group-lead-launch.ts";
import type { relaunchQuotaExhaustedLead } from "../service/work-group-supervisor-relaunch.ts";
import type { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "./work-group-spawn-core-test-fixture.ts";

type RelaunchInput = Parameters<typeof relaunchQuotaExhaustedLead>[0];

/** `wire` 是接在 `core` 上的假连接：发出去的话从它走，断言也看它。投放要假设备来答，后台要给凭证、收尾登记和地址。 */
export function relaunchHostInput(core: FakeWorkGroupCore, wire: HerdrWire): Pick<RelaunchInput, "herdrClient" | "herdrDispatch" | "launchWiring"> {
  const spawn = new SpawnCore(core);
  const logger = createNoopLogger();
  const board = createMemoryBoard(spawn.client, logger);
  onTestFinished(() => board.close());
  const herdrDispatch = { ...spawn.dispatch, sendToTerminal: (params: HerdrSendParams) => wire.dispatch.sendToTerminal(params) };
  return {
    herdrClient: spawn.client, herdrDispatch,
    launchWiring: {
      leadLauncher: createLeadLauncher({ herdrClient: spawn.client, herdrDispatch, logger }), authService: board.authService,
      cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: spawn.client, authService: board.authService, logger }),
      getApiBaseUrl: () => "local-api", logger,
    },
  };
}
