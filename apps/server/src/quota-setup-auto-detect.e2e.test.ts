// 验收测试：#1020（#1014 子单 2）AC1 的后台部分（起真实子进程跑 CLI 再起后台，按仓库规矩放 e2e 档、20 秒限时）：PATH 上有认得的查额度工具（假 cswap，吐公开标准格式 JSON）时，
// orca setup --non-interactive（文本与 --json）在隔离 ORCA_HOME 里自动写好 [providers.claude_code].quota_command；
// 再用同一个 ORCA_HOME 起后台，GET /quota 的 claude_code 为 status: "ok"，并读出假 cswap 报的那几个实测百分比。
// setup 用子进程跑本仓库的 apps/cli/src/bin.ts（不 import apps/cli，守跨包依赖边界），子进程环境只给临时 HOME / ORCA_HOME / XDG_*
// 与只含沙盒假命令和 /usr/bin:/bin 的 PATH（curl / wget / sudo / uv 换成一调用就记账的假命令），不碰交办人真实目录、配置或外网。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer } from "./index.ts";
import { accountOf, groupOf, measuredPcts } from "./quota-api-read-test-fixture.ts";
import { listQuota } from "./quota-api-test-fixture.ts";

const CLI_BIN = resolve(import.meta.dirname, "../../cli/src/bin.ts");
const SETUP = ["setup", "--non-interactive", "--skip-service", "--skip-tailscale", "--skip-pair", "--skip-claude-statusline"] as const;
const USED = { fiveHour: 37.5, sevenDay: 82 } as const;
const STANDARD_JSON = JSON.stringify({
  orcaQuotaSchemaVersion: 1,
  accounts: [{ accountId: "1", active: true, planLabel: "Pro", fiveHour: { status: "measured", usedPct: USED.fiveHour, resetsAt: null }, sevenDay: { status: "measured", usedPct: USED.sevenDay, resetsAt: null } }],
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Box {
  readonly home: string;
  readonly orcaHome: string;
  readonly fakeBin: string;
  readonly callLog: string;
  readonly env: Readonly<Record<string, string>>;
}

/** 一次性沙盒：临时 HOME / ORCA_HOME / 安装根 / XDG_*，PATH 只含沙盒假命令与 /usr/bin:/bin；假命令每次被调用都记一行。 */
function makeBox(): Box {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1020-setup-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const [home, orcaHome, fakeBin, callLog] = [join(root, "home"), join(root, "orca-home"), join(root, "fake-bin"), join(root, "calls.log")];
  for (const dir of [home, orcaHome, fakeBin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tool = (name: string, body: string): void => {
    writeFileSync(join(fakeBin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${callLog}'\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  };
  tool("hc", 'echo "hc 0.1.23"');
  tool("claude", 'echo "claude 1.0.0"');
  tool("codex", 'echo "codex 1.0.0"');
  tool("cswap", `printf '%s\\n' '${STANDARD_JSON}'`);
  for (const name of ["curl", "wget", "sudo", "uv", "pip", "pipx"]) tool(name, "exit 1");
  tool("tailscale", "exit 1");
  const env = {
    HOME: home, USER: "orca-verify", LOGNAME: "orca-verify", ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en",
    ORCA_INSTALL_ROOT: join(root, "install"), PATH: [fakeBin, "/usr/bin", "/bin"].join(delimiter),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
  };
  return { home, orcaHome, fakeBin, callLog, env };
}

interface SetupRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runSetup(box: Box, extra: readonly string[]): Promise<SetupRun> {
  return new Promise<SetupRun>((done, fail) => {
    const child = spawn(process.execPath, [CLI_BIN, ...SETUP, ...extra, "--orca-home", box.orcaHome], { cwd: box.home, env: box.env, stdio: ["ignore", "pipe", "pipe"] });
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", fail);
    child.once("exit", (code) => {
      done({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

const ConfigSchema = z.looseObject({ providers: z.looseObject({ claude_code: z.looseObject({ quota_command: z.array(z.string()) }).optional() }).optional() });
const configuredCommand = (box: Box): readonly string[] | null => {
  const file = join(box.orcaHome, "config", "config.toml");
  return existsSync(file) ? (ConfigSchema.parse(parseToml(readFileSync(file, "utf8"))).providers?.claude_code?.quota_command ?? null) : null;
};
const toolCalls = (box: Box): readonly string[] => (existsSync(box.callLog) ? readFileSync(box.callLog, "utf8").split("\n").filter((l) => /^(?:curl|wget|sudo|uv|pip|pipx) /u.test(l)) : []);

it.each([
  { label: "文本", flags: [] },
  { label: "--json", flags: ["--json"] },
])("AC1: orca setup --non-interactive（$label）在隔离 ORCA_HOME 自动写好 claude_code 的 quota_command 后，同一 ORCA_HOME 起后台，GET /quota 的 claude_code 为 ok 且读出实测百分比", async ({ flags }) => {
  const box = makeBox();
  const setup = await runSetup(box, flags);
  expect(setup.exitCode, `${setup.stdout}\n${setup.stderr}`).toBe(0);
  expect(flags.length === 0 || parseJson(setup.stdout, z.looseObject({ ok: z.boolean() })).ok, setup.stdout).toBe(true);
  expect(configuredCommand(box), setup.stdout).toEqual([join(box.fakeBin, "cswap"), "list", "--json"]);
  expect(toolCalls(box)).toEqual([]);

  const server = await startServer({ configOptions: { env: { ORCA_HOME: box.orcaHome, ORCA_PORT: "0" }, homeDir: box.home }, herdrClient: createStubHerdrClient(), boardDistDir: "" });
  cleanups.push(() => server.stop());
  const group = groupOf(await listQuota(server), "claude_code");
  expect({ status: group["status"], reason: group["unavailableReason"] }, JSON.stringify(group)).toEqual({ status: "ok", reason: null });
  expect(measuredPcts(accountOf(group, "1"))).toEqual([USED.fiveHour, USED.sevenDay]);
});
