// 电脑总览接口在命令行这边看不看得到（只读接口小单的标准 5）。
// `orca` 的根帮助不分身份，交办人命令（exposeToOwnerCli）也列在同一份里给 AI 看，所以两个开关都不能开。
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcedureAccessSchema, ProcedureCliSchema, contract, listContractProcedures } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { generateCliCommands } from "../api-definition/generator.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const DefSchema = z.object({
  route: z.looseObject({ method: z.string(), path: z.string() }),
  meta: z.looseObject({ access: ProcedureAccessSchema, cli: ProcedureCliSchema }),
});

async function rootHelp(): Promise<string> {
  const out: string[] = [];
  const home = join(tmpdir(), "orca-machine-overview-help-home");
  const deps = createDefaultCliDeps({ env: {}, homeDir: home, realHomeDir: home, writeStdout: (text) => { out.push(text); }, writeStderr: () => undefined });
  expect(await runOrcaCli(["--help"], deps)).toBe(0);
  return out.join("");
}

it("[标准 5] workGroups.machineOverview 是 GET /machine-overview，只给交办人；命令列表和帮助里没有它", async () => {
  const entry = listContractProcedures(contract).find((found) => found.keyPath === "workGroups.machineOverview");
  expect(entry, "接口清单里还没有 workGroups.machineOverview").toBeDefined();
  const { route, meta } = DefSchema.parse(entry?.procedure["~orpc"]);

  expect([route.method, route.path]).toEqual(["GET", "/machine-overview"]);
  expect(meta.access).toEqual({ auth: "bearer", allowedIdentities: ["owner"] });
  expect(meta.cli).toEqual({ exposeToAiCli: false, exposeToOwnerCli: false });
  expect(generateCliCommands(contract).map((command) => command.keyPath)).not.toContain("workGroups.machineOverview");
  expect(await rootHelp()).not.toContain("machine-overview");
});
