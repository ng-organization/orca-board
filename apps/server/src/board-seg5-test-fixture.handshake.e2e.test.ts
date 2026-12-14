import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createSeg5BrowserFixture } from "./board-seg5-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #412：board-seg5 夹具里的假 herdr-core 要照真 herdr-core 回握手，后台不再干等握手超时。
// 后台照 board-seg5.e2e.test.ts 的配置起（同一个夹具、同一组环境变量），只看外面看得到的东西：
// 起后台花了多久、起完立刻问 /api/agents 能不能列出夹具里的三个终端、后台自己写的日志里有没有握手没回的记录。

/** 验收标准 2 的目标：后台启动到能用不超过 2 秒（改前约 10.4 秒）。 */
const STARTUP_BUDGET_MS = 2_000;
/** 夹具里的三个终端，在看板上的编号。 */
const FIXTURE_AGENT_IDS = ["m1:t1", "m1:t2", "m1:t3"];
/** 后台日志里表示「握手没回」的字样：herdr-core 的 hello 没等到回话、等超时、回话不对、或连接在 hello 前断了。 */
const HANDSHAKE_MISSING = /hello_(?:unavailable|timeout|failed|error|parse_error)|closed before hello|timeout[^"]*hello/iu;
/** 后台连上 herdr-core、拿到终端快照时写的那条日志。 */
const CONNECTED_EVENT = '"event":"herdr_connected"';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface StartedSeg5Server {
  readonly server: RunningServer;
  readonly startupMs: number;
}

/** 照 board-seg5.e2e.test.ts 的配置起后台，量 startServer 从调用到返回的时间。 */
async function startSeg5Server(): Promise<StartedSeg5Server> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-seg5-handshake-"));
  tempDirs.push(rootDir);
  const fixture = createSeg5BrowserFixture(rootDir);
  const startedAt = performance.now();
  const server = await startServer({
    configOptions: {
      env: {
        ORCA_HOME: fixture.orcaHome,
        ORCA_PORT: "0",
        ORCA_HC_BIN: fixture.fakeHcBin,
        HC_SESSION: "isolated-board-seg5-handshake-412",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
  });
  return { server, startupMs: performance.now() - startedAt };
}

async function listAgentIds(server: RunningServer): Promise<string[]> {
  const res = await fetch(`${server.baseUrl}/api/agents`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  expect(res.status).toBe(200);
  const body = parseJson(
    await res.text(),
    z.object({ projects: z.array(z.object({ agents: z.array(z.object({ id: z.string() })) })) }),
  );
  return body.projects.flatMap((project) => project.agents.map((agent) => agent.id)).toSorted();
}

/** 后台日志目录里所有文件的所有行。 */
function readServerLogLines(server: RunningServer): string[] {
  const logDir = server.config.paths.logDir;
  if (!existsSync(logDir)) return [];
  return readdirSync(logDir, { recursive: true, encoding: "utf8" })
    .map((name) => join(logDir, name))
    .filter((path) => statSync(path).isFile())
    .flatMap((path) => readFileSync(path, "utf8").split("\n"))
    .filter((line) => line.trim() !== "");
}

it("#412 验收标准 1：后台在 seg5 夹具下连上假 herdr-core，日志里没有握手没回或超时的记录，起完立刻能列出夹具里的三个终端", async () => {
  const { server } = await startSeg5Server();
  try {
    expect(await listAgentIds(server), "起完立刻列终端：夹具里的三个终端都在").toEqual(FIXTURE_AGENT_IDS);
    const lines = readServerLogLines(server);
    expect(lines.filter((line) => line.includes(CONNECTED_EVENT)).length, "后台日志里记了连上 herdr-core").toBeGreaterThan(0);
    expect(lines.filter((line) => HANDSHAKE_MISSING.test(line)), "后台日志里没有握手没回或超时的记录").toEqual([]);
  } finally {
    await server.stop();
  }
});

it("#412 验收标准 2：照 board-seg5.e2e.test.ts 的配置起后台，启动到能用（能列出终端）不超过 2 秒", async () => {
  const { server, startupMs } = await startSeg5Server();
  try {
    expect(await listAgentIds(server), "启动返回时已经能用：夹具里的三个终端都在").toEqual(FIXTURE_AGENT_IDS);
    expect(Math.round(startupMs), `后台启动用了 ${startupMs.toFixed(0)} ms`).toBeLessThanOrEqual(STARTUP_BUDGET_MS);
  } finally {
    await server.stop();
  }
});
