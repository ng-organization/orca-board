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
