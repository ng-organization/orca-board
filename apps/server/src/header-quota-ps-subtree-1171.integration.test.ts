// 验收测试：#1171 第 2 条（接口层，真进程树）。只看外面看得到的：真后台 + 假 herdr-core（header-telemetry-940-test-fixture.ts），只经 HTTP
// 调 GET /quota/agents/{agentId}。复现 macOS 上的毛病：本测试进程的 PATH 最前面放一个假 pgrep（按开关文件回退出码 1 空输出，
// 或退出码 3 报错），ps 用本机真的；每个 agy 终端的 pid 是真起的三层进程树的根（根 → 包装进程 → agy），
// config.toml 里 agy 的 quota_command 指向吐 agy-swap list --json 的假命令，runningInstances[].pid 是 agy 那一层的 PID。
// 终端都没打 orca.account 标签。造数里的邮箱、别名、路径是假隐私串，响应里一个都不能有。
// （Linux 上后台按 /proc 收进程树、不调 pgrep，这里照样该绿；回退 ps 的平台无关版本见 quota-agent-ps-subtree-1171.test.ts。）
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, findQuotaLeakViolations, type GetAgentQuotaOutput } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiGet, cleanupTelemetry, startTelemetryServer, type JsonRecord, type TelemetryServer } from "./header-telemetry-940-test-fixture.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS } from "./quota-tool-output-test-fixture.ts";

const RESETS_AT = "2026-12-22T18:00:00Z";
const cleanups: (() => void)[] = [];

interface ThreeLevelTree { readonly rootPid: number; readonly wrapperPid: number; readonly agyPid: number }

// 每层打印「level<n> <pid>」到继承下来的 stdout，再起下一层（共三层），然后一直挂着。
const TREE_SRC = [
  "const depth = Number(process.argv[1]);",
  "process.stdout.write('level' + depth + ' ' + process.pid + '\\n');",
  "if (depth < 2) require('node:child_process').spawn(process.execPath, ['-e', process.env.TREE_1171_SRC, String(depth + 1)], { stdio: ['ignore', 'inherit', 'ignore'] });",
  "setInterval(() => {}, 1000);",
].join("\n");

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

/** 起一棵三层真进程树，测试结束一起杀掉。 */
function spawnThreeLevelTree(): Promise<ThreeLevelTree> {
  const root = spawn(process.execPath, ["-e", TREE_SRC, "0"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TREE_1171_SRC: TREE_SRC } });
  const seen = new Map<string, number>();
  return new Promise((resolveTree, reject) => {
    root.stdout.on("data", (chunk: Buffer) => {
      for (const match of chunk.toString("utf8").matchAll(/level(\d) (\d+)/gu)) {
        const pid = Number(match[2]);
        seen.set(match[1] ?? "", pid);
        cleanups.push(() => { killQuietly(pid); });
      }
      const [rootPid, wrapperPid, agyPid] = [seen.get("0"), seen.get("1"), seen.get("2")];
      if (rootPid !== undefined && wrapperPid !== undefined && agyPid !== undefined) resolveTree({ rootPid, wrapperPid, agyPid });
    });
    root.once("error", reject);
    root.once("exit", (code) => { reject(new Error(`process tree root exited early with code ${String(code)}`)); });
  });
}

type PgrepMode = "exit1" | "error";

/** PATH 最前面放一个假 pgrep：开关文件写 error 时退出码 3 报错，否则退出码 1 空输出。 */
function installFakePgrep(): (mode: PgrepMode) => void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-1171-pgrep-")));
  const modeFile = join(dir, "mode");
  writeFileSync(join(dir, "pgrep"), [
    "#!/bin/sh",
    `if [ "$(cat '${modeFile}' 2>/dev/null)" = "error" ]; then echo "pgrep: Cannot get process list: sysmond service not found" >&2; exit 3; fi`,
    "exit 1", "",
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  chmodSync(join(dir, "pgrep"), 0o755);
  const originalPath = process.env["PATH"];
  process.env["PATH"] = `${dir}${delimiter}${originalPath ?? ""}`;
  cleanups.push(() => {
    process.env["PATH"] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
  return (mode) => { writeFileSync(modeFile, mode, "utf8"); };
}

const bucket = (usedPct: number): JsonRecord => ({ usedPct, resetsAt: RESETS_AT });

/** agy-swap：1 号是全局 active 且用得很满；7 号主池 5% / 30%、第三方池 10% / 85%；两个 agy 进程归 7 号。 */
function agySwapStdout(agyPids: readonly number[]): string {
  const account = (number: number, usage: JsonRecord): JsonRecord => ({
    number, email: LEAK.email, alias: LEAK.alias, active: number === 1, usageStatus: "ok", usage, usageAgeSeconds: 60, models: ["gemini-4-neon-high"],
  });
  return JSON.stringify({
    schemaVersion: 1, activeAccountNumber: 1, backend: "file",
    accounts: [account(1, { "gemini-5h": bucket(90), "gemini-weekly": bucket(95) }), account(7, { "gemini-5h": bucket(5), "gemini-weekly": bucket(30), "3p-5h": bucket(10), "3p-weekly": bucket(85) })],
    runningInstances: agyPids.map((pid) => ({ pid, mode: "cli", cwd: LEAK.cwd, accountNumber: 7, account: LEAK.instanceAccount, startedAt: "2026-12-22T11:00:00Z" })),
  });
}

let started: TelemetryServer | null = null;
let setPgrepMode: ((mode: PgrepMode) => void) | null = null;

beforeAll(async () => {
  setPgrepMode = installFakePgrep();
  const [claudeTree, geminiTree, strayTree] = await Promise.all([spawnThreeLevelTree(), spawnThreeLevelTree(), spawnThreeLevelTree()]);
  const agy = writeFakeQuotaCommand("agy-quota-fake-1171", { stdout: agySwapStdout([claudeTree.agyPid, geminiTree.agyPid]) });
  started = await startTelemetryServer({
    configToml: ["[providers.agy]", `quota_command = ${JSON.stringify(agy.argv)}`, ""].join("\n"),
    terminals: [
      { address: "p1", app: "agy", argv: ["agy", "--model", "claude-opus-5-5-high", "--mode", "auto"], pid: claudeTree.rootPid },
      { address: "p2", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high", "--mode", "auto"], pid: geminiTree.rootPid },
      { address: "p3", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high"], pid: strayTree.rootPid },
    ],
  });
});

afterAll(async () => {
  await cleanupTelemetry();
  await cleanupQuotaApi();
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function quotaOf(address: string, mode: PgrepMode): Promise<GetAgentQuotaOutput> {
  if (started === null || setPgrepMode === null) throw new Error("#1171 quota server was not started");
  setPgrepMode(mode);
  const reply = await apiGet(started.server, `/quota/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(findQuotaLeakViolations(reply.text).map((v) => v.kind), "响应里不许出现邮箱或本机路径").toEqual([]);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  return GetAgentQuotaOutputSchema.parse(reply.body);
}

const measured = (usedPct: number): JsonRecord => ({ status: "measured", usedPct });

describe.each<{ mode: PgrepMode; how: string }>([
  { mode: "exit1", how: "pgrep -P 退出码 1、空输出" },
  { mode: "error", how: "pgrep 退出码 3 报错" },
])("#1171 第 2 条 $how，ps 进程表里有「终端根 → 包装进程 → agy」", ({ mode }) => {
  it("#1171 第 2 条 agy 跑 claude-opus-5-5-high：matched、7 号第三方池 5 小时 10% / 7 天 85%", async () => {
    expect(await quotaOf("p1", mode)).toMatchObject({
      agentId: "m1:p1", provider: "agy", status: "matched", accountId: "7", poolKey: "third_party", fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true,
    });
  });

  it("#1171 第 2 条 agy 跑 gemini-4-neon-high：matched、7 号主池 5 小时 5% / 7 天 30%", async () => {
    const output = await quotaOf("p2", mode);
    expect(output).toMatchObject({ agentId: "m1:p2", provider: "agy", status: "matched", accountId: "7", fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false });
    expect(output.poolKey).not.toBe("third_party");
  });

  it("#1171 第 2 条 进程树里没有 runningInstances 的 agy：仍回 unidentified，不拿全局 active 或别的树猜", async () => {
    expect(await quotaOf("p3", mode)).toMatchObject({ provider: "agy", status: "unidentified", accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false });
  });
});
