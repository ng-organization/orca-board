// 缺陷回归（#1424 第 9 条）：底层调用失败的原文、hc 的 stderr 平时只攒在内存里，一有告警就整批落进日志文件。
// 走真后台、真连接、真日志文件，只有 hc 和 tailscale 是假的。邮箱、用户名、路径全是编的。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { openHerdrConnection } from "../adapters/herdr-connection.ts";
import { createFileLogger } from "../adapters/logger.ts";
import { startServer } from "../index.ts";
import { entryFailure } from "../service/work-group-spawn-checks.ts";
import { releaseFakeHerdrResources, startFakeHerdrServerForTest } from "./fake-herdr-server-contract-test-fixture.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml";
const TRACES = ["raw-text", "raw-owner"];
const SETTLE = { timeout: 4_000, interval: 20 };
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await releaseFakeHerdrResources();
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "orca-raw-log-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function script(root: string, name: string, lines: readonly string[]): string {
  const bin = join(root, name);
  writeFileSync(bin, ["#!/bin/sh", ...lines, ""].join("\n"), "utf8");
  chmodSync(bin, 0o755);
  return bin;
}

const readLog = (logDir: string): string => {
  const file = join(logDir, "diagnostic.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};
const tracesIn = (text: string): readonly string[] => TRACES.filter((trace) => text.includes(trace));

it("撤销设备时底层调用抛异常：告警落盘，跟着落盘的调试日志里没有原文", async () => {
  const root = scratch();
  const home = join(root, "home");
  mkdirSync(home);
  const core = await startFakeHerdrServerForTest({ machines: [{ name: "box2", state: "connected" }] });
  core.setHandler("machine.exec", () => { throw Object.assign(new Error(`could not start: ${RAW}`), { code: -32000, data: { kind: "spawn_failed" } }); });
  const hc = script(root, "hc", [`printf '%s\\n' '${RAW}' >&2`, `exec '${core.hcBin}' "$@"`]);
  const calls = join(root, "tailscale-calls.log");
  const tailscale = script(root, "tailscale", [`printf '%s\\n' "$*" >> '${calls}'`, `printf '%s\\n' '{"BackendState":"Stopped"}'`]);
  const server = await startServer({
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) }, boardDistDir: "",
    configOptions: { env: { ...process.env, ORCA_HOME: home, ORCA_PORT: "0", ORCA_HC_BIN: hc, ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
  });
  cleanups.push(() => server.stop());
  await vi.waitFor(() => { expect(existsSync(calls), "后台找的是假的 tailscale").toBe(true); }, SETTLE);

  const outcome = await server.workGroupService.removeMachineQuoteSnapshot("box2");
  expect(outcome.ok ? "" : outcome.reason).toContain("spawn_failed");
  const log = readLog(server.config.paths.logDir);
  expect(log).toContain("work_group_quote_snapshot_remove_failed");
  // 两条调试日志确实跟着落了盘，不是因为没写才干净；线索还在：方法名、原因码、字节数。
  const lines = log.split("\n");
  const failed = lines.find((line) => line.includes("herdr_rpc_call_failed") && line.includes("machine.exec"));
  expect(failed).toContain("spawn_failed");
  expect(lines.find((line) => line.includes("herdr_connect_stderr"))).toContain(`"bytes":${String(Buffer.byteLength(`${RAW}\n`))}`);
  expect(tracesIn(log)).toEqual([]);
});

const LIMITS = { maxDiagnosticFileBytes: 1e6, maxDiagnosticFiles: 2, maxOperationFileBytes: 1e6, maxOperationFiles: 2, maxUsageFileBytes: 1e6, maxUsageFiles: 2, ringBufferSize: 50 };

it("hc 一直不答：返回和日志都写明是超时，报错仍以 herdr RPC timeout 开头", async () => {
  const root = scratch();
  const logDir = join(root, "log");
  const logger = createFileLogger({ logDir, ...LIMITS });
  const conn = openHerdrConnection({ bin: script(root, "hc", ["cat >/dev/null"]), label: "probe", logger });
  cleanups.push(() => conn.close());
  const failure: unknown = await conn.call("machine.list", {}, z.unknown(), 50).catch((err: unknown) => err);
  expect(failure instanceof Error ? failure.message : "").toMatch(/^herdr RPC timeout after 50ms/u);
  // 告警一写，前面攒着的调试日志就跟着落盘。
  expect(entryFailure(logger, "Listing machines", failure)).toMatchObject({ message: "Listing machines failed (timeout)" });
  const lines = readLog(logDir).split("\n");
  expect(lines.find((line) => line.includes("herdr_rpc_call_failed"))).toContain('"reason":"timeout"');
  expect(lines.find((line) => line.includes("work_group_service_error"))).toContain("(timeout)");
});

it.each([
  { title: "hc 起不来", bin: () => "/opt/raw-owner/bin/hc", event: "herdr_connect_spawn_error", says: "ENOENT" },
  { title: "hc 答的不是 JSON", bin: (root: string) => script(root, "hc", [`printf '%s\\n' '${RAW}'`, "cat >/dev/null"]), event: "herdr_rpc_malformed_line", says: "bytes" },
])("$title：连接层直接写的告警里没有原文，关闭原因里也没有", async ({ bin, event, says }) => {
  const root = scratch();
  const logDir = join(root, "log");
  const closed: string[] = [];
  const conn = openHerdrConnection({ bin: bin(root), label: "probe", logger: createFileLogger({ logDir, ...LIMITS }), onClose: (reason) => { closed.push(reason); } });
  cleanups.push(() => conn.close());
  const call = conn.call("machine.list", {}, z.unknown(), 2_000);
  const rejected = expect(call).rejects.toThrow("herdr");
  await vi.waitFor(() => { expect(readLog(logDir)).toContain(event); }, SETTLE);
  await conn.close();
  await rejected;
  expect(readLog(logDir)).toContain(says);
  expect(tracesIn(readLog(logDir) + closed.join(" "))).toEqual([]);
});
