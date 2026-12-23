// 安装时选哪份工具、认哪份私人词配置。只解析路径，不打包、不写文件。
// 只替换 node:fs/promises 的 stat 三处：系统目录里的 git、gh、gitleaks 当作不存在（不然总是先找到系统自带的，
// 轮不到测试摆的假工具，拦没拦都看不出来）；临时目录的上级当作 root 独占（/tmp 人人可写，不然摆什么都不可信）；
// 指定的一个文件可以当作是别的账号的（测试进程改不了属主）。
// 几样工具是同时校验的：一样被拒，调用就算完，同时起的 gitleaks 试查还在后台跑。所以要核的是「别的工具被拒」时，
// 一律用 resolveRejected，它传的是轻的 gitleaks 替身，不让真扫描堆到后面的测试头上（#1586）。
import type * as FsPromises from "node:fs/promises";
import type { PathLike } from "node:fs";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, relative } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createIsolatedToolBin, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { writePrivateConfig } from "./installed-shims-test-fixture.ts";
import { resolveAllInstallPaths, type InstallShimsParams, type ResolvedInstallPaths } from "./shim-installer-paths.ts";
import { verifyGitleaksBinary } from "./shim-probes.ts";

const fakeFs = vi.hoisted(() => ({ trustedRoot: "", foreignFile: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const stat = async (path: PathLike): Promise<unknown> => {
    const text = String(path);
    if (/^(?:\/usr\/bin|\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/(?:git|gh|gitleaks)$/u.test(text)) {
      throw Object.assign(new Error(`ENOENT: ${text}`), { code: "ENOENT" });
    }
    const info = await actual.stat(path);
    if (text === fakeFs.foreignFile) return Object.assign(info, { uid: info.uid + 1 + (process.getuid?.() ?? 0) });
    const isAncestor = fakeFs.trustedRoot.startsWith(text === "/" ? text : `${text}/`);
    return isAncestor ? Object.assign(info, { uid: 0, gid: 0, mode: 0o40755 }) : info;
  };
  return { ...actual, stat };
});

const TOOL_NAMES = ["git", "gh", "gitleaks"] as const;
type ToolName = (typeof TOOL_NAMES)[number];

let root: string;
let bashPath: string;
let realGitleaks: string;
let lightGitleaks: string;
let trustedDir: string;
let privateConfig: string;

/** 能通过版本校验的工具；gitleaks 转给真的，密钥试查也能过。只有「该不该信」这一层能把它们挡下来。 */
async function writeWorkingTool(dir: string, name: ToolName, comment = ""): Promise<string> {
  await mkdir(dir, { recursive: true });
  const body = { git: "echo 'git version 2.50.0'", gh: "echo 'gh version 2.80.0 (test)'", gitleaks: `exec '${realGitleaks}' "$@"` };
  await writeExecutableScript(join(dir, name), `#!${bashPath}\n${comment}${body[name]}\n`);
  return join(dir, name);
}

async function writeAllTools(dirName: string, comment = ""): Promise<string> {
  const dir = join(root, dirName);
  for (const name of TOOL_NAMES) await writeWorkingTool(dir, name, comment);
  return dir;
}

beforeAll(async () => {
  root = await createGuardTempDir("orca-installer-paths-");
  fakeFs.trustedRoot = root;
  const tools = await createIsolatedToolBin({ dir: join(root, "tool-bin"), hostEnv: process.env, includeGitleaks: true });
  if (tools.gitleaksPath === null) throw new Error("测试环境缺少 gitleaks");
  realGitleaks = tools.gitleaksPath;
  bashPath = join(tools.binDir, "bash");
  privateConfig = join(root, "private.toml");
  await writePrivateConfig(privateConfig);
  trustedDir = await writeAllTools("trusted-bin");
  lightGitleaks = join(root, "light-gitleaks");
  const probeReport = JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: 1, StartColumn: 7 }]);
  await writeExecutableScript(lightGitleaks, `#!${bashPath}\nif [ "$1" = version ]; then echo 8.30.0; else echo '${probeReport}'; fi\n`);
  // 替身自己过不了校验的话，会抢在要核的原因前面报错
  const lightError = await verifyGitleaksBinary(lightGitleaks, root, {});
  if (lightError !== null) throw new Error(`轻的 gitleaks 替身过不了校验：${lightError}`);
});

afterAll(async () => {
  await removeGuardTempDir(root);
});

function resolvePaths(
  params: InstallShimsParams,
  env: Readonly<Record<string, string>> = {},
): Promise<ResolvedInstallPaths> {
  return resolveAllInstallPaths({
    bashBin: bashPath,
    privateConfig,
    binDir: join(root, "target-bin"),
    installDir: join(root, "target-install"),
    cwd: root,
    env: { PATH: trustedDir, HOME: join(root, "home"), ...env },
    ...params,
  });
}

/** 核「被拒」：没点名要核 gitleaks 的，都用轻的替身；params 里自己写了 gitleaksBin 就以它为准。 */
function resolveRejected(params: InstallShimsParams): Promise<ResolvedInstallPaths> {
  return resolvePaths({ gitleaksBin: lightGitleaks, ...params });
}

function toolsIn(dir: string): Partial<ResolvedInstallPaths> {
  return { realGit: join(dir, "git"), realGh: join(dir, "gh"), gitleaksBin: join(dir, "gitleaks") };
}

it("不跟着调用方的 ORCA_BOARD_REAL_GIT、ORCA_BOARD_REAL_GH、ORCA_BOARD_GITLEAKS_BIN 选工具", async () => {
  const callerDir = await writeAllTools("caller-bin");
  const paths = await resolvePaths({}, {
    ORCA_BOARD_REAL_GIT: join(callerDir, "git"),
    ORCA_BOARD_REAL_GH: join(callerDir, "gh"),
    ORCA_BOARD_GITLEAKS_BIN: join(callerDir, "gitleaks"),
  });
  expect(paths).toMatchObject({ ...toolsIn(trustedDir), nodeBin: process.execPath });
});

it("没指定 bash 时自己找到一份系统里能用的，不用 PATH 里排在前面、人人可写目录里的", async () => {
  const dir = join(root, "caller-bash-bin");
  await mkdir(dir);
  await writeExecutableScript(join(dir, "bash"), `#!${bashPath}\necho 'GNU bash, version 5.2.0'\n`);
  await chmod(dir, 0o777);
  const env = { PATH: [dir, trustedDir].join(delimiter), HOME: join(root, "home") };
  const paths = await resolveAllInstallPaths({ privateConfig, cwd: root, env });
  expect(paths.bashBin).toMatch(/^\/.*\/bash$/u);
  expect(paths.bashBin).not.toBe(join(dir, "bash"));
});

it("自动发现时跳过排在前面的、人人可写目录和相对路径目录里的工具；只剩它们时报错点名原因", async () => {
  const untrustedDir = await writeAllTools("untrusted-bin");
  await chmod(untrustedDir, 0o777);
  // 相对路径从进程的当前目录算起，要真能走到假工具，跳没跳过才看得出来
  const relativeDir = relative(process.cwd(), await writeAllTools("caller-relative-bin"));
  const fakesFirst = [relativeDir, untrustedDir].join(delimiter);
  expect(await resolvePaths({}, { PATH: [fakesFirst, trustedDir].join(delimiter) })).toMatchObject(toolsIn(trustedDir));

  for (const [key, name] of [["realGit", "git"], ["realGh", "gh"], ["gitleaksBin", "gitleaks"]] as const) {
    const rest = Object.fromEntries(Object.entries(toolsIn(trustedDir)).filter(([field]) => field !== key));
    // 轮到 gitleaks 自己被拒时不指定它；另外两次用轻的替身，不在后台留下真扫描
    const params = key === "gitleaksBin" ? rest : { ...rest, gitleaksBin: lightGitleaks };
    await expect(resolvePaths(params, { PATH: fakesFirst })).rejects.toThrow(
      new RegExp(`未找到可信的.*${join(untrustedDir, name)}（.*other 写权限`, "u"),
    );
  }
});

it("自动发现时跳过排在前面的：软链所在目录可信、指到的文件在人人可写目录里", async () => {
  const untrustedDir = await writeAllTools("untrusted-targets");
  await chmod(untrustedDir, 0o777);
  const linkDir = join(root, "trusted-links");
  await mkdir(linkDir);
  for (const name of TOOL_NAMES) await symlink(join(untrustedDir, name), join(linkDir, name));
  expect(await resolvePaths({}, { PATH: [linkDir, trustedDir].join(delimiter) })).toMatchObject(toolsIn(trustedDir));
});

it("自动发现时跳过排在前面的：目录可信但工具是假货", async () => {
  const brokenDir = join(root, "trusted-broken");
  await mkdir(brokenDir);
  for (const name of TOOL_NAMES) {
    // 报得出版本号的只有 gitleaks，但它查什么都说没有
    await writeExecutableScript(join(brokenDir, name), `#!${bashPath}\nif [ "$1" = version ]; then echo 8.30.0; else echo "[]"; fi\n`);
  }
  expect(await resolvePaths({}, { PATH: [brokenDir, trustedDir].join(delimiter) })).toMatchObject(toolsIn(trustedDir));
});

it("重装时自动发现跳过排在前面的旧替身：带标记的，和目标位置那份没标记的，都不当成真工具", async () => {
  const padding = `# ${"x".repeat(5_000)}\n`;
  const markedDir = join(root, "marked-shims");
  await writeWorkingTool(markedDir, "git", `${padding}# check-git-push.mjs\n`);
  await writeWorkingTool(markedDir, "gh", `${padding}# check-outbound-github.mjs\n`);
  const binDir = join(root, "reinstall-bin");
  await writeWorkingTool(binDir, "git");
  await writeWorkingTool(binDir, "gh");
  const paths = await resolvePaths({ binDir }, { PATH: [binDir, markedDir, trustedDir].join(delimiter) });
  expect(paths).toMatchObject({ realGit: join(trustedDir, "git"), realGh: join(trustedDir, "gh") });

  await expect(resolveRejected({ binDir, realGit: join(binDir, "git") })).rejects.toThrow(/真 git .*替身自身/u);
  await expect(resolveRejected({ binDir, realGh: join(binDir, "gh") })).rejects.toThrow(/真 gh .*替身自身/u);
  await expect(resolveRejected({ realGit: join(markedDir, "git") })).rejects.toThrow(/真 git .*替身自身/u);
  await expect(resolveRejected({ realGh: join(markedDir, "gh") })).rejects.toThrow(/真 gh .*替身自身/u);
});

it.each([
  { key: "realGit", script: "echo NOT_GIT", reason: /git 可执行文件无效/u },
  { key: "realGh", script: "echo NOT_REAL_GH", reason: /gh 可执行文件无效/u },
  { key: "nodeBin", script: "echo NOT_NODE", reason: /node 可执行文件无效/u },
  { key: "bashBin", script: "echo NOT_BASH_BUT_SH", reason: /bash 可执行文件无效/u },
  { key: "gitleaksBin", script: "echo NOT_GITLEAKS", reason: /gitleaks 可执行文件无效/u },
  // 会报版本号，但查什么都说没有
  { key: "gitleaksBin", script: 'if [ "$1" = version ]; then echo 8.30.0; else echo "[]"; fi', reason: /未能检出测试密钥/u },
])("显式指定的 $key 是假货（$script）时拒绝", async ({ key, script, reason }) => {
  const fake = join(root, "fake-tool");
  await writeExecutableScript(fake, `#!${bashPath}\n${script}\n`);
  await expect(resolveRejected({ [key]: fake })).rejects.toThrow(reason);
});

it.each([
  { key: "realGit", name: "git" },
  { key: "realGh", name: "gh" },
  { key: "gitleaksBin", name: "gitleaks" },
] as const)("显式指定的 $name 人人可写、不存在时都拒绝", async ({ key, name }) => {
  const tool = await writeWorkingTool(join(root, "writable-tools"), name);
  await chmod(tool, 0o777);
  await expect(resolveRejected({ [key]: tool })).rejects.toThrow(/other 写权限/u);
  await expect(resolveRejected({ [key]: `${tool}-missing` })).rejects.toThrow(/不存在或不可执行/u);
});

const EXPLICIT_RUNTIMES = [
  { key: "nodeBin", output: "v26.0.0" },
  { key: "bashBin", output: "GNU bash, version 5.2.0" },
] as const;

it.each(EXPLICIT_RUNTIMES)("显式指定的 $key 平常能用", async ({ key, output }) => {
  const tool = join(root, `explicit-${key}`);
  await writeExecutableScript(tool, `#!${bashPath}\necho '${output}'\n`);
  expect(await resolvePaths({ [key]: tool })).toMatchObject({ [key]: tool });
});

it.each(EXPLICIT_RUNTIMES)("显式指定的 $key 人人可写时拒绝", async ({ key, output }) => {
  const tool = join(root, `writable-${key}`);
  await writeExecutableScript(tool, `#!${bashPath}\necho '${output}'\n`);
  await chmod(tool, 0o777);
  await expect(resolveRejected({ [key]: tool })).rejects.toThrow(/other 写权限/u);
});

it("用当前的 node 时，它的属主不是 root 也不是自己就拒绝；没指定和指定成当前这份都一样", async () => {
  fakeFs.foreignFile = await realpath(process.execPath);
  try {
    await expect(resolvePaths({})).rejects.toThrow(/当前 node 属主不可信.*uid=/u);
    await expect(resolvePaths({ nodeBin: process.execPath })).rejects.toThrow(/当前 node 属主不可信.*uid=/u);
  } finally {
    fakeFs.foreignFile = "";
  }
  expect((await resolvePaths({})).nodeBin).toBe(process.execPath);
});

const PRIVATE_FILE = "orca-board/gitleaks-private.toml";

it.each([
  { name: "只设 HOME", env: {}, expected: `home/.config/${PRIVATE_FILE}`, decoys: ["home/gitleaks-private.toml"] },
  {
    name: "XDG_CONFIG_HOME 是绝对路径",
    env: { XDG_CONFIG_HOME: "<root>/xdg" },
    expected: `xdg/${PRIVATE_FILE}`,
    decoys: [`home/.config/${PRIVATE_FILE}`],
  },
  {
    name: "XDG_CONFIG_HOME 是相对路径",
    env: { XDG_CONFIG_HOME: "rel" },
    expected: `home/.config/${PRIVATE_FILE}`,
    decoys: [`rel/${PRIVATE_FILE}`],
  },
  {
    name: "设了 ORCA_HOME",
    env: { ORCA_HOME: "<root>/orca" },
    expected: `home/.config/${PRIVATE_FILE}`,
    decoys: ["orca/config/gitleaks-private.toml", "orca/gitleaks-private.toml"],
  },
  {
    name: "设了 ORCA_BOARD_PRIVATE_GITLEAKS",
    env: { ORCA_BOARD_PRIVATE_GITLEAKS: "<root>/custom/words.toml" },
    expected: "custom/words.toml",
    decoys: [`home/.config/${PRIVATE_FILE}`],
  },
])("传了别的目录、没传 --private-config、$name 时，写死的私人词配置就是该在的那份；那份没了就拒装并写明位置", async (item) => {
  const caseRoot = join(root, `private-${item.name.replaceAll(" ", "-")}`);
  const expected = join(caseRoot, item.expected);
  for (const file of [expected, ...item.decoys.map((decoy) => join(caseRoot, decoy))]) await writePrivateConfig(file);
  const env = Object.fromEntries(
    Object.entries({ HOME: "<root>/home", ...item.env }).map(([key, value]) => [key, value.replace("<root>", caseRoot)]),
  );
  const resolveDefault = (): Promise<ResolvedInstallPaths> =>
    resolveAllInstallPaths({
      bashBin: bashPath,
      binDir: join(caseRoot, "other-bin"),
      installDir: join(caseRoot, "other-install"),
      cwd: caseRoot,
      env: { PATH: trustedDir, ...env },
    });
  expect((await resolveDefault()).privateConfig).toBe(expected);
  await writeFile(expected, "# 一条规则都没有\n", "utf8");
  await expect(resolveDefault()).rejects.toThrow("未包含任何 [[rules]] 规则");
  await rm(expected);
  await expect(resolveDefault()).rejects.toThrow(expected);
});

it("经软链指定的工具也按它指向的文件查权限", async () => {
  const dir = await writeAllTools("linked-tools");
  await chmod(join(dir, "gh"), 0o777);
  const link = join(dirname(dir), "gh-link");
  await symlink(join(dir, "gh"), link);
  await expect(resolveRejected({ realGh: link })).rejects.toThrow(/other 写权限/u);
});
