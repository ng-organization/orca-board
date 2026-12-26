import { join } from "node:path";
import { deriveIsolatedPort } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  MARKER,
  entryOutput,
  isInside,
  readUnit,
  stubReport,
  writeStubServer,
} from "./real-verify.checks.acceptance.e2e-helper.ts";
import {
  OWNER_PORT,
  createSandbox,
  exists,
  freePort,
  listDir,
  managerCalls,
  recordMark,
  recordsSince,
  runEntry,
  startEntry,
  type Sandbox,
} from "./real-verify.acceptance.e2e-helper.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<Sandbox> {
  const sb = await createSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const INSTANCES: ReadonlyArray<{ readonly label: string; readonly flags: readonly string[]; readonly name: string }> = [
  { label: "不给名字（default）", flags: [], name: "default" },
  { label: "--instance qa-1", flags: ["--instance", "qa-1"], name: "qa-1" },
];

it.each(INSTANCES)("#215 1 $label：orca serve 起的后台拿到这份目录、标记和这份端口；开跑先打印目录、端口和服务名", async ({ flags, name }) => {
  const sb = await sandbox();
  const stub = await writeStubServer(sb);
  const outer = {
    ORCA_HOME: join(sb.root, "outer-home"),
    ORCA_DATA_DIR: join(sb.root, "outer-data"),
    ORCA_STATE_DIR: join(sb.root, "outer-state"),
    ORCA_LOG_DIR: join(sb.root, "outer-logs"),
  };
  const mark = await recordMark(sb);
  const run = await runEntry(sb, [...flags, "serve"], { ...outer, ORCA_SERVER_ENTRY: stub.path });
  const dir = join(sb.verifyRoot, name);
  const report = stubReport(run.stdout);
  expect(report, `${run.stdout}\n${run.stderr}`).not.toBeNull();
  expect(report?.["ORCA_HOME"]).toBe(dir);
  expect(report?.[MARKER] ?? "").toMatch(/\S/u);
  for (const key of ["ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR"]) {
    const value = report?.[key] ?? null;
    expect(value === null || isInside(value, dir), `${key}=${String(value)}`).toBe(true);
  }
  expect(report?.["HOME"]).toBe(sb.home);
  expect(report?.["XDG_CONFIG_HOME"]).toBe(sb.xdgConfig);
  const port = Number(report?.["ORCA_PORT"]);
  expect(port).not.toBe(OWNER_PORT);
  expect(port).toBe(deriveIsolatedPort(dir));
  const printed = entryOutput(run);
  expect(printed).toContain(dir);
  expect(printed).toContain(String(port));
  expect(printed).toMatch(/orca-board-[0-9a-f]{8}/u);
  for (const outside of Object.values(outer)) expect(await exists(outside), outside).toBe(false);
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});

it("#215 1 serve 真起来：听在打印出的端口上，不是 47821，健康检查应答；数据写在这份目录下", async () => {
  const sb = await sandbox();
  const mark = await recordMark(sb);
  const started = await startEntry(sb, ["serve"]);
  cleanups.push(started.stop);
  expect(started.port, started.output()).not.toBeNull();
  const port = started.port ?? 0;
  expect(port).not.toBe(OWNER_PORT);
  const dir = join(sb.verifyRoot, "default");
  expect(port).toBe(deriveIsolatedPort(dir));
  const banner = started.output().split("\n").filter((line) => !line.includes("listening on")).join("\n");
  expect(banner).toContain(String(port));
  const health = await fetch(`http://127.0.0.1:${String(port)}/health`);
  expect(health.status).toBe(200);
  expect(await listDir(dir)).not.toEqual([]);
  expect(await exists(join(sb.xdgData, "orca-board"))).toBe(false);
  expect(await exists(join(sb.xdgState, "orca-board"))).toBe(false);
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});

it("#215 1 外面给的 ORCA_PORT 不是 47821：照用，并打印出来", async () => {
  const sb = await sandbox();
  const stub = await writeStubServer(sb);
  const port = await freePort();
  const run = await runEntry(sb, ["serve"], { ORCA_PORT: String(port), ORCA_SERVER_ENTRY: stub.path });
  const report = stubReport(run.stdout);
  expect(report, `${run.stdout}\n${run.stderr}`).not.toBeNull();
  expect(report?.["ORCA_PORT"]).toBe(String(port));
  expect(report?.["ORCA_HOME"]).toBe(join(sb.verifyRoot, "default"));
  expect(entryOutput(run)).toContain(String(port));
});

async function expectLinuxServiceInstall(sb: Sandbox, dir: string, run: { readonly stdout: string; readonly stderr: string }): Promise<string> {
  const calls = (await managerCalls(sb)).filter((call) => call.startsWith("systemctl "));
  const units = [...new Set(calls.flatMap((call) => call.match(/orca-board[\w.-]*\.service/gu) ?? []))];
  expect(units, `${run.stderr}\n${calls.join("\n")}`).toEqual([expect.stringMatching(/^orca-board-[0-9a-f]{8}\.service$/u)]);
  const unit = units[0] ?? "";
  expect(await listDir(sb.unitDir)).toEqual([unit]);
  const definition = await readUnit(sb, join(sb.unitDir, unit));
  expect(definition.text).toContain(dir);
  for (const file of definition.environmentFiles) expect(isInside(file, dir), file).toBe(true);
  expect(definition.environment).toMatch(new RegExp(`^"?${MARKER}="?[^"\\s]+`, "mu"));
  expect(definition.environment).toMatch(new RegExp(`^"?ORCA_HOME="?${escapeRegExp(dir)}"?$`, "mu"));
  return unit.replace(/\.service$/u, "");
}

async function expectDarwinServiceInstall(sb: Sandbox, dir: string, run: { readonly stdout: string; readonly stderr: string }): Promise<string> {
  const calls = (await managerCalls(sb)).filter((call) => call.startsWith("launchctl "));
  const plists = [...new Set(calls.flatMap((call) => call.match(/io\.orca-board[\w.-]*\.plist/gu) ?? []))];
  expect(plists, `${run.stderr}\n${calls.join("\n")}`).toEqual([expect.stringMatching(/^io\.orca-board\.s-[0-9a-f]{8}\.plist$/u)]);
  const plist = plists[0] ?? "";
  expect(calls.some((call) => /^launchctl bootstrap \S+ /u.test(call) && call.includes(plist)), calls.join("\n")).toBe(true);
  expect(await listDir(sb.launchAgentsDir)).toEqual([plist]);
  const definition = await readUnit(sb, join(sb.launchAgentsDir, plist));
  expect(definition.text).toContain(dir);
  expect(definition.plistEnv[MARKER] ?? "").toMatch(/\S/u);
  expect(definition.plistEnv["ORCA_HOME"]).toBe(dir);
  const hash = /^io\.orca-board\.s-([0-9a-f]{8})\.plist$/u.exec(plist)?.[1] ?? "";
  return `orca-board-${hash}`;
}

it("#215 1 service install：调假服务管理器（Linux systemctl / macOS launchctl）装隔离服务，单元或 plist 写在临时服务目录下，带着这份目录和标记", async () => {
  const sb = await sandbox();
  const mark = await recordMark(sb);
  const run = await runEntry(sb, ["service", "install", "--timeout-ms", "500"]);
  const dir = join(sb.verifyRoot, "default");
  const serviceName = process.platform === "darwin"
    ? await expectDarwinServiceInstall(sb, dir, run)
    : await expectLinuxServiceInstall(sb, dir, run);
  const printed = entryOutput(run);
  expect(printed).toContain(serviceName);
  expect(printed).toContain(dir);
  expect(printed).toContain(String(deriveIsolatedPort(dir)));
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});

it("#215 4 跑的时候环境里没有被注入 CI、GITHUB_ACTIONS（经 pnpm run verify:real 起的每个 node 进程都没有）", async () => {
  const sb = await sandbox();
  expect(sb.env["CI"]).toBeUndefined();
  expect(sb.env["GITHUB_ACTIONS"]).toBeUndefined();
  const stub = await writeStubServer(sb);
  const mark = await recordMark(sb);
  const run = await runEntry(sb, ["serve"], { ORCA_SERVER_ENTRY: stub.path });
  const { loads } = await recordsSince(sb, mark);
  expect(loads.some((line) => /^load \d+ \S*real-verify\.ts /u.test(line)), `${run.stderr}\n${loads.join("\n")}`).toBe(true);
  expect(loads.filter((line) => !line.endsWith(" CI=- GITHUB_ACTIONS=-"))).toEqual([]);
});
