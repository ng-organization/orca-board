// #978 验收预写共用桩（CLI 侧）：在 setup-doctor.integration-helper.ts 的一次性隔离安装上补齐 Claude Code 状态栏相关布置——
// 版本目录 app/ 下放 bridge.ts 软链（指回仓库里的 packages/host-runtime/src/claude-statusline/bridge.ts）、
// 隔离 Claude 配置目录 <ORCA_HOME>/claude 下的 settings.json（可选做成 dotfiles 软链）、带相对路径脚本的项目目录与家目录下的小文件；
// 并按 Claude Code 的跑法（/bin/bash -c <statusLine.command>，同一 stdin、环境与工作目录）跑状态栏命令、收集原始字节。
// 对实现只认小单写明的黑盒约定：包装脚本 <binDir>/orca-claude-statusline、状态文件 <stateDir>/claude-statusline-state.json、
// 转存目录 <stateDir>/claude-session-quota/、setup 步骤 id 为 claude_statusline、doctor 检查项 id 含 statusline。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { parseJson } from "@orca-board/contract";
import { resolveInstallPaths, resolveRuntimePaths } from "@orca-board/host-runtime";
import { z } from "zod";
import { createWorld, listChecks, parseDoc, runCli, writeText, type CheckView, type CliRun, type FakeHost, type Sandbox, type WorldOptions } from "../testing/setup-doctor.integration-helper.ts";
import { BRIDGE_REL, REPO_ROOT } from "./statusline-bridge.integration-helper.ts";

const SESSION_ID = "verify-978-cli-session";
export const SETUP_CHECK_ID = /claude[_-]?statusline/iu;

export interface StatuslineWorld {
  readonly sb: Sandbox;
  readonly host: FakeHost;
  readonly claudeDir: string;
  readonly settingsFile: string;
  readonly wrapperFile: string;
  readonly stateFile: string;
  readonly quotaFile: string;
  readonly bridgeLink: string;
  readonly projectDir: string;
}

export async function createStatuslineWorld(opts: WorldOptions = {}): Promise<StatuslineWorld> {
  const { sb, host } = await createWorld(opts);
  const bridgeLink = join(sb.versionDir, "app", BRIDGE_REL);
  await mkdir(dirname(bridgeLink), { recursive: true });
  await symlink(join(REPO_ROOT, BRIDGE_REL), bridgeLink);
  const install = resolveInstallPaths({ env: sb.env, homeDir: sb.home });
  const runtime = resolveRuntimePaths({ env: sb.env, homeDir: sb.home });
  const [claudeDir, projectDir] = [join(sb.orcaHome, "claude"), join(sb.root, "project")];
  await mkdir(claudeDir, { recursive: true });
  await writeText(join(projectDir, "scripts", "status.sh"), "#!/bin/bash\nprintf 'rel[%s][%s]\\n' \"$1\" \"$2\"\n", 0o755);
  await writeText(join(sb.home, "statusline", "note.txt"), "home note line\n");
  return {
    sb, host, claudeDir, settingsFile: join(claudeDir, "settings.json"), wrapperFile: install.claudeStatuslineWrapperFile,
    stateFile: runtime.claudeStatuslineStateFile, quotaFile: join(runtime.claudeSessionQuotaDir, `${SESSION_ID}.json`), bridgeLink, projectDir,
  };
}

export type JsonObject = Record<string, unknown>;
export interface SettingsWriteOptions { readonly indent?: string | number; readonly viaDotfiles?: boolean }

/** 写 settings.json（标准 JSON 排版 + 末尾换行），viaDotfiles 时真身放在 dotfiles 目录、settings.json 是相对软链；返回写入的原文。 */
export async function writeSettings(w: StatuslineWorld, value: JsonObject, opts: SettingsWriteOptions = {}): Promise<string> {
  const text = `${JSON.stringify(value, null, opts.indent ?? 2)}\n`;
  if (opts.viaDotfiles !== true) {
    await rm(w.settingsFile, { force: true });
    await writeFile(w.settingsFile, text, "utf8");
    return text;
  }
  const realFile = join(w.sb.root, "dotfiles", "claude", "settings.json");
  await writeText(realFile, text);
  await symlink(relative(w.claudeDir, realFile), w.settingsFile);
  return text;
}

export const readSettingsText = (w: StatuslineWorld): Promise<string> => readFile(w.settingsFile, "utf8");
export const parseObject = (text: string): JsonObject => parseJson(text, z.record(z.string(), z.unknown()));
export const settingsLink = (w: StatuslineWorld): string | null => (lstatSync(w.settingsFile).isSymbolicLink() ? readlinkSync(w.settingsFile) : null);

const ManagedSettingsSchema = z.looseObject({ statusLine: z.looseObject({ type: z.literal("command"), command: z.string().min(1) }) });
export async function managedCommand(w: StatuslineWorld): Promise<string> {
  return parseJson(await readSettingsText(w), ManagedSettingsSchema).statusLine.command;
}

const StateFileSchema = z.looseObject({ previousStatusLine: z.record(z.string(), z.unknown()).nullable() });
export async function previousStatusLine(w: StatuslineWorld): Promise<JsonObject | null> {
  return parseJson(await readFile(w.stateFile, "utf8"), StateFileSchema).previousStatusLine;
}

export async function runSetup(w: StatuslineWorld, env: Readonly<Record<string, string>> = {}): Promise<{ readonly run: CliRun; readonly doc: unknown }> {
  const run = await runCli(w.sb, w.host, ["setup", "--non-interactive", "--json"], env);
  return { run, doc: parseDoc(run.stdout) };
}

export const statuslineChecks = (doc: unknown): readonly CheckView[] => listChecks(doc).filter((c) => /status_?line/iu.test(c.id));

/** 换上真 Node：版本目录 bin/node 改成指向当前 Node 的软链（setup 跑完再换，免得替身运行时复制整份 Node）。 */
export async function useRealNode(w: StatuslineWorld): Promise<void> {
  const nodeFile = join(w.sb.versionDir, "bin", "node");
  await rm(nodeFile, { force: true });
  await symlink(process.execPath, nodeFile);
}

/** 一份 statusLine stdin：session_id + 两个额度窗口，夹带中文与表情等多字节字符；filler 用来把体积撑大。 */
export function statusPayload(filler = ""): Buffer {
  const rateLimits = { five_hour: { used_percentage: 33.3, resets_at: 1_797_000_000 }, seven_day: { used_percentage: 77.7, resets_at: 1_797_400_000 } };
  const note = `${String.fromCodePoint(0x72_b6, 0x60_01, 0x68_0f)} ✓ \u{1f680} naïve`;
  return Buffer.from(JSON.stringify({ session_id: SESSION_ID, note, rate_limits: rateLimits, filler }), "utf8");
}

export interface StatusRun { readonly code: number | null; readonly stdout: Buffer; readonly stderr: Buffer }

export function runStatusCommand(w: StatuslineWorld, command: string, stdin: Buffer): StatusRun {
  const env = { PATH: w.sb.env["PATH"] ?? "/usr/bin:/bin", HOME: w.sb.home, COLUMNS: "137", LINES: "41", TERM: "xterm-256color" };
  const res = spawnSync("/bin/bash", ["-c", command], { cwd: w.projectDir, env, input: stdin, timeout: 4_000, maxBuffer: 64 * 1024 * 1024 });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** 逐字节比较用的视图：退出码、stdout 长度 + SHA-256 + 开头一段（latin1 保住每个字节）、stderr 全文。 */
export function byteView(run: StatusRun): JsonObject {
  return {
    code: run.code, stdoutBytes: run.stdout.length, stdoutSha256: createHash("sha256").update(run.stdout).digest("hex"),
    stdoutHead: run.stdout.subarray(0, 400).toString("latin1"), stderr: run.stderr.toString("latin1"),
  };
}
