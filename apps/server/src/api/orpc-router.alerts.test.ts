import { CONTRACT_VERSION, DeviceIdSchema } from "@orca-board/contract";
import { call } from "@orpc/server";
import { expect, it, onTestFinished } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createMemoryBoard } from "../service/board-service-memory-test-fixture.ts";
import { createBrowserKeys } from "../testing/web-push-test-fixture.ts";
import { createOrpcRouter } from "./orpc-router.ts";
import type { RequestContext } from "./orpc-shared.ts";

it("没接提醒服务时，六个提醒接口都回 503 BACKEND_UNAVAILABLE", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  onTestFinished(() => { store.close(); });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const context: RequestContext = {
    authorizationHeader: `Bearer ${authService.ensureOwnerToken()}`,
    contractVersionHeader: CONTRACT_VERSION,
    lastEventIdHeader: undefined,
    signal: undefined,
  };
  const { alerts } = createOrpcRouter({ authService, boardService: createMemoryBoard().service, logger });
  const endpoint = "https://web.push.apple.com/abc";
  const keys = createBrowserKeys();

  const unavailable = { code: "BACKEND_UNAVAILABLE", status: 503 };
  await expect(call(alerts.getPushConfig, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.subscribePush, { endpoint, keys }, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.unsubscribePush, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.sendTestPush, { deviceId: DeviceIdSchema.parse("dev:some-phone") }, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.rotateVapid, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.reportPresence, { visible: true }, { context })).rejects.toMatchObject(unavailable);
});
