// 不变式（#1998）：远端的对话记录也认得出人问过，跟人问的那句离文件末尾多远无关。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentIdSchema, ConversationSessionIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrExecResult } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BoardConversationActivityProbe } from "./board-conversation-activity.ts";
import { FakeHerdrClient } from "./board-service-agent-writes-test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

class LocalShellCore extends FakeHerdrClient {
  override execOnMachine(params?: { readonly argv: readonly string[]; readonly inputBase64?: string }): Promise<HerdrExecResult> {
    const [command = "", ...args] = params?.argv ?? [];
    const { stdout, stderr, status } = spawnSync(command, args, {
      input: Buffer.from(params?.inputBase64 ?? "", "base64"), maxBuffer: 16 * 1024 * 1024,
    });
    return Promise.resolve(fakeHcExecResult({ stdout, stderr, code: status }));
  }
}

const line = (record: Readonly<Record<string, unknown>>): string =>
  `${JSON.stringify({ timestamp: "2026-12-26T00:00:01.000Z", ...record })}\n`;

it.each([1_000, 30_000, 120_000])("第一次读这份记录时，问话后面已经写了 %i 字节", async (bytes) => {
  const dir = mkdtempSync(join(tmpdir(), "orca-remote-starter-"));
  const filePath = join(dir, "session.jsonl");
  writeFileSync(filePath, [
    line({ type: "user", message: { role: "user", content: "进度怎么样？" } }),
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "x".repeat(bytes) }] } }),
    line({ type: "assistant", message: { role: "assistant", content: "顺利。" } }),
  ].join(""));
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const probe = new BoardConversationActivityProbe({ store, herdrClient: new LocalShellCore([], []), logger: createNoopLogger() });
  const session = {
    provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655442007"),
    filePath, fullFilePath: null, fileExists: true,
  };
  const target = {
    agentId: AgentIdSchema.parse("m2:t1"), provider: "claude_code" as const,
    terminal: HerdrTerminalSchema.parse({ address: "box/t1", state: "live", cwd: "/w", created_ms: 0 }),
    machineInfo: { machineCode: "m2" as const, machineLabel: "box", machineConnected: true, hcMachineName: "box" },
  };
  const read = async () => {
    const [reading] = await probe.readRemoteBatch(
      { machineCode: "m2", machineName: "box" }, [{ target, session }], () => Date.parse("2026-12-26T00:00:05.000Z"),
    );
    return reading;
  };
  // 一轮带不回来的可以下一轮接着要，五轮之内认出来就行。
  let reading = await read();
  for (let round = 1; round < 5; round += 1) reading = await read();
  expect(reading?.turnStarter).toMatchObject({ starter: "human", answeredHumanByteOffset: 0 });
});
