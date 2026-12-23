// 验收测试：接口小文件自带的别名和说明词典键，命令工具不改任何文件就认。
// 在临时目录放一份命令工具和它依赖的包，只加一份契约小文件，再在本进程里跑副本的 runOrcaCli；仓库目录里不写任何 *.part.ts。
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { afterAll, beforeAll, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const COPIED = ["apps/cli", "packages/contract", "packages/host-runtime", "packages/i18n", "packages/leak-scan", "packages/outbound-args"];
// 借一个两种语言都有、跟接口自己的 summary 不同的现成词条。
const SUMMARY_KEY = "cli.help.command.doctor";
const PART = `import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
export const part = defineContractPart({
  contract: {
    workGroups: {
      partProbe: defineProcedure({
        method: "GET", path: "/work-groups/part-probe", summary: "Untranslated probe", description: "Probe", tags: ["work-groups"],
        access: { auth: "bearer", allowedIdentities: ["owner", "role"] }, cli: { exposeToAiCli: true },
      }).output(z.strictObject({ ok: z.boolean() })),
    },
  },
  cliAliases: { "workGroups.partProbe": [["work-group", "part-probe"], ["probe-part"]] },
  cliSummaryKeys: { "workGroups.partProbe": "${SUMMARY_KEY}" },
});
declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry { "work-groups/part-probe": typeof part }
}
`;

let root = "";
let cli: unknown = null;

async function linkDependencies(packageDir: string, scope = ""): Promise<void> {
  const from = join(REPO_ROOT, packageDir, "node_modules", scope);
  const to = join(root, packageDir, "node_modules", scope);
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      await linkDependencies(packageDir, name);
      continue;
    }
    const target = await realpath(join(from, name));
    const inRepo = relative(await realpath(REPO_ROOT), target);
    await symlink(COPIED.includes(inRepo) ? join(root, inRepo) : target, join(to, name));
  }
}

async function copyPackage(packageDir: string): Promise<void> {
  await cp(join(REPO_ROOT, packageDir), join(root, packageDir), {
    recursive: true,
    filter: (source) => !/\/node_modules$|\.test\.ts$|\/src\/.*\.part\.ts$/u.test(source),
  });
  const entries = await readdir(join(REPO_ROOT, packageDir));
  if (entries.includes("node_modules")) await linkDependencies(packageDir);
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orca-cli-parts-")));
  await Promise.all(COPIED.map(copyPackage));
  const partFile = join(root, "packages/contract/src/work-groups/part-probe.part.ts");
  await mkdir(dirname(partFile), { recursive: true });
  await writeFile(partFile, PART, "utf8");
  cli = await import(join(root, "apps/cli/src/index.ts"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function callCli(name: string, args: readonly unknown[]): unknown {
  const fn: unknown = typeof cli === "object" && cli !== null ? Reflect.get(cli, name) : null;
  if (typeof fn !== "function") throw new Error(`命令工具没有导出函数 ${name}`);
  return Reflect.apply(fn, undefined, args);
}

async function help(argv: readonly string[], lang: "zh" | "en"): Promise<string> {
  const written: string[] = [];
  const write = (text: string): void => {
    written.push(text);
  };
  const home = join(root, "home");
  const deps = callCli("createDefaultCliDeps", [{ env: { ORCA_LANG: lang }, homeDir: home, realHomeDir: home, writeStdout: write, writeStderr: write }]);
  expect(await callCli("runOrcaCli", [argv, deps])).toBe(0);
  return written.join("");
}

it("第 7 条：orca --help 里有小文件登记的命令、两个别名和翻译过的说明，中英文都对，不露出没翻译的原文", async () => {
  const zh = await help(["--help"], "zh");
  const en = await help(["--help"], "en");
  const lineOf = (text: string): string => text.split("\n").find((line) => line.startsWith("  work-groups part-probe")) ?? "<没有这条命令>";

  expect(lineOf(zh)).toBe(`  work-groups part-probe （别名：work-group part-probe, probe-part）  ${zhCnMessages[SUMMARY_KEY]}`);
  expect(lineOf(en)).toContain("work-group part-probe, probe-part");
  expect(lineOf(en)).toContain(enMessages[SUMMARY_KEY]);
  expect(`${zh}${en}`).not.toContain("Untranslated probe");
  expect(zh, "旧的别名还在").toContain("  agents list （别名：ls）  ");
});

it("第 7 条：用小文件登记的别名查帮助，说明也是翻译过的", async () => {
  const text = await help(["probe-part", "--help"], "zh");
  expect(text).toContain("orca work-groups part-probe (");
  expect(text).toContain(zhCnMessages[SUMMARY_KEY]);
  expect(text).toContain("GET /work-groups/part-probe");
});
