import { MachineCodeSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { terminal } from "./board-activity-1124-test-fixture.ts";
import { closeFinishedSideTerminals, type SideAutoCloseDeps } from "./work-group-side-autoclose.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

const LOGGER: ServerLogger = {
  debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined,
  operation: () => undefined, usage: () => undefined, registerRemoteMachines: () => undefined, getDroppedCount: () => 0,
};
const EMPTY_CTX: MachineLookupContext = { byCode: new Map(), byName: new Map() };
const STARTED_MS = 1_000_000;
const OUTPUT = "/data/side/side-1/report.md";

interface Rig {
  readonly deps: SideAutoCloseDeps;
  readonly stops: string[];
  readonly execs: RemoteExecParams[];
  readonly reads: { readonly path: string; readonly on?: string | undefined }[];
}

function rig(opts: { readonly stat: (argv: readonly string[]) => HerdrExecResult; readonly text?: string | Error }): Rig {
  const stops: string[] = [];
  const execs: RemoteExecParams[] = [];
  const reads: Rig["reads"][number][] = [];
  const dispatch: SideAutoCloseDeps["herdrDispatch"] = {
    killTerminal: (p) => { stops.push(`kill:${p.terminal}`); return Promise.resolve(terminal(p.terminal)); },
    removeTerminal: (p) => { stops.push(`remove:${p.terminal}`); return Promise.resolve({ removed: p.terminal }); },
  };
  const deps: SideAutoCloseDeps = {
    herdrClient: {
      execOnMachine: (params) => { execs.push(params); return Promise.resolve(opts.stat(params.argv)); },
      readFile: (params) => {
        reads.push({ path: params.path, on: params.on });
        const text = opts.text ?? "";
        return text instanceof Error ? Promise.reject(text) : Promise.resolve({ text, first: 1, last: 1, lines: 1 });
      },
    },
    herdrDispatch: dispatch,
    logger: LOGGER,
  };
  return { deps, stops, execs, reads };
}

const statOut = (mtime: string, kind = "regular file", bytes = 100) => (argv: readonly string[]): HerdrExecResult =>
  argv.includes("-c") ? fakeHcExecResult({ stdout: `${kind}|${String(bytes)}|${mtime}\n` }) : fakeHcExecResult({ code: 1 });
const statSeconds = (seconds: number) => statOut(String(seconds));
const sideTerminal = (patch: Partial<HerdrTerminal> = {}): HerdrTerminal =>
  terminal("t5", { created_ms: STARTED_MS, labels: { "orca.side": "1", "orca.side.output": OUTPUT }, ...patch });
const NEWER_SECONDS = STARTED_MS / 1_000 + 5;

describe("旁活写完自动关：边界", () => {
  it("结论文件比终端启动晚、末行是结束标记时 kill + remove", async () => {
    const r = rig({ stat: statSeconds(NEWER_SECONDS), text: "# v\nok\n\nREVIEW-DONE\n\n" });
    await closeFinishedSideTerminals(r.deps, [sideTerminal()], EMPTY_CTX);
    expect(r.stops).toEqual(["kill:t5", "remove:t5"]);
  });

  it.each([
    { why: "文件修改时间不晚于终端启动时间", stat: statSeconds(STARTED_MS / 1_000), text: "REVIEW-DONE" },
    { why: "文件不存在（两种 stat 都失败）", stat: () => fakeHcExecResult({ code: 1 }), text: "REVIEW-DONE" },
    { why: "stat 超时", stat: () => fakeHcExecResult({ timedOut: true, code: 0 }), text: "REVIEW-DONE" },
    { why: "末行不是结束标记", stat: statSeconds(NEWER_SECONDS), text: "REVIEW-DONE\nstill writing" },
    { why: "符号链接", stat: statOut(String(NEWER_SECONDS), "symbolic link"), text: "REVIEW-DONE" },
    { why: "目录", stat: statOut(String(NEWER_SECONDS), "directory"), text: "REVIEW-DONE" },
    { why: "管道文件", stat: statOut(String(NEWER_SECONDS), "fifo"), text: "REVIEW-DONE" },
    { why: "超过 1 MiB", stat: statOut(String(NEWER_SECONDS), "regular file", 1024 * 1024 + 1), text: "REVIEW-DONE" },
    { why: "同一秒内但比启动早（亚秒）", stat: statOut(`${String(STARTED_MS / 1_000)}.200`), text: "REVIEW-DONE", createdMs: STARTED_MS + 500 },
    { why: "结束标记只出现在行中", stat: statSeconds(NEWER_SECONDS), text: "see REVIEW-DONE-ish" },
  ])("不关：$why", async ({ stat, text, createdMs }) => {
    const r = rig({ stat, text });
    await closeFinishedSideTerminals(r.deps, [sideTerminal(createdMs === undefined ? {} : { created_ms: createdMs })], EMPTY_CTX);
    expect(r.stops).toEqual([]);
  });

  it("自定义结束标记以标签为准，默认标记不算数", async () => {
    const labels = { "orca.side": "1", "orca.side.output": OUTPUT, "orca.side.marker": "CUSTOM-DONE" };
    const wrong = rig({ stat: statSeconds(NEWER_SECONDS), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(wrong.deps, [sideTerminal({ labels })], EMPTY_CTX);
    expect(wrong.stops).toEqual([]);
    const right = rig({ stat: statSeconds(NEWER_SECONDS), text: "x\nCUSTOM-DONE\n" });
    await closeFinishedSideTerminals(right.deps, [sideTerminal({ labels })], EMPTY_CTX);
    expect(right.stops).toEqual(["kill:t5", "remove:t5"]);
  });

  it.each([
    { why: "相对路径", path: "report.md" },
    { why: "含 ..", path: "/data/../etc/report.md" },
    { why: "含控制字符", path: "/data/rep\nort.md" },
    { why: "末尾带斜杠的目录形路径", path: "/data/side/" },
    { why: "根目录", path: "/" },
  ])("路径不干净（$why）一律不碰：不 stat、不读、不关", async ({ path }) => {
    const r = rig({ stat: statSeconds(NEWER_SECONDS), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(r.deps, [sideTerminal({ labels: { "orca.side": "1", "orca.side.output": path } })], EMPTY_CTX);
    expect([r.execs.length, r.reads.length, r.stops.length]).toEqual([0, 0, 0]);
  });

  it("不是旁活、或已结束的终端不看", async () => {
    const r = rig({ stat: statSeconds(NEWER_SECONDS), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(r.deps, [
      terminal("t6", { labels: { "orca.side.output": OUTPUT } }),
      sideTerminal({ state: "finished" }),
    ], EMPTY_CTX);
    expect(r.execs).toEqual([]);
    expect(r.stops).toEqual([]);
  });

  it("读文件出错只记日志、继续看下一个终端", async () => {
    const r = rig({ stat: statSeconds(NEWER_SECONDS), text: new Error("boom") });
    await expect(closeFinishedSideTerminals(r.deps, [sideTerminal(), sideTerminal({ address: "t7" })], EMPTY_CTX)).resolves.toBeUndefined();
    expect(r.reads).toHaveLength(2);
    expect(r.stops).toEqual([]);
  });

});

describe("旁活写完自动关：容错与远端", () => {
  it("终端启动同一秒内写完结论（亚秒级 mtime 晚于启动）也能关", async () => {
    const r = rig({ stat: statOut(`${String(STARTED_MS / 1_000)}.500`), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(r.deps, [sideTerminal({ created_ms: STARTED_MS + 100 })], EMPTY_CTX);
    expect(r.stops).toEqual(["kill:t5", "remove:t5"]);
    expect(r.execs[0]?.argv.slice(0, 3)).toEqual(["env", "LC_ALL=C", "stat"]);
  });

  it("GNU stat 不认时退到 BSD stat 的写法", async () => {
    const r = rig({ stat: (argv) => (argv.includes("-f") ? fakeHcExecResult({ stdout: `Regular File|9|${String(NEWER_SECONDS)}.250000000\n` }) : fakeHcExecResult({ code: 1 })), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(r.deps, [sideTerminal()], EMPTY_CTX);
    expect(r.stops).toEqual(["kill:t5", "remove:t5"]);
  });

  it("远端机器上的旁活：stat 与读文件都带上机器名", async () => {
    const code = MachineCodeSchema.parse("m2");
    const entry = { machineCode: code, hcMachineName: "box", hcMachineId: "box-id", state: "connected" } as const;
    const ctx: MachineLookupContext = { byCode: new Map([[code, entry]]), byName: new Map([["box", entry]]) };
    const r = rig({ stat: statSeconds(NEWER_SECONDS), text: "REVIEW-DONE" });
    await closeFinishedSideTerminals(r.deps, [sideTerminal({ address: "box/t5" })], ctx);
    expect(r.execs[0]?.machineName).toBe("box");
    expect(r.reads).toEqual([{ path: OUTPUT, on: "box" }]);
    expect(r.stops).toEqual(["kill:box/t5", "remove:box/t5"]);
  });
});
