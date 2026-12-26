// 验收补的测试（#1958）：等合并这条请求换了发法，隔离运行的端口守卫照样要过。
import { DEFAULT_SERVER_PORT, ORCA_ISOLATED_RUN_ENV } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { fetchWithHeadersTimeout } from "./long-request.ts";
import { OwnerCopyCollisionError } from "./owner-copy-guard.ts";

afterEach(() => { vi.unstubAllEnvs(); });

it("隔离运行里发往交办人那份端口的长请求在发出前就被拒", async () => {
  vi.stubEnv(ORCA_ISOLATED_RUN_ENV, "1");
  // 信号事先就是取消的：就算守卫没了，也不会真的连到交办人那份后台。
  const request = new Request(`http://127.0.0.1:${String(DEFAULT_SERVER_PORT)}/api/health`, { signal: AbortSignal.abort() });
  await expect(fetchWithHeadersTimeout(request, undefined, 1_000, 1_000)).rejects.toBeInstanceOf(OwnerCopyCollisionError);
});
