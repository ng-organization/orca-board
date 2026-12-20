// #978 验收预写（验收标准 3：生命周期安全；验收标准 4：真机隔离核对）：orca setup 改 settings.json 时保留其他键、statusLine 的
// padding / refreshInterval / hideVimModeIndicator、dotfiles 软链与缩进换行，包装脚本 0700，重跑幂等不覆盖 previousStatusLine；
// orca uninstall（含服务用自定义 ORCA_STATE_DIR 而终端没设、以及不带 --purge）精确还原 settings.json，使用者手动改过就绝不覆盖，
// 状态文件丢失还原不了时保留包装脚本并报 warn；orca doctor 核对权限、所指文件与状态目录一致性，且绝不输出原命令或本机路径；
// 隔离运行只动 <ORCA_HOME>/claude，不跟继承来的 CLAUDE_CONFIG_DIR 走，绝不碰本机真实 ~/.claude/settings.json 与 ~/.local/bin/orca-claude-statusline。
// 全部经 runOrcaCli 跑在 setup-doctor.integration-helper.ts 的一次性隔离安装里，共用桩见 statusline-world.integration-helper.ts。
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { CLAUDE_STATUSLINE_WRAPPER_BIN_NAME } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { CLI_EXIT_CODES, parseSystemdUnitEnvironmentFile } from "../index.ts";
import { anomalies, disposeWorlds, findCheck, isPass, parseDoc, readText, runCli, writeText, type CheckView, type CliRun } from "../testing/setup-doctor.integration-helper.ts";
import {
  SETUP_CHECK_ID, byteView, createStatuslineWorld, managedCommand, parseObject, previousStatusLine, readSettingsText, runSetup, runStatusCommand, settingsLink,
  statusPayload, statuslineChecks, useRealNode, writeSettings, type StatuslineWorld,
} from "./statusline-world.integration-helper.ts";

afterEach(disposeWorlds);

const PREV_MARK = "prev-cmd-978-marker";
const PREV_COMMAND = String.raw`printf '%s\n' "${PREV_MARK} it's"; head -c 12; echo`;
const KEPT_STATUS = { type: "command", padding: 2, refreshInterval: 5, hideVimModeIndicator: true };
const ORIGINAL_STATUS = { ...KEPT_STATUS, command: PREV_COMMAND };
const OTHER_KEYS = { env: { VERIFY_978_FLAG: "on" }, model: "verify-model", permissions: { allow: ["Bash(ls:*)"], deny: [] }, theme: "dark" };
const SETTINGS = { ...OTHER_KEYS, statusLine: ORIGINAL_STATUS };
const OWNER_HOME = userInfo().homedir;
const OWNER_WRAPPER = join(OWNER_HOME, ".local", "bin", CLAUDE_STATUSLINE_WRAPPER_BIN_NAME);
const OWNER_SETTINGS = join(OWNER_HOME, ".claude", "settings.json");
const outOf = (run: CliRun): string => `${run.stdout}\n${run.stderr}`;
const modeOf = (filePath: string): number => statSync(filePath).mode & 0o777;
const ownerWrapperStamp = (): string => (existsSync(OWNER_WRAPPER) ? String(lstatSync(OWNER_WRAPPER).mtimeMs) : "absent");

async function managedWorld(settings = SETTINGS): Promise<StatuslineWorld> {
  const w = await createStatuslineWorld();
  await writeSettings(w, settings);
  const setup = await runSetup(w);
  expect(isPass(findCheck(setup.doc, SETUP_CHECK_ID)?.status ?? "missing"), setup.run.stdout).toBe(true);
  return w;
}

// ---------- AC3：orca setup ----------
it("AC3 orca setup：保留其他键与 statusLine 的 padding / refreshInterval / hideVimModeIndicator，保持 dotfiles 软链与缩进换行，包装脚本 0700，重跑幂等不覆盖 previousStatusLine", async () => {
  const w = await createStatuslineWorld();
  await writeSettings(w, SETTINGS, { indent: "\t", viaDotfiles: true });
  const link = settingsLink(w);
  expect(link).not.toBeNull();
  const first = await runSetup(w);
  expect(isPass(findCheck(first.doc, SETUP_CHECK_ID)?.status ?? "missing"), first.run.stdout).toBe(true);
  const text = await readSettingsText(w);
  const managed = await managedCommand(w);
  expect(managed).toContain(CLAUDE_STATUSLINE_WRAPPER_BIN_NAME);
  expect(parseObject(text)).toEqual({ ...OTHER_KEYS, statusLine: { ...KEPT_STATUS, command: managed } });
  expect(text).toBe(`${JSON.stringify(parseObject(text), null, "\t")}\n`);
  expect({ link: settingsLink(w), wrapperMode: modeOf(w.wrapperFile), previous: await previousStatusLine(w) }).toEqual({ link, wrapperMode: 0o700, previous: ORIGINAL_STATUS });
  const second = await runSetup(w);
  expect(isPass(findCheck(second.doc, SETUP_CHECK_ID)?.status ?? "missing"), second.run.stdout).toBe(true);
  expect({ text: await readSettingsText(w), link: settingsLink(w), wrapperMode: modeOf(w.wrapperFile), previous: await previousStatusLine(w) })
    .toEqual({ text, link, wrapperMode: 0o700, previous: ORIGINAL_STATUS });
});

// ---------- AC3：orca uninstall ----------
it("AC3 orca uninstall（不带 --purge）：服务用自定义 ORCA_STATE_DIR 而终端没设该变量时，仍把 settings.json 精确恢复原样", async () => {
  const w = await createStatuslineWorld();
  const original = await writeSettings(w, SETTINGS);
  await runSetup(w, { ORCA_STATE_DIR: join(w.sb.root, "custom-state") });
  expect(await managedCommand(w)).toContain(CLAUDE_STATUSLINE_WRAPPER_BIN_NAME);
  const run = await runCli(w.sb, w.host, ["uninstall", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(CLI_EXIT_CODES.OK);
  expect(await readSettingsText(w)).toBe(original);
});

it("AC3 orca uninstall --purge：原来没有 statusLine 时卸载后删掉 statusLine 键，其余内容、缩进与 dotfiles 软链原样", async () => {
  const w = await createStatuslineWorld();
  const original = await writeSettings(w, OTHER_KEYS, { indent: 4, viaDotfiles: true });
  const link = settingsLink(w);
  await runSetup(w);
  expect(await managedCommand(w)).toContain(CLAUDE_STATUSLINE_WRAPPER_BIN_NAME);
  const run = await runCli(w.sb, w.host, ["uninstall", "--purge", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(CLI_EXIT_CODES.OK);
  expect({ text: await readSettingsText(w), link: settingsLink(w) }).toEqual({ text: original, link });
});

it("AC3 orca uninstall：使用者后来手动改过 statusLine 时绝不覆盖", async () => {
  const w = await managedWorld();
  const mine = await writeSettings(w, { ...OTHER_KEYS, statusLine: { type: "command", command: "my-own-statusline --fresh", padding: 0 } });
  await runCli(w.sb, w.host, ["uninstall", "--yes"]);
  expect(await readSettingsText(w)).toBe(mine);
});

it("AC3 orca uninstall：状态文件丢失导致还原失败时保留包装脚本不删并报 warn，状态栏照常按原命令输出", async () => {
  const w = await managedWorld();
  const managed = await managedCommand(w);
  await useRealNode(w);
  await rm(w.stateFile);
  const run = await runCli(w.sb, w.host, ["uninstall", "--yes"]);
  expect(existsSync(w.wrapperFile), outOf(run)).toBe(true);
  expect(outOf(run)).toMatch(/status\s*line|statusline|状态栏/iu);
  expect(await managedCommand(w)).toBe(managed);
  const stdin = statusPayload();
  expect(byteView(runStatusCommand(w, managed, stdin))).toEqual(byteView(runStatusCommand(w, PREV_COMMAND, stdin)));
});

// ---------- AC3：orca doctor ----------
/** doctor 输出里不许出现的东西：原命令（含其中的标记）与状态栏相关的本机路径；状态栏检查项本身不许带任何本机路径。 */
function doctorLeaks(w: StatuslineWorld, runs: readonly CliRun[], checks: readonly CheckView[]): readonly string[] {
  const all = runs.map(outOf).join("\n");
  const statusText = [...checks.map((c) => c.text), ...all.split("\n").filter((line) => /status_?line/iu.test(line))].join("\n");
  return [
    ...[PREV_MARK, w.claudeDir, w.wrapperFile, w.stateFile].filter((needle) => all.includes(needle)).map((needle) => `output: ${needle}`),
    ...[w.sb.root, OWNER_HOME].filter((needle) => statusText.includes(needle)).map((needle) => `statusline check: ${needle}`),
  ];
}

async function runDoctor(w: StatuslineWorld): Promise<{ readonly checks: readonly CheckView[]; readonly doc: unknown; readonly leaks: readonly string[] }> {
  const [json, text] = [await runCli(w.sb, w.host, ["doctor", "--json"]), await runCli(w.sb, w.host, ["doctor"])];
  const doc = parseDoc(json.stdout);
  const checks = statuslineChecks(doc);
  return { checks, doc, leaks: doctorLeaks(w, [json, text], checks) };
}

it("AC3 orca doctor：健康时状态栏各项检查都通过，--json 与文本输出都不含原命令与本机路径", async () => {
  const w = await managedWorld();
  const { checks, leaks } = await runDoctor(w);
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.filter((c) => !isPass(c.status))).toEqual([]);
  expect(leaks).toEqual([]);
});

async function driftServiceStateDir(w: StatuslineWorld): Promise<void> {
  const envFile = parseSystemdUnitEnvironmentFile(await readText(w.host.serviceFile)) ?? "";
  const kept = (await readText(envFile)).split("\n").filter((line) => line.length > 0 && !line.startsWith("ORCA_STATE_DIR="));
  await writeText(envFile, `${[...kept, `ORCA_STATE_DIR=${join(w.sb.root, "drifted-state")}`].join("\n")}\n`, 0o600);
}

it.each([
  { label: "包装脚本权限放宽成 0755", inject: (w: StatuslineWorld): Promise<void> => chmod(w.wrapperFile, 0o755) },
  { label: "包装脚本所指的 bridge.ts 不存在", inject: (w: StatuslineWorld): Promise<void> => rm(w.bridgeLink) },
  { label: "包装脚本所指的 Node 不存在", inject: (w: StatuslineWorld): Promise<void> => rm(join(w.sb.versionDir, "bin", "node")) },
  { label: "包装脚本内嵌的状态目录与服务实际状态目录不一致", inject: driftServiceStateDir },
  { label: "状态文件丢失", inject: (w: StatuslineWorld): Promise<void> => rm(w.stateFile) },
])("AC3 orca doctor：$label 时状态栏检查报异常，且输出仍不含原命令与本机路径", async ({ inject }) => {
  const w = await managedWorld();
  await inject(w);
  const { checks, doc, leaks } = await runDoctor(w);
  expect(anomalies(doc).filter((c) => /status_?line/iu.test(c.id)).length, JSON.stringify(checks)).toBeGreaterThan(0);
  expect(leaks).toEqual([]);
});

// ---------- AC4：真机隔离核对 ----------
it("AC4 隔离运行（ORCA_HOME + ORCA_ISOLATED_RUN=1）：setup 只改 <ORCA_HOME>/claude，不跟继承来的 CLAUDE_CONFIG_DIR 走，绝不碰本机真实 Claude Code 设置与包装脚本", async () => {
  const w = await createStatuslineWorld();
  await writeSettings(w, SETTINGS);
  const inheritedFile = join(w.sb.root, "inherited-claude", "settings.json");
  const inherited = `${JSON.stringify(SETTINGS, null, 2)}\n`;
  await writeText(inheritedFile, inherited);
  const ownerBefore = ownerWrapperStamp();
  const setup = await runSetup(w, { CLAUDE_CONFIG_DIR: join(w.sb.root, "inherited-claude") });
  expect(isPass(findCheck(setup.doc, SETUP_CHECK_ID)?.status ?? "missing"), setup.run.stdout).toBe(true);
  expect(await managedCommand(w)).toContain(CLAUDE_STATUSLINE_WRAPPER_BIN_NAME);
  expect({ inherited: await readText(inheritedFile), wrapperInside: w.wrapperFile.startsWith(`${w.sb.root}/`) && existsSync(w.wrapperFile) })
    .toEqual({ inherited, wrapperInside: true });
  const ownerSettingsTouched = existsSync(OWNER_SETTINGS) && readFileSync(OWNER_SETTINGS, "utf8").includes(w.sb.root);
  expect({ ownerWrapper: ownerWrapperStamp(), ownerSettingsTouched }).toEqual({ ownerWrapper: ownerBefore, ownerSettingsTouched: false });
});
