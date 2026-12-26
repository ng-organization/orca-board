// 验收补的测试（#1958，决定第 180 条）：不管传什么参数，除了等合并和 wait-all，别的命令都不放宽时限。
import { contract, listContractProcedures } from "@orca-board/contract";
import { expect, it } from "vitest";
import { resolveLongWaitTimeoutMs } from "./long-request.ts";

it("契约里的其他命令，带什么等待参数都不放宽", () => {
  const input = { wait: true, waitMinutes: 1_440, timeoutSeconds: 3_600 };
  const relaxed = listContractProcedures(contract)
    .map((entry) => entry.keyPath)
    .filter((keyPath) => resolveLongWaitTimeoutMs(keyPath.split("."), input) !== null);
  expect(relaxed.sort()).toEqual(["workGroups.merge", "workGroups.waitAll"]);
});
