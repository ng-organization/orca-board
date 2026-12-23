import { contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { routeCliArgv } from "./arg-router.ts";
import { DEFAULT_CLI_ALIASES, formatRootHelp, generateCliCommands } from "./generator.ts";

const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });

it("从契约生成 alerts rotate-vapid，指向 POST /alerts/push/rotate-vapid，只许 owner 调", () => {
  expect(commands.find((command) => command.keyPath === "alerts.rotateVapid")).toMatchObject({
    commandPath: ["alerts", "rotate-vapid"], allowedIdentities: ["owner"], method: "POST", httpPath: "/alerts/push/rotate-vapid",
  });
});

it("orca alerts rotate-vapid 路由到 alerts.rotateVapid，根帮助里列出这条命令", () => {
  expect(routeCliArgv(["alerts", "rotate-vapid"], commands)).toMatchObject({
    ok: true, match: { kind: "generated", command: { keyPath: "alerts.rotateVapid" } },
  });
  expect(formatRootHelp(commands, "v1-test")).toMatch(/^ {2}alerts rotate-vapid {2}/mu);
});
