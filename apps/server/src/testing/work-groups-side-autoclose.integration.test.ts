// 验收测试：#1140（#1103 子单 2）标准 3——旁活写完结论自动关闭（与 #1085 衔接）。
// 黑盒：真后台（startServer + 临时 ORCA_HOME）+ 假 herdr-core + 真实磁盘结论文件（可控 mtime），只经公开 HTTP 接口触发与核验。
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { SETTLE, boot, call, createHarness, okJson, runCleanups, type Harness } from "./work-groups-805-test-fixture.ts";
import { FakeDevices } from "./work-groups-855-device-test-fixture.ts";
import {
  GC_SWEEP_TOML, readRealFile, runLocalCommand, triggerPatrol, writeRealFile,
} from "./work-groups-gc-sweep-test-fixture.ts";

afterEach(runCleanups);

const SideStartSchema = z.looseObject({ terminalId: z.string().min(1), outputFile: z.string().min(1) });
const CONFINED_WRITE_BINS = new Set(["rm", "rmdir", "mkdir"]);

interface SideRig {
  readonly h: Harness;
  readonly root: string;
  readonly server: RunningServer;
  readonly startedMs: number;
  readonly advanceClockTo: (ms: number) => void;
  readonly setCreatedMs: (address: string, createdMs: number) => void;
}

const isInsideRoot = (target: string, root: string): boolean => target === root || target.startsWith(`${root}/`);

function execForSide(params: RemoteExecParams, root: string, devices: FakeDevices): Promise<HerdrExecResult> {
  const bin = basename(params.argv[0] ?? "");
  if (bin === "agy") return Promise.resolve(devices.exec(params));
  if (bin === "chmod" || bin === "install") return Promise.resolve(fakeHcExecResult());
  if (bin === "mktemp") return Promise.resolve(fakeHcExecResult({ stdout: `${(params.argv.at(-1) ?? "").replace(/X+$/u, "AbCdEf0123")}\n` }));
  if (CONFINED_WRITE_BINS.has(bin)) {
    const paths = params.argv.slice(1).filter((arg) => arg.startsWith("/"));
    if (paths.length === 0 || !paths.every((p) => isInsideRoot(p, root))) {
      return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "refused write outside test root\n" }));
    }
  }
  return runLocalCommand(params.argv, params.cwd ?? root, params.timeoutSeconds);
}

async function bootSideRig(): Promise<SideRig> {
  const h = await createHarness();
  const root = realpathSync(h.root);
  const devices = new FakeDevices();
  const startedMs = Math.floor(Date.now() / 1_000) * 1_000 - 10_000;
  let clockMs = startedMs;
  const createdOverrides = new Map<string, number>();
  let runSeq = 0;
  const patchTerminal = (t: HerdrTerminal): HerdrTerminal => {
    const override = createdOverrides.get(t.address);
    return override === undefined ? t : { ...t, created_ms: override };
  };
  const client: HerdrClientPort = {
    ...h.core.client,
    listTerminals: async (all) => {
      const listed = await h.core.client.listTerminals(all);
      return { ...listed, terminals: listed.terminals.map(patchTerminal) };
    },
    execOnMachine: (params) => execForSide(params, root, devices),
    readFile: (params) => Promise.resolve(readRealFile(params, root)),
  };
  const dispatch: HerdrDispatchPort = {
    ...h.core.dispatch,
    writeFile: (params) => Promise.resolve(writeRealFile(params, root)),
    runTerminal: async (params: HerdrRunParams): Promise<HerdrTerminal> => {
      runSeq += 1;
      const address = `t${String(200 + runSeq)}`;
      createdOverrides.set(address, startedMs);
      await h.core.addTerminal(address, params.labels ?? {}, params.cwd);
      const created = (await client.listTerminals(true)).terminals.find((t) => t.address === address);
      if (created === undefined) throw new Error(`fake core lost side terminal ${address}`);
      return created;
    },
  };
  const booted = await boot(h, GC_SWEEP_TOML, { client, dispatch }, { now: () => new Date(clockMs) });
  return {
    h,
    root,
    server: booted.server,
    startedMs,
    advanceClockTo: (ms) => { clockMs = ms; },
    setCreatedMs: (address, ms) => { createdOverrides.set(toAddress(address), ms); },
  };
}

async function startSideViaApi(rig: SideRig, name: string, outputFile: string): Promise<string> {
  const res = await call(rig.server, "POST", "/side/start", {
    role: "side_reviewer",
    purpose: `Side task ${name}`,
    prompt: `Write review conclusion for ${name}.`,
    outputFile,
    cwd: dirname(outputFile),
  });
  return toAddress(SideStartSchema.parse(okJson(res, `side.start ${name}`)).terminalId);
}

function writeConclusion(filePath: string, content: string, mtimeMs: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  const stamp = new Date(mtimeMs);
  utimesSync(filePath, stamp, stamp);
}

async function isTerminalLive(rig: SideRig, address: string): Promise<boolean> {
  const listed = await rig.h.core.client.listTerminals(true);
  return listed.terminals.some((t) => t.address === address && t.state === "live");
}

async function expectSideClosed(rig: SideRig, address: string, why: string): Promise<void> {
  await vi.waitFor(async () => {
    expect(rig.h.core.kills, `${why}: 应调用 killTerminal`).toContain(address);
    expect(rig.h.core.removes, `${why}: 应调用 removeTerminal`).toContain(address);
    expect(await isTerminalLive(rig, address), `${why}: 旁活终端应不再在线`).toBe(false);
  }, SETTLE);
}

async function expectSideAlive(rig: SideRig, address: string, why: string): Promise<void> {
  expect(rig.h.core.kills, `${why}: 不应调用 killTerminal`).not.toContain(address);
  expect(rig.h.core.removes, `${why}: 不应调用 removeTerminal`).not.toContain(address);
  expect(await isTerminalLive(rig, address), `${why}: 旁活终端应保持在线`).toBe(true);
}

describe("#1140 标准3：旁活写完结论自动关", () => {
  it("标准3 情况A+B（默认 REVIEW-DONE）：结论文件不存在、早于启动时间的旧文件、或新文件只写了半截正文时不关闭；写入晚于启动时间且末行含 REVIEW-DONE 的结论文件后，巡检自动 killTerminal + removeTerminal 关闭旁活", async () => {
    const rig = await bootSideRig();
    const outDir = join(rig.root, "side-outputs");
    const missingFile = join(outDir, "missing.md");
    const oldFile = join(outDir, "old.md");
    const partialFile = join(outDir, "partial.md");
    const doneFile = join(outDir, "done.md");

    writeConclusion(oldFile, "# Stale verdict\nREVIEW-DONE\n", rig.startedMs - 60_000);

    const missingAddr = await startSideViaApi(rig, "missing", missingFile);
    const oldAddr = await startSideViaApi(rig, "old", oldFile);
    const partialAddr = await startSideViaApi(rig, "partial", partialFile);
    const doneAddr = await startSideViaApi(rig, "done", doneFile);

    const afterStartMs = rig.startedMs + 8_000;
    rig.advanceClockTo(afterStartMs + 1_000);
    writeConclusion(partialFile, "# Draft review\nStill checking edge cases...\n", afterStartMs);
    writeConclusion(doneFile, "# Final verdict\nAll checks verified.\nREVIEW-DONE\n", afterStartMs);

    await triggerPatrol(rig.server);

    await expectSideClosed(rig, doneAddr, "结论文件晚于启动时间且末行含 REVIEW-DONE");
    await expectSideAlive(rig, missingAddr, "结论文件不存在");
    await expectSideAlive(rig, oldAddr, "仅有早于旁活启动时间的旧结论文件");
    await expectSideAlive(rig, partialAddr, "新文件只写了半截正文未含结束标记");

    writeConclusion(partialFile, "# Final verdict\nDone checking.\nREVIEW-DONE\n", afterStartMs + 1_000);
    await triggerPatrol(rig.server);
    await expectSideClosed(rig, partialAddr, "补齐 REVIEW-DONE 结束标记后应自动关闭");
    expect(rig.h.core.removes, "两个写完结论的旁活均应已 remove").toEqual(expect.arrayContaining([doneAddr, partialAddr]));
  });

  it("标准3 自定义结束标记（orca.side.marker）：只写默认 REVIEW-DONE 不关，末行写入标签指定的自定义结束标记后自动 killTerminal + removeTerminal", async () => {
    const rig = await bootSideRig();
    const outDir = join(rig.root, "side-custom");
    const customFile = join(outDir, "custom.md");
    const controlFile = join(outDir, "control.md");
    const customAddr = "t250";
    const controlAddr = "t251";

    rig.setCreatedMs(customAddr, rig.startedMs);
    rig.setCreatedMs(controlAddr, rig.startedMs);
    await rig.h.core.addTerminal(customAddr, {
      group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": "side_reviewer",
      "orca.side.output": customFile, "orca.side.marker": "CUSTOM-VERDICT-DONE",
    });
    await rig.h.core.addTerminal(controlAddr, {
      group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": "side_reviewer",
      "orca.side.output": controlFile,
    });

    const afterStartMs = rig.startedMs + 8_000;
    rig.advanceClockTo(afterStartMs + 1_000);
    writeConclusion(customFile, "# Draft\nREVIEW-DONE\n", afterStartMs);
    writeConclusion(controlFile, "# Control\nREVIEW-DONE\n", afterStartMs);

    await triggerPatrol(rig.server);

    await expectSideClosed(rig, controlAddr, "对照组旁活应按默认 REVIEW-DONE 关闭");
    await expectSideAlive(rig, customAddr, "自定义 orca.side.marker 未匹配时不应关闭");

    writeConclusion(customFile, "# Verdict\nApproved.\nCUSTOM-VERDICT-DONE\n", afterStartMs + 1_000);
    await triggerPatrol(rig.server);
    await expectSideClosed(rig, customAddr, "写入自定义结束标记后应自动关闭");
    expect(rig.h.core.removes, "自定义标记旁活写入目标标记后应已 remove").toContain(customAddr);
  });
});
