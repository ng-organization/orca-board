// 安装记下的位置要经得起平常的变动：hc 照记的位置真跑得起来、fnm 的临时目录没了、程序挪了地方、PATH 里有相对目录。
import { execFile } from "node:child_process";
import { mkdir, rename, symlink, unlink } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWorld,
  disposeWorlds,
  fakeCommand,
  findCheck,
  parseDoc,
  runCli,
  writeText,
  type FakeHost,
  type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const SETUP = ["setup", "--non-interactive", "--json"] as const;
const DOCTOR = ["doctor", "--json"] as const;
const NARROW_PATH = "/usr/bin:/bin";
const AI_BINS = ["agy", "claude", "codex"] as const;

function usePath(sb: Sandbox, ...dirs: readonly string[]): void {
  const pathText = dirs.join(delimiter);
  sb.env["PATH"] = pathText;
  vi.stubEnv("PATH", pathText);
}

async function installAiPrograms(sb: Sandbox, dir: string): Promise<void> {
  for (const bin of AI_BINS) await fakeCommand(sb, bin, `echo "${bin} 1.0.0"`, dir);
}

/** 共用夹具只按名字在 PATH 里找命令；这里让带绝对路径的 hc 真按那个路径执行，才测得出用没用记下的位置。 */
function runHcByRecordedPath(host: FakeHost): void {
  const original = host.adapter.runCommand.bind(host.adapter);
  vi.spyOn(host.adapter, "runCommand").mockImplementation((bin, args, timeoutMs, options) => {
    if (!isAbsolute(bin) || basename(bin) !== "hc") return original(bin, args, timeoutMs, options);
    return new Promise((done) => {
      execFile(bin, [...args], (err, stdout, stderr) => {
        done({ exitCode: err === null ? 0 : 1, stdout, stderr, timedOut: false, spawnErrorCode: null });
      });
    });
  });
}

async function checkStatus(sb: Sandbox, host: FakeHost, argv: readonly string[], id: RegExp): Promise<string | undefined> {
  const run = await runCli(sb, host, argv);
  return findCheck(parseDoc(run.stdout), id)?.status;
}

async function checkStatuses(sb: Sandbox, host: FakeHost, argv: readonly string[], ids: readonly string[]): Promise<Record<string, string | undefined>> {
  const doc = parseDoc((await runCli(sb, host, argv)).stdout);
  return Object.fromEntries(ids.map((id) => [id, findCheck(doc, new RegExp(`^${id}$`, "u"))?.status]));
}

it("四个程序只装在 nvm 目录里：安装时每一项都认得出，PATH 收窄后体检照记的位置跑得起来", async () => {
  const { sb, host } = await createWorld({ ai: [], hc: null });
  const nvmBin = join(sb.home, ".nvm", "versions", "node", "v22.1.0", "bin");
  await installAiPrograms(sb, nvmBin);
  await fakeCommand(sb, "hc", 'echo "hc 0.1.23"', nvmBin);
  runHcByRecordedPath(host);

  const setup = await checkStatuses(sb, host, SETUP, ["hc_version", "ai_programs", "claude_statusline"]);
  usePath(sb, NARROW_PATH);
  const doctor = await checkStatuses(sb, host, DOCTOR, ["hc_version", "ai_programs"]);

  expect({ setup, doctor }).toEqual({
    setup: { hc_version: "pass", ai_programs: "pass", claude_statusline: "pass" },
    doctor: { hc_version: "pass", ai_programs: "pass" },
  });
});

it("记过自定义目录以后，PATH 收窄了再跑一遍安装，照记的位置认得出", async () => {
  const { sb, host } = await createWorld({ ai: [], hc: null });
  const customDir = join(sb.root, "custom-bin");
  await installAiPrograms(sb, customDir);
  await fakeCommand(sb, "hc", 'echo "hc 0.1.23"', customDir);
  runHcByRecordedPath(host);
  usePath(sb, customDir, sb.env["PATH"] ?? "");
  await runCli(sb, host, SETUP);

  usePath(sb, NARROW_PATH);

  expect(await checkStatuses(sb, host, SETUP, ["hc_version", "ai_programs"])).toEqual({ hc_version: "pass", ai_programs: "pass" });
});

it("herdr.bin 写的 hc 找不到时，体检不拿 PATH 里另一个 hc 顶上", async () => {
  const { sb, host } = await createWorld();
  runHcByRecordedPath(host);
  const statuses: (string | undefined)[] = [];
  for (const configured of ["/nonexistent/hc", "my-hc"]) {
    await writeText(sb.configFile, `[herdr]\nbin = "${configured}"\n`);
    statuses.push(await checkStatus(sb, host, DOCTOR, /^hc_version$/u));
  }
  expect(statuses).toEqual(["fail", "fail"]);
});

it("在 fnm 的终端里安装，那个终端的临时目录没了以后，体检仍认得出", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const installation = join(sb.home, ".local", "share", "fnm", "node-versions", "v22.1.0", "installation");
  const multishell = join(sb.root, "run", "fnm_multishells", "123_456");
  await installAiPrograms(sb, join(installation, "bin"));
  await mkdir(dirname(multishell), { recursive: true });
  await symlink(installation, multishell);
  sb.env["FNM_MULTISHELL_PATH"] = multishell;
  usePath(sb, join(multishell, "bin"), sb.env["PATH"] ?? "");
  await runCli(sb, host, SETUP);

  await unlink(multishell);
  delete sb.env["FNM_MULTISHELL_PATH"];
  usePath(sb, NARROW_PATH);

  expect(await checkStatus(sb, host, DOCTOR, /^ai_programs$/u)).toBe("pass");
});

it("记下的位置已经没有程序了，体检接着在 PATH 里找，不说没装", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const [oldDir, newDir] = [join(sb.root, "old-bin"), join(sb.root, "new-bin")];
  const basePath = sb.env["PATH"] ?? "";
  await installAiPrograms(sb, oldDir);
  usePath(sb, oldDir, basePath);
  await runCli(sb, host, SETUP);

  await rename(oldDir, newDir);
  usePath(sb, newDir, basePath);
  const run = await runCli(sb, host, DOCTOR);
  const text = findCheck(parseDoc(run.stdout), /^ai_programs$/u)?.text ?? "";

  expect(AI_BINS.filter((bin) => !text.includes(join(newDir, bin))), text).toEqual([]);
});

it("PATH 里有相对目录时，安装写出来的配置仍读得了", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const localBin = join(sb.root, "node_modules", ".bin");
  await installAiPrograms(sb, localBin);
  usePath(sb, relative(process.cwd(), localBin), sb.env["PATH"] ?? "");
  await runCli(sb, host, SETUP);

  expect(await checkStatus(sb, host, DOCTOR, /^config$/u)).toBe("pass");
});

it("[ai_programs] 写错时，中文界面的报错不夹英文原文", async () => {
  const { sb, host } = await createWorld();
  sb.env["ORCA_LANG"] = "zh-CN";
  const texts: string[] = [];
  for (const line of ['gemini = "/opt/gemini"', 'claude = "claude"']) {
    await writeText(sb.configFile, `[ai_programs]\n${line}\n`);
    texts.push(findCheck(parseDoc((await runCli(sb, host, DOCTOR)).stdout), /^config$/u)?.text ?? "");
  }
  expect(texts[0]).toContain("未识别");
  expect(texts.join("\n")).not.toMatch(/Unrecognized key|must be/u);
});
