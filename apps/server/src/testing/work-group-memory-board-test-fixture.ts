// 工作组测试共用夹具：不起后台、不落盘，只在内存里搭起工作组服务要用的存储、凭证、事件与看板服务。
// 要测的服务（createWorkGroupService、createQuestionService、createHttpApp……）由测试自己拿这几样去建。
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAuthService, type AuthService } from "../service/auth-service.ts";
import { createBoardService, type BoardService } from "../service/board-service.ts";
import { createBoardEventBus, type BoardEventBus } from "../service/event-bus.ts";

interface MemoryBoard {
  readonly store: StoragePort;
  readonly authService: AuthService;
  readonly ownerToken: string;
  readonly eventBus: BoardEventBus;
  /** 还没启动：测试建好自己的服务之后再 `start()`。 */
  readonly boardService: BoardService;
  /** 停看板服务、关库；自己建的服务先关，再调它。 */
  readonly close: () => Promise<void>;
}

/** 项目解析把所有目录都认成「其他」，查不到远端仓库。 */
export function createMemoryBoard(herdrClient: HerdrClientPort, logger: ServerLogger = createNoopLogger()): MemoryBoard {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const close = async (): Promise<void> => {
    await boardService.stop();
    store.close();
  };
  return { store, authService, ownerToken, eventBus, boardService, close };
}
