// @vitest-environment happy-dom
import { DeviceIdSchema } from "@orca-board/contract";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { SERVER_MS } from "../../testing/board-alerts/board-alerts-data-test-fixture.ts";
import { API_ORIGIN, createAlertsFakeServer } from "../../testing/board-alerts/board-alerts-server-test-fixture.ts";
import { useDevicesController } from "./use-devices-controller.ts";

const PHONE_ID = DeviceIdSchema.parse("dev:0194c0a1b2c30009");

it("发测试提醒时后台说版本对不上（426）：交给全局处理一次，这一行的「发送中」清掉", async () => {
  const server = createAlertsFakeServer();
  server.setTestPushReply(PHONE_ID, { kind: "http_error", httpStatus: 426, code: "CONTRACT_VERSION_MISMATCH" });
  const held = server.holdNext("POST", "/api/alerts/push/test");
  const apiBundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-test", fetch: server.fetch });
  let versionMismatches = 0;
  const { result } = renderHook(() => useDevicesController({
    apiBundle, now: () => SERVER_MS, onUnauthorized: () => undefined, onVersionMismatch: () => { versionMismatches += 1; },
  }));

  act(() => { result.current.sendTestPush(PHONE_ID); });
  await waitFor(() => { expect(result.current.testPushStates[PHONE_ID], "先显示发送中").toBeDefined(); });
  held.release();

  await waitFor(() => { expect(result.current.testPushStates[PHONE_ID]).toBeUndefined(); });
  expect(versionMismatches).toBe(1);
});
