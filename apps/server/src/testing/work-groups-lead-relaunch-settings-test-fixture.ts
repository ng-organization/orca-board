// 验收夹具：负责人换号重起以后，看新负责人自己的投放目录里设置文件、角色章程、权限规则是什么内容。真后台 + 假 herdr-core。
//
// 只看假核心收到的调用：file.write 写了哪些文件，terminal.run 给了什么命令和环境（PATH 第一段是投放目录）。
// 只认起终端那一刻已经写好的文件：AI 程序一启动就读它们，起来以后才补写的不算投放到。
import { posix } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import type { HerdrRunParams } from "../adapters/herdr-types.ts";
import { boot } from "./work-groups-805-test-fixture.ts";
import { stagedAssets } from "./work-groups-855-test-fixture.ts";
import { bootRelaunch, type LeadRun, type RelaunchRig } from "./work-groups-lead-relaunch-test-fixture.ts";
import { directOk, startDirect } from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { LEAD_ACCOUNT, supervisorToml } from "./work-groups-supervisor-test-fixture.ts";

const LEAD_NAME = "lead-settings";

/** 配置里写的负责人章程：跟自带的那份不同，重起时退回自带章程也看得出来。 */
export const LEAD_CHARTER = [
  "# Lead Charter For Relaunch",
  "- Keep every block of this issue within the scope written in the issue.",
  "- Hand over with links to the evidence, never with a bare summary.",
].join("\n");

export interface LeadProgram {
  readonly program: string;
  readonly model: string;
}

/** 造一次投放失败：`file` 是投放目录里的位置；`write` 是写文件被拒，`after-write` 是写进去以后再对它做的命令被拒。 */
interface StagingFault {
  readonly file: string;
  readonly step: "write" | "after-write";
  /** 真的拒掉了几次。 */
  refused: number;
}

export interface SettingsRig extends RelaunchRig {
  /** 从现在起，投放 `file` 这一步失败。 */
  readonly failStaging: (file: string, step: StagingFault["step"]) => StagingFault;
  /** 每次 terminal.run 到达时，假核心已经收到多少次 file.write。 */
  readonly writesBeforeRun: ReadonlyMap<HerdrRunParams, number>;
}

/** 负责人用 `lead` 这家程序、带自己的章程；起终端时顺手记下那一刻写过多少文件。 */
export async function bootWithCharter(lead: LeadProgram): Promise<SettingsRig> {
  const rig = await bootRelaunch();
  await rig.server.stop();
  rig.h.core.detach();
  const writesBeforeRun = new Map<HerdrRunParams, number>();
  const { client, dispatch } = rig.core;
  let fault: StagingFault | null = null;
  const refuse = (step: StagingFault["step"], words: readonly string[]): boolean => {
    const active = fault;
    if (active?.step !== step || !words.some((word) => word.includes(`/${active.file}`))) return false;
    active.refused += 1;
    return true;
  };
  const refusing: typeof client = {
    ...client,
    execOnMachine: (params) => (refuse("after-write", params.argv)
      ? Promise.reject(new Error("fake core refused machine.exec")) : client.execOnMachine(params)),
  };
  const recording: typeof dispatch = {
    ...dispatch,
    runTerminal: (params) => {
      writesBeforeRun.set(params, rig.h.spawn.writes.length);
      return dispatch.runTerminal(params);
    },
    writeFile: (params) => (refuse("write", [params.path]) || dispatch.writeFile === undefined
      ? Promise.reject(new Error("fake core refused file.write")) : dispatch.writeFile(params)),
  };
  const toml = [
    supervisorToml().replaceAll('machine_id = "m1"', 'machine_id = "hub-core-id"'),
    "[roles.lead]", `ai_program = "${lead.program}"`, `model = "${lead.model}"`, `account_alias = "${LEAD_ACCOUNT}"`,
    `charter = ${JSON.stringify(LEAD_CHARTER)}`, "",
  ].join("\n");
  const { server } = await boot(rig.h, toml, { client: refusing, dispatch: recording });
  const failStaging: SettingsRig["failStaging"] = (file, step) => {
    fault = { file, step, refused: 0 };
    return fault;
  };
  return { ...rig, server, writesBeforeRun, failStaging };
}

/** 后台直接起第一任负责人。工作目录给假核心报的那一个，重起时后台从旧终端上看到的也是它。 */
export async function startFirstLead(rig: SettingsRig): Promise<LeadRun> {
  const [existing] = (await rig.h.core.client.listTerminals(true)).terminals;
  if (existing === undefined) throw new Error("the fake core has no terminal to take the working directory from");
  directOk(await startDirect(rig.server, { name: LEAD_NAME, cwd: existing.cwd }), "workGroups.start");
  const lead = rig.h.spawn.started().find((run) => run.params.labels?.["orca.name"] === LEAD_NAME);
  if (lead === undefined) throw new Error("the first lead was never launched");
  return lead;
}

export interface StagedFile {
  /** 在投放目录里的位置。 */
  readonly path: string;
  /** 启动命令里指向它（或它上层目录）的参数，连同前面的参数名。 */
  readonly pointedBy: readonly string[];
  /** 账号、凭证、投放目录换成占位符，其余原样。 */
  readonly content: string;
}

/** 主控机临时目录里现有的全部文件与目录；投放目录都建在这下面。 */
export function stagedPaths(rig: SettingsRig): readonly string[] {
  return rig.h.spawn.leftovers(LOCAL_MACHINE_CODE, "/tmp");
}

export interface LeadFiles {
  readonly dir: string;
  /** 启动命令 `--settings` 指的那个文件；没指、或起终端时还没写好，都是 null。 */
  readonly settings: StagedFile | null;
  /** 装着配置里那份章程的文件；起终端时没有就是 null。 */
  readonly charter: StagedFile | null;
  /** 假设备上这个文件现在的内容（同样换过占位符）；已经不在时是 null。 */
  readonly contentNow: (file: StagedFile | null) => string | null;
}

/** 这位负责人起来那一刻，自己的投放目录里有什么。 */
export function filesOf(rig: SettingsRig, run: LeadRun): LeadFiles {
  expect(Object.keys(run.params.env ?? {}), "the new lead terminal must get its own staged directory and credential").toEqual(expect.arrayContaining(["PATH", "ORCA_TOKEN_FILE"]));
  const { dir, token } = stagedAssets(rig.h, run);
  const account = run.params.labels?.["orca.account"];
  if (account === undefined) throw new Error("the lead terminal has no orca.account label");
  const comparable = (text: string): string =>
    text.replaceAll(dir, "<role-dir>").replaceAll(token, "<credential>").replaceAll(account, "<account>");
  const written = new Map(
    rig.h.spawn.writes.slice(0, rig.writesBeforeRun.get(run.params))
      .filter((write) => write.machine === LOCAL_MACHINE_CODE && write.path.startsWith(`${dir}/`))
      .map((write) => [write.path, write.data.toString("utf8")]),
  );
  const { argv } = run.params;
  const staged = (path: string | undefined): StagedFile | null => {
    const content = path === undefined ? undefined : written.get(path);
    if (path === undefined || content === undefined) return null;
    const pointedBy = argv.flatMap((arg, i) => (path === arg || path.startsWith(`${arg}/`) ? [`${argv[i - 1] ?? ""} ${comparable(arg)}`] : []));
    return { path: posix.relative(dir, path), pointedBy, content: comparable(content) };
  };
  const settingsFlag = argv.indexOf("--settings");
  return {
    dir,
    settings: staged(settingsFlag < 0 ? undefined : argv[settingsFlag + 1]),
    charter: staged([...written].find(([, content]) => content.includes(LEAD_CHARTER))?.[0]),
    contentNow: (file) => {
      const node = file === null ? undefined : rig.h.spawn.devices.fs.get(LOCAL_MACHINE_CODE, posix.join(dir, file.path));
      return node?.kind === "file" ? comparable(node.data.toString("utf8")) : null;
    },
  };
}

const PermissionsSchema = z.looseObject({
  permissions: z.looseObject({ allow: z.array(z.string()), deny: z.array(z.string()) }),
});

/** 设置文件里的权限规则；文件没有、或里面没有这一节，都按「没有任何规则」算。 */
export function permissionsOf({ settings }: LeadFiles): { readonly allow: readonly string[]; readonly deny: readonly string[] } {
  const parsed = PermissionsSchema.safeParse(settings === null ? null : parseJson(settings.content, z.unknown()));
  return parsed.success ? parsed.data.permissions : { allow: [], deny: [] };
}
