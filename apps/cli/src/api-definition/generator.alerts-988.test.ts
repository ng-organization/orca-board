// #988 验收测试（标准 2 的命令行部分）：alerts.rotateVapid 开了 exposeToOwnerCli，
// generateCliCommands(contract) 生成 `alerts rotate-vapid`，只许交办人（owner）调；`orca alerts rotate-vapid` 能路由到它，根帮助里列出。
// 放在 apps/cli：packages/contract 按依赖规矩不许引用 apps/*，契约侧的检查在 packages/contract/src/testing/alerts-contract-988.test.ts。
import { contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { routeCliArgv } from "./arg-router.ts";
import { DEFAULT_CLI_ALIASES, formatRootHelp, generateCliCommands } from "./generator.ts";

it("标准2：generateCliCommands(contract) 生成 alerts rotate-vapid，指向 POST /alerts/push/rotate-vapid，只许 owner 调", () => {
  const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const rotate = commands.find((command) => command.keyPath === "alerts.rotateVapid");
  expect(
    rotate === undefined
      ? null
      : { commandPath: rotate.commandPath, allowedIdentities: rotate.allowedIdentities, method: rotate.method, httpPath: rotate.httpPath },
  ).toEqual({ commandPath: ["alerts", "rotate-vapid"], allowedIdentities: ["owner"], method: "POST", httpPath: "/alerts/push/rotate-vapid" });
});

it("标准2：orca alerts rotate-vapid 路由到 alerts.rotateVapid，根帮助里列出这条命令", () => {
  const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const routed = routeCliArgv(["alerts", "rotate-vapid"], commands);
  expect(routed.ok && routed.match.kind === "generated" ? routed.match.command.keyPath : routed).toBe("alerts.rotateVapid");
  expect(formatRootHelp(commands, "v1-988").split("\n").some((line) => line.startsWith("  alerts rotate-vapid  "))).toBe(true);
});
