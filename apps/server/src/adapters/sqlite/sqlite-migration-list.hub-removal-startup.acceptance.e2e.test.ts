// #342 验收预写：第 4 条「后台照常起」。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
// 用 sqlite-migration-list.hub-removal.acceptance.old-db-v14.test.sql（主干 9c576d1 上造的、停在 v14、中枢各表都有行的旧库）
// 放到后台的数据库位置，再像 orca serve 那样用 node 直接起后台入口 apps/server/src/index.ts（真进程，隔离的 ORCA_HOME、假 hc）：
// 后台应照常起来、能答请求；停下后库里没有 hub_ 开头的表，留下的表都在。
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../config.ts";

const SERVER_ENTRY = join(import.meta.dirname, "../../index.ts");
const OLD_DB_SQL = readFileSync(join(import.meta.dirname, "sqlite-migration-list.hub-removal.acceptance.old-db-v14.test.sql"), "utf8");
const OWNER_TOKEN = "orca_acceptance_342_owner_token_0123456789abcdef";
// 当时升到最新后留下的表，以后加迁移只要这些还在就行，不用改这里（#1328；不含 #342 删掉的中枢表和 #343 删掉的五张隔离/前台表，含 #575 新增的 devices 表、#988 新增的 push_subscriptions 表与 #1196 新增的 watchdog_feedback 表）。
const KEPT_TABLES = [
  "agent_records",
  "board_events",
  "conversation_sessions",
  "credentials",
  "devices",
  "machines",
  "one_time_codes",
  "push_subscriptions",
  "staged_hook_assets",
  "watchdog_feedback",
];

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

// 测试中途失败或超时时也把起的后台进程收掉。
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFakeHc(dir: string): string {
  const binPath = join(dir, "fake-hc");
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    "const rl = createInterface({ input: process.stdin });",
    "let subscribed = false;",
    "rl.on('line', (line) => {",
    "  if (!line.trim() || subscribed) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'events.subscribe') { subscribed = true; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { seq: 1, terminals: [] } }) + '\\n'); }",
    "  else if (method === 'hello') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } }) + '\\n');",
    "  else if (method === 'terminal.list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { terminals: [], hidden_finished: 0, machines: [] } }) + '\\n');",
    "  else if (method === 'machine.list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { machines: [] } }) + '\\n');",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

interface ServerProcess {
  readonly baseUrl: Promise<string>;
  readonly exited: Promise<number | null>;
  stop(): void;
  stderr(): string;
}

function startServerProcess(env: NodeJS.ProcessEnv): ServerProcess {
  const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  let onExit: (code: number | null) => void = () => undefined;
  const baseUrl = new Promise<string>((resolveUrl, rejectUrl) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const match = /listening on (http:\/\/\S+?)\/api\b/u.exec(line);
      if (match?.[1] !== undefined) resolveUrl(match[1]);
    });
    onExit = (code) => {
      rejectUrl(new Error(`后台没起来就退出了（exit ${String(code)}）：\n${stderrText}`));
    };
  });
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => {
      onExit(code);
      resolveExit(code);
    });
  });
  return {
    baseUrl,
    exited,
    stop(): void {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    },
    stderr: () => stderrText,
  };
}

it("criterion 4: the backend process starts normally on the v14 old database, serves requests, and leaves no hub_ tables", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-342-start-"));
  tempDirs.push(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA_HOME: join(root, "orca-home"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: writeFakeHc(root),
    ORCA_OWNER_TOKEN: OWNER_TOKEN,
    HC_SESSION: "orca-342-acceptance-isolated",
  };
  delete env["ORCA_SERVICE_MODE"];
  const dbFile = loadServerConfig({ env }).paths.dbFile;
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
  const seed = new DatabaseSync(dbFile);
  seed.exec(OLD_DB_SQL);
  seed.close();

  const server = startServerProcess(env);
  try {
    const baseUrl = await server.baseUrl;
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status, server.stderr()).toBe(200);
    expect(z.object({ ok: z.boolean() }).parse(await health.json()).ok).toBe(true);
    const agents = await fetch(`${baseUrl}/api/agents`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(agents.status, server.stderr()).toBe(200);
  } finally {
    server.stop();
  }
  expect(await server.exited, server.stderr()).toBe(0);

  const db = new DatabaseSync(dbFile);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map((row) => z.object({ name: z.string() }).parse(row).name);
  db.close();
  expect(tables.filter((table) => table.startsWith("hub_")), "后台起来后中枢的表应已删掉").toEqual([]);
  expect(tables, "当时留下的表应都还在").toEqual(expect.arrayContaining(KEPT_TABLES));
});
