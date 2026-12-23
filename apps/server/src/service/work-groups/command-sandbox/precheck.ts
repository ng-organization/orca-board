// 带沙箱起审查之前，在要起它的那台电脑上查的几样（#1505）：按顺序查，头一样不过就停，每次现查、不存结果。
// 原因只回固定的几种，不带路径、报错原文和设置内容（ADR 0032 第 3.7 节）。
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

interface ExecResult {
  /** 超时、被停掉是 null。 */
  readonly code: number | null;
  readonly stdout: string;
}

interface CommandSandboxCheckInput {
  /** 一次只跑一个程序，不经过 shell。 */
  readonly exec: (argv: readonly string[]) => Promise<ExecResult>;
  /** 没有这个文件回 null；有但读不了就抛错。 */
  readonly readTextFile: (path: string) => Promise<string | null>;
  readonly adapter: string;
  readonly cwd: string | undefined;
  /** 这次用的那个号的设置目录。 */
  readonly claudeConfigDir: string;
}

type CommandSandboxRefusal =
  | "not_claude"
  | "no_working_directory"
  | "not_macos"
  | "claude_version_unknown"
  | "claude_too_old"
  | "user_settings_unreadable"
  | "user_proxy_port"
  | "user_settings_conflict"
  | "sandbox_exec_failed";

/** 再低就不藏密钥。 */
const MIN_CLAUDE_VERSION = [2, 1, 341] as const;

const MANAGED_SETTINGS_DIR = "/Library/Application Support/ClaudeCode";

const HookEventsSchema = z.object({
  PreToolUse: z.array(z.object({ matcher: z.string().optional() })).optional(),
});
type HookEvents = z.infer<typeof HookEventsSchema>;

const HooksFileSchema = z.object({ hooks: HookEventsSchema.optional() });

const SettingsSchema = HooksFileSchema.extend({
  sandbox: z.object({
    excludedCommands: z.array(z.string()).optional(),
    network: z.object({ httpProxyPort: z.unknown(), socksProxyPort: z.unknown() }).partial().optional(),
  }).optional(),
  enabledPlugins: z.record(z.string(), z.unknown()).optional(),
});

const InstalledPluginsSchema = z.object({
  plugins: z.record(z.string(), z.array(z.object({ installPath: z.string() }))),
});

const PluginHooksSchema = z.union([z.string(), HookEventsSchema]);
const PluginManifestSchema = z.object({
  name: z.string().optional(),
  hooks: z.union([PluginHooksSchema, z.array(PluginHooksSchema)]).optional(),
});

/** 设置没查成。没查成不等于没有，一律算没过。 */
class SettingsUnreadableError extends Error {}

async function checkClaudeVersion({ exec }: CommandSandboxCheckInput): Promise<CommandSandboxRefusal | null> {
  const { code, stdout } = await exec(["claude", "--version"]);
  const version = /^(\d+)\.(\d+)\.(\d+)/u.exec(stdout)?.slice(1).map(Number);
  if (code !== 0 || version === undefined) return "claude_version_unknown";
  const difference = MIN_CLAUDE_VERSION.map((min, index) => (version[index] ?? 0) - min).find((part) => part !== 0) ?? 0;
  return difference < 0 ? "claude_too_old" : null;
}

async function readJson<T>({ readTextFile }: CommandSandboxCheckInput, path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const text = await readTextFile(path);
    return text === null ? null : parseJson(text, schema);
  } catch (err: unknown) {
    throw new SettingsUnreadableError("A Claude settings file could not be read", { cause: err });
  }
}

/** 目录不在就是空的；在、却列不出来，算没查成。 */
async function findFiles({ exec }: CommandSandboxCheckInput, dir: string, ...filter: readonly string[]): Promise<readonly string[]> {
  const present = await exec(["test", "-e", dir]);
  if (present.code === 1) return [];
  const found = await exec(["find", "-L", dir, ...filter]);
  if (present.code !== 0 || found.code !== 0) throw new SettingsUnreadableError("A Claude settings directory could not be listed");
  return found.stdout.split("\n").filter((line) => line !== "").toSorted();
}

/**
 * 「项目本机」那份放在仓库根目录；在工作树里起的，放在主检出的根目录（https://code.claude.com/docs/en/settings）。
 * 起的那个目录里的也读：旧版本留下的 Claude 还认。
 */
async function localSettingsRoots({ exec }: CommandSandboxCheckInput, cwd: string): Promise<readonly string[]> {
  const { code, stdout } = await exec(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (code === 128) return [cwd]; // 不是 git 仓库
  const [topLevel = "", commonDir = ""] = stdout.split("\n");
  if (code !== 0 || topLevel === "" || commonDir === "") throw new SettingsUnreadableError("The main checkout could not be located");
  return [cwd, topLevel, ...(posix.basename(commonDir) === ".git" ? [posix.dirname(commonDir)] : [])];
}

/** matcher 怎么认，照 https://code.claude.com/docs/en/hooks#matcher-patterns；写坏的正则当成管。 */
function managesBash({ PreToolUse = [] }: HookEvents): boolean {
  return PreToolUse.some(({ matcher = "" }) => {
    if (matcher === "" || matcher === "*") return true;
    if (/^[\w\-\s,|]*$/u.test(matcher)) return matcher.split(/[,|]/u).some((name) => name.trim() === "Bash");
    try {
      return new RegExp(matcher).test("Bash");
    } catch (err: unknown) {
      if (err instanceof SyntaxError) return true;
      throw err;
    }
  });
}

async function readManifest(input: CommandSandboxCheckInput, pluginDir: string) {
  return readJson(input, posix.join(pluginDir, ".claude-plugin/plugin.json"), PluginManifestSchema);
}

/** 一个插件的钩子能写在两处：`hooks/hooks.json`，和 `plugin.json` 的 `hooks`（路径、直接写、或两样混着的一串）。 */
async function pluginManagesBash(input: CommandSandboxCheckInput, pluginDir: string, manifest: z.infer<typeof PluginManifestSchema> | null): Promise<boolean> {
  for (const declared of ["hooks/hooks.json", manifest?.hooks ?? []].flat()) {
    const events = typeof declared === "string"
      ? (await readJson(input, posix.join(pluginDir, declared), HooksFileSchema))?.hooks
      : declared;
    if (events !== undefined && managesBash(events)) return true;
  }
  return false;
}

type EnabledPlugins = Readonly<Record<string, unknown>>;

/** 放在 skills 目录里的、从 claude.ai 同步来的插件：没写明关掉就算开着。 */
async function unlistedPluginManagesBash(input: CommandSandboxCheckInput, cwd: string, enabledPlugins: EnabledPlugins): Promise<boolean> {
  const roots = [
    ["skills-dir", posix.join(input.claudeConfigDir, "skills")],
    ["skills-dir", posix.join(cwd, ".claude/skills")],
    ["synced", posix.join(input.claudeConfigDir, "plugins/synced")],
  ] as const;
  for (const [origin, root] of roots) {
    for (const manifestPath of await findFiles(input, root, "-path", "*/.claude-plugin/plugin.json")) {
      const dir = posix.dirname(posix.dirname(manifestPath));
      const manifest = await readManifest(input, dir);
      const isOff = enabledPlugins[`${manifest?.name ?? posix.basename(dir)}@${origin}`] === false;
      if (!isOff && await pluginManagesBash(input, dir, manifest)) return true;
    }
  }
  return false;
}

/** 从市场装的插件：写明开着才算。 */
async function marketplacePluginManagesBash(input: CommandSandboxCheckInput, enabledPlugins: EnabledPlugins): Promise<boolean> {
  const ids = Object.keys(enabledPlugins).filter((id) => enabledPlugins[id] !== false && !/@(?:skills-dir|synced|inline)$/u.test(id));
  if (ids.length === 0) return false;
  const installed = await readJson(input, posix.join(input.claudeConfigDir, "plugins/installed_plugins.json"), InstalledPluginsSchema);
  const installs = ids.map((id) => installed?.plugins[id] ?? []);
  // 开着却没有安装记录的，有几种情况 Claude 照样会加载，看不到它带什么钩子。
  if (installs.some((records) => records.length === 0)) throw new SettingsUnreadableError("An enabled plugin has no install record");
  for (const { installPath } of installs.flat()) {
    if (await pluginManagesBash(input, installPath, await readManifest(input, installPath))) return true;
  }
  return false;
}

/** 使用者的设置里有两样压不住：他的钩子会盖掉我们改写的命令，再碰上排除名单，命令就在沙箱外跑；自己的代理不管我们的拒绝名单。 */
async function checkUserSettings(input: CommandSandboxCheckInput, cwd: string): Promise<CommandSandboxRefusal | null> {
  const localRoots = await localSettingsRoots(input, cwd);
  // 从低到高排：同一个插件，后面那份说了算。
  const paths = new Set([
    posix.join(input.claudeConfigDir, "settings.json"),
    posix.join(cwd, ".claude/settings.json"),
    ...localRoots.map((root) => posix.join(root, ".claude/settings.local.json")),
    posix.join(MANAGED_SETTINGS_DIR, "managed-settings.json"),
    ...await findFiles(input, posix.join(MANAGED_SETTINGS_DIR, "managed-settings.d"), "-maxdepth", "1", "-name", "[!.]*.json"),
  ]);
  const settings: z.infer<typeof SettingsSchema>[] = [];
  for (const path of paths) settings.push(await readJson(input, path, SettingsSchema) ?? {});

  if (settings.some(({ sandbox }) => (sandbox?.network?.httpProxyPort ?? sandbox?.network?.socksProxyPort ?? null) !== null)) return "user_proxy_port";
  if (settings.every(({ sandbox }) => (sandbox?.excludedCommands ?? []).length === 0)) return null;
  if (settings.some(({ hooks }) => hooks !== undefined && managesBash(hooks))) return "user_settings_conflict";
  const enabledPlugins = Object.fromEntries(settings.flatMap((one) => Object.entries(one.enabledPlugins ?? {})));
  const isManagedByPlugin = await unlistedPluginManagesBash(input, cwd, enabledPlugins) || await marketplacePluginManagesBash(input, enabledPlugins);
  return isManagedByPlugin ? "user_settings_conflict" : null;
}

/** 真关一次：谁都写得进的目录，关起来以后写不进，才说明是沙箱挡的。外面已经套了一层时退出码是 71，不是 1。 */
async function sandboxExecWorks({ exec }: CommandSandboxCheckInput): Promise<boolean> {
  const target = `/private/tmp/orca-sandbox-check.${randomUUID()}`;
  const probe = await exec(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny file-write*)", "/usr/bin/touch", target]);
  const written = await exec(["test", "-e", target]);
  if (written.code !== 1) await exec(["rm", "-f", target]);
  return probe.code === 1 && written.code === 1;
}

export async function checkCommandSandbox(
  input: CommandSandboxCheckInput,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: CommandSandboxRefusal }> {
  const refuse = (reason: CommandSandboxRefusal) => ({ ok: false, reason }) as const;
  if (input.adapter !== "builtin:claude_code") return refuse("not_claude");
  if (input.cwd === undefined) return refuse("no_working_directory");
  if ((await input.exec(["uname", "-s"])).stdout.trim() !== "Darwin") return refuse("not_macos");
  const versionRefusal = await checkClaudeVersion(input);
  if (versionRefusal !== null) return refuse(versionRefusal);
  try {
    const settingsRefusal = await checkUserSettings(input, input.cwd);
    if (settingsRefusal !== null) return refuse(settingsRefusal);
  } catch (err: unknown) {
    if (err instanceof SettingsUnreadableError) return refuse("user_settings_unreadable");
    throw err;
  }
  return await sandboxExecWorks(input) ? { ok: true } : refuse("sandbox_exec_failed");
}
