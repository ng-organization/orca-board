import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson, type AgentSummary } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  classifyClaudeTurnStarterRecord,
  readLocalClaudeTurnStarterFromTail,
  type TurnStarter,
} from "../adapters/claude-turn-starter.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader } from "../adapters/local-file-slice-reader.ts";
import {
  NOTIFICATION,
  WAIT_REC,
  runTurnStarterCleanups,
  startBoardWithTranscript,
  type RemoteExecInterceptorContext,
  type TranscriptBoard,
} from "./background-wait-turn-starter-test-fixture.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await runTurnStarterCleanups();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const AnyObjectSchema = z.record(z.string(), z.unknown());
const COMPACT_CMD = "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>";
const COMPACT_STDOUT = "<local-command-stdout>Compacted</local-command-stdout>";
const SKILL_WITH_ARGS = "<command-message>grilling</command-message>\n<command-name>/grilling</command-name>\n<command-args>可行吗</command-args>";
const SKILL_NO_ARGS = "<command-message>askuserquestion</command-message>\n<command-name>/askuserquestion</command-name>";

interface StarterCall {
  readonly params: RemoteExecParams;
  readonly stdinText: string;
  readonly stdoutBytes: number;
}

interface Gate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

function createGate(): Gate {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createBareToolsPath(): string {
  const bin = makeTempDir("orca-remote-no-py-");
  for (const tool of ["stat", "tail", "base64", "tr"]) {
    const found = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found.length > 0) symlinkSync(found, join(bin, tool));
  }
  return bin;
}

function createStatFaultPythonPath(targetFilePath: string, mode: "inode_changed" | "shrunk"): string {
  const bin = makeTempDir("orca-remote-py-fault-");
  const realPython = spawnSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
  if (realPython.length === 0) throw new Error("python3 is required for remote turn-starter tests");
  const shimSource = [
    "import os, sys",
    `target = os.path.realpath(${JSON.stringify(targetFilePath)})`,
    `mode = ${JSON.stringify(mode)}`,
    "orig_stat = os.stat",
    "orig_fstat = os.fstat",
    "target_ino = orig_stat(target).st_ino",
    "seen = [0]",
    "def mutate(st):",
    "  seen[0] += 1",
    "  if seen[0] == 1:",
    "    return st",
    "  vals = list(st)",
    "  if mode == 'inode_changed':",
    "    vals[1] = vals[1] + 99999",
    "  else:",
    "    vals[6] = max(0, vals[6] - 1)",
    "  return os.stat_result(tuple(vals), {'st_atime_ns': st.st_atime_ns, 'st_mtime_ns': st.st_mtime_ns, 'st_ctime_ns': st.st_ctime_ns})",
    "def patched_stat(path, *args, **kwargs):",
    "  st = orig_stat(path, *args, **kwargs)",
    "  try:",
    "    same = isinstance(path, (str, bytes, os.PathLike)) and os.path.realpath(os.fsdecode(path)) == target",
    "  except OSError:",
    "    same = False",
    "  return mutate(st) if same else st",
    "def patched_fstat(fd):",
    "  st = orig_fstat(fd)",
    "  return mutate(st) if st.st_ino == target_ino else st",
    "os.stat = patched_stat",
    "os.fstat = patched_fstat",
    "if len(sys.argv) >= 3 and sys.argv[1] == '-c':",
    "  code = sys.argv[2]",
    "  sys.argv = ['-c', *sys.argv[3:]]",
    "  exec(compile(code, '<remote>', 'exec'), {'__name__': '__main__'})",
    "else:",
    "  raise SystemExit(2)",
  ].join("\n");
  const shimPyPath = join(bin, "shim.py");
  const shimPyTmp = `${shimPyPath}.${String(process.pid)}.tmp`;
  writeFileSync(shimPyTmp, `${shimSource}\n`, "utf8");
  renameSync(shimPyTmp, shimPyPath);
  const shimPath = join(bin, "python3");
  const shimTmp = `${shimPath}.${String(process.pid)}.tmp`;
  writeFileSync(shimTmp, `#!/bin/sh\nexec "${realPython}" "${shimPyPath}" "$@"\n`, { encoding: "utf8", mode: 0o755 });
  renameSync(shimTmp, shimPath);
  return bin;
}

function execSignature(params: RemoteExecParams): string {
  return params.argv.slice(0, 4).join("\0");
}

function decodeStdin(params: RemoteExecParams): string {
  return Buffer.from(params.inputBase64 ?? "", "base64").toString("utf8");
}

interface RemoteHarness {
  readonly env: TranscriptBoard;
  readonly starterCalls: StarterCall[];
  readonly setStarterHandler: (handler: ((ctx: RemoteExecInterceptorContext, call: StarterCall) => Promise<HerdrExecResult> | HerdrExecResult) | null) => void;
  readonly write: (record: Readonly<Record<string, unknown>>, index?: number) => void;
  readonly user: (content: unknown, index?: number) => void;
  readonly reply: (text: string, index?: number) => void;
  readonly report: (state: "working" | "done", records: Readonly<Record<string, typeof WAIT_REC>>, index?: number) => Promise<void>;
  readonly pollAndSettle: () => Promise<void>;
  readonly waitStarterCalls: (minCount: number) => Promise<void>;
  readonly status: (index?: number) => AgentSummary["status"];
  readonly askedPathsInCall: (call: StarterCall) => readonly string[];
  readonly recordNewReplyPushes: () => readonly string[];
}

async function startRemoteHarness(options?: {
  readonly agentCount?: number;
  readonly initialRecords?: readonly Readonly<Record<string, unknown>>[];
  readonly establishWait0?: boolean;
}): Promise<RemoteHarness> {
  const starterCalls: StarterCall[] = [];
  let baselineTailSig: string | null = null;
  let starterHandler: ((ctx: RemoteExecInterceptorContext, call: StarterCall) => Promise<HerdrExecResult> | HerdrExecResult) | null = null;

  const env = await startBoardWithTranscript(() => "located", {
    remote: true,
    remoteAgentCount: options?.agentCount ?? 1,
    ...(options?.initialRecords !== undefined ? { initialRecords: options.initialRecords } : {}),
    interceptExec: async (ctx) => {
      const sig = execSignature(ctx.params);
      if (baselineTailSig === null) {
        baselineTailSig = sig;
        return ctx.runReal();
      }
      if (sig === baselineTailSig) {
        return ctx.runReal();
      }
      const stdinText = decodeStdin(ctx.params);
      const stub: StarterCall = { params: ctx.params, stdinText, stdoutBytes: 0 };
      let stdoutBytes = 0;
      try {
        const result = starterHandler !== null ? await starterHandler(ctx, stub) : ctx.runReal();
        stdoutBytes = result.stdout.length;
        return result;
      } finally {
        starterCalls.push({ params: ctx.params, stdinText, stdoutBytes });
      }
    },
  });

  const waitIdle = async (): Promise<void> => {
    await vi.waitFor(() => { expect(env.reads.inFlight).toBe(0); }, { timeout: 2_000, interval: 2 });
  };
  const pollAndSettle = async (): Promise<void> => {
    await env.board.pollMachinesOnce();
    await waitIdle();
  };
  const waitStarterCalls = async (minCount: number): Promise<void> => {
    await vi.waitFor(async () => {
      if (starterCalls.length < minCount && env.reads.inFlight === 0) {
        await env.board.pollMachinesOnce();
      }
      expect(starterCalls.length).toBeGreaterThanOrEqual(minCount);
    }, { timeout: 1_500, interval: 2 });
    await waitIdle();
  };
  const write = (record: Readonly<Record<string, unknown>>, index = 0): void => {
    const filePath = env.filePaths[index];
    if (filePath === undefined) throw new Error(`missing filePath ${String(index)}`);
    env.clock.ms += 100;
    appendFileSync(filePath, `${JSON.stringify({ timestamp: new Date(env.clock.ms).toISOString(), ...record })}\n`, "utf8");
  };
  const user = (content: unknown, index = 0): void => {
    write({ type: "user", message: { role: "user", content } }, index);
  };
  const reply = (text: string, index = 0): void => {
    write({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }, index);
  };
  const report = async (
    state: "working" | "done",
    records: Readonly<Record<string, typeof WAIT_REC>>,
    index = 0,
  ): Promise<void> => {
    const address = env.addresses[index];
    if (address === undefined) throw new Error(`missing address ${String(index)}`);
    env.clock.ms += 100;
    await env.herdr.emit("status", address, {
      status: { state, app: "claude-code" },
      records,
      reported: true,
      status_ms: env.clock.ms,
    });
  };

  await vi.waitFor(async () => {
    await env.board.pollMachinesOnce();
    expect(env.reads.tailReads).toBeGreaterThan(0);
  }, { timeout: 2_000, interval: 2 });
  await waitIdle();

  const count = options?.agentCount ?? 1;
  if (options?.establishWait0 !== false) {
    for (let i = 0; i < count; i += 1) {
      await report("working", {}, i);
      user(NOTIFICATION, i);
      reply("继续等。", i);
      await report("done", { wait0: WAIT_REC }, i);
    }
    await waitStarterCalls(1);
    starterCalls.length = 0;
  }

  return {
    env,
    starterCalls,
    setStarterHandler: (handler) => { starterHandler = handler; },
    write,
    user,
    reply,
    report,
    pollAndSettle,
    waitStarterCalls,
    status: (index = 0) => env.agentByIndex(index).status,
    askedPathsInCall: (call) => env.filePaths.filter((p) => call.stdinText.includes(p)),
    recordNewReplyPushes: () => {
      const pushes: string[] = [];
      env.board.onAgentLifecycleChange((event) => {
        if (event.kind === "updated" && event.status === "new_reply") pushes.push(event.agentId);
      });
      return pushes;
    },
  };
}

describe("远端 AI 答完话挂后台等候：基础判定与推送", () => {
  it("人发话答完停下、同一轮新挂后台命令：标新回复并只推一次", async () => {
    const h = await startRemoteHarness();
    const pushes = h.recordNewReplyPushes();
    h.user("远端进度怎么样？");
    await h.report("working", {});
    h.reply("进展顺利。");
    await h.report("done", { wait1: WAIT_REC });
    await h.waitStarterCalls(1);
    await vi.waitFor(() => { expect(h.status()).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    await h.pollAndSettle();
    await h.pollAndSettle();
    expect(pushes).toHaveLength(1);
  });

  it("后台命令叫醒、又挂上一条：保持处理中且不推", async () => {
    const h = await startRemoteHarness();
    const pushes = h.recordNewReplyPushes();
    h.user(NOTIFICATION);
    await h.report("working", {});
    h.reply("收到，继续等。");
    await h.report("done", { wait1: WAIT_REC });
    await h.pollAndSettle();
    await h.pollAndSettle();
    expect(h.status()).toBe("working");
    expect(pushes).toHaveLength(0);
  });

  it("带超过 1MB 大图的人话：远端摘图后判为新回复", async () => {
    const h = await startRemoteHarness();
    h.user([
      { type: "text", text: "看这张截图" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "a".repeat(1_100_000) } },
    ]);
    await h.report("working", {});
    h.reply("看过了。");
    await h.report("done", { wait1: WAIT_REC });
    await h.waitStarterCalls(1);
    await vi.waitFor(() => { expect(h.status()).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    expect(h.starterCalls[0]?.stdoutBytes ?? 0).toBeLessThan(100_000);
  });

  it("带大图且文本含孤立 UTF-16 代理项的人话与排队附件：远端摘图不崩整批，均判为新回复", async () => {
    const h = await startRemoteHarness({ agentCount: 3 });
    const loneHigh = String.fromCharCode(0xd83d);
    const loneLow = String.fromCharCode(0xdc00);
    h.user([
      { type: "text", text: `截图说明 ${loneHigh}` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "a".repeat(1_100_000) } },
    ], 0);
    h.write({
      type: "attachment",
      attachment: {
        type: "queued_command",
        origin: { kind: "human" },
        prompt: [
          { type: "text", text: `排队截图 ${loneLow}` },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "b".repeat(1_100_000) } },
        ],
      },
    }, 1);
    h.user("同批正常问话", 2);
    for (let i = 0; i < 3; i += 1) {
      await h.report("working", {}, i);
      h.reply("看过了。", i);
      await h.report("done", { wait1: WAIT_REC }, i);
    }
    await h.waitStarterCalls(1);
    for (let i = 0; i < 3; i += 1) {
      await vi.waitFor(() => { expect(h.status(i)).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    }
    expect(h.starterCalls[0]?.stdoutBytes ?? 0).toBeLessThan(100_000);
    const settled = h.starterCalls.length;
    await h.pollAndSettle();
    expect(h.starterCalls.length).toBe(settled);
  });

  it("最新一条候选行（非图片）超过 64KB：直接算认不出保持处理中，不跳过它认更早人话", async () => {
    const h = await startRemoteHarness();
    h.user("更早的人话");
    h.user("长".repeat(70_000));
    await h.report("working", {});
    h.reply("答复。");
    await h.report("done", { wait1: WAIT_REC });
    await h.waitStarterCalls(1);
    expect(h.status()).toBe("working");
    const settled = h.starterCalls.length;
    await h.pollAndSettle();
    await h.pollAndSettle();
    expect(h.starterCalls.length).toBe(settled);
  });

  it("无 python3 环境：判为认不出保持处理中并收口不反复问", async () => {
    const bareBin = createBareToolsPath();
    const h = await startRemoteHarness();
    h.setStarterHandler((ctx) => ctx.runReal(bareBin));
    h.user("没有 python3 时问一句");
    await h.report("working", {});
    h.reply("答复。");
    await h.report("done", { wait1: WAIT_REC });
    await h.waitStarterCalls(1);
    expect(h.status()).toBe("working");
    const settled = h.starterCalls.length;
    await h.pollAndSettle();
    await h.pollAndSettle();
    expect(h.starterCalls.length).toBe(settled);
  });
});

async function runFairnessRound2(
  h: RemoteHarness,
  askedRound1: ReadonlySet<string>,
  unaskedAfterRound1: readonly { readonly filePath: string; readonly index: number }[],
): Promise<{ readonly oversized: boolean; readonly victimAsked: boolean; readonly victimReleased: boolean }> {
  const victim = unaskedAfterRound1[0];
  if (victim === undefined) {
    for (let i = 0; i < 5; i += 1) {
      await vi.waitFor(() => { expect(h.status(i)).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    }
    return { oversized: false, victimAsked: true, victimReleased: true };
  }
  for (let i = 0; i < 5; i += 1) {
    if (!askedRound1.has(h.env.filePaths[i] ?? "")) continue;
    h.user(`新一轮问题 ${String(i + 1)}`, i);
    await h.report("working", {}, i);
    h.reply("新答复。", i);
    await h.report("done", { wait2: WAIT_REC }, i);
  }
  const callsBeforeRound2 = h.starterCalls.length;
  await h.waitStarterCalls(callsBeforeRound2 + 1);
  const round2Batches = h.starterCalls.slice(callsBeforeRound2).map((call) => h.askedPathsInCall(call));
  const oversized = round2Batches.some((batch) => batch.length > 4);
  const victimAsked = new Set(round2Batches.flat()).has(victim.filePath);
  if (victimAsked) {
    await vi.waitFor(() => { expect(h.status(victim.index)).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
  }
  return { oversized, victimAsked, victimReleased: h.status(victim.index) === "new_reply" };
}

describe("远端 AI 停下号、故障重问、分批公平与按需筛选", () => {
  it("停下号对不上时丢弃旧结果，文件未变时下一轮复用缓存放行", async () => {
    const h = await startRemoteHarness();
    let gate: Gate | null = null;
    let entered = false;
    h.setStarterHandler(async (ctx) => {
      const result = ctx.runReal();
      const pending = gate;
      if (pending !== null) {
        gate = null;
        entered = true;
        await pending.promise;
      }
      return result;
    });

    h.user("第一轮人问");
    await h.report("working", {});
    h.reply("第一轮答完");
    await h.report("done", { wait1: WAIT_REC });
    gate = createGate();
    entered = false;
    const staleHumanGate = gate;
    await vi.waitFor(async () => {
      if (!entered && h.env.reads.inFlight === 0) await h.env.board.pollMachinesOnce();
      expect(entered).toBe(true);
    }, { timeout: 1_500, interval: 2 });

    h.user(NOTIFICATION);
    await h.report("working", {});
    h.reply("后台叫醒继续等");
    await h.report("done", { wait2: WAIT_REC });
    staleHumanGate.release();
    await vi.waitFor(() => { expect(h.env.reads.inFlight).toBe(0); }, { interval: 2 });
    expect(h.status()).toBe("working");
    await h.pollAndSettle();
    expect(h.status()).toBe("working");

    h.user("第二轮人问已落盘");
    await h.report("working", {});
    h.reply("第二轮答完已落盘");
    await h.report("done", { wait3: WAIT_REC });
    gate = createGate();
    entered = false;
    const mismatchGate = gate;
    await vi.waitFor(async () => {
      if (!entered && h.env.reads.inFlight === 0) await h.env.board.pollMachinesOnce();
      expect(entered).toBe(true);
    }, { timeout: 1_500, interval: 2 });

    await h.report("working", {});
    await h.report("done", { wait4: WAIT_REC });
    mismatchGate.release();
    await vi.waitFor(() => { expect(h.env.reads.inFlight).toBe(0); }, { interval: 2 });
    expect(h.status()).toBe("working");

    const callsBeforeReplay = h.starterCalls.length;
    await h.pollAndSettle();
    await vi.waitFor(() => { expect(h.status()).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    expect(h.starterCalls.length).toBe(callsBeforeReplay);
  });

  it.each(["disconnect", "timeout", "truncated", "inode_changed", "shrunk"] as const)(
    "远端读取遇到 %s 时不作数，保留停下号且不写缓存，恢复后重问并放行",
    async (fault) => {
      const h = await startRemoteHarness();
      const faultBin = fault === "inode_changed" || fault === "shrunk"
        ? createStatFaultPythonPath(h.env.filePath, fault)
        : null;
      let armed = true;
      h.setStarterHandler((ctx) => {
        if (!armed) return ctx.runReal();
        if (fault === "disconnect") return Promise.reject(new Error("machine disconnected"));
        if (fault === "timeout") {
          return fakeHcExecResult({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, timedOut: true });
        }
        if (fault === "truncated") {
          const ok = ctx.runReal();
          return { ...ok, stdout: ok.stdout.subarray(0, Math.max(0, ok.stdout.length - 4)) };
        }
        return ctx.runReal(faultBin ?? undefined);
      });

      h.user("需要恢复后重新放行的人话");
      await h.report("working", {});
      h.reply("答复完毕。");
      await h.report("done", { wait1: WAIT_REC });
      await h.waitStarterCalls(1);
      expect(h.status()).toBe("working");

      const callsDuringFault = h.starterCalls.length;
      armed = false;
      await h.waitStarterCalls(callsDuringFault + 1);
      await vi.waitFor(() => { expect(h.status()).toBe("new_reply"); }, { timeout: 1_000, interval: 2 });
    },
  );

  it("5 个同时待问的远端 AI：单批不超过 4 个、最久没问过的先问、两轮内全部问到", async () => {
    const h = await startRemoteHarness({ agentCount: 5 });
    for (let i = 0; i < 5; i += 1) {
      h.user(`第 ${String(i + 1)} 个 AI 的问题`, i);
      await h.report("working", {}, i);
      h.reply("已答。", i);
      await h.report("done", { wait1: WAIT_REC }, i);
    }

    await h.waitStarterCalls(1);
    const round1Batches = h.starterCalls.map((call) => h.askedPathsInCall(call));
    expect(round1Batches.every((batch) => batch.length > 0 && batch.length <= 4)).toBe(true);
    const askedRound1 = new Set(round1Batches.flat());
    const unaskedAfterRound1 = h.env.filePaths
      .map((filePath, index) => ({ filePath, index }))
      .filter(({ filePath }) => !askedRound1.has(filePath));

    const round2 = await runFairnessRound2(h, askedRound1, unaskedAfterRound1);
    expect(round2).toEqual({ oversized: false, victimAsked: true, victimReleased: true });
    expect(new Set(h.starterCalls.flatMap((call) => h.askedPathsInCall(call))).size).toBe(5);
  });

  it("没有停下号时零额外筛选命令", async () => {
    const h = await startRemoteHarness({ establishWait0: false });
    await h.pollAndSettle();
    await h.pollAndSettle();
    await h.report("working", {});
    await h.report("done", {});
    await h.pollAndSettle();
    await h.report("done", { wait0: WAIT_REC });
    await h.pollAndSettle();
    expect(h.starterCalls).toHaveLength(0);
  });

  it("问过且文件未变时不再重问", async () => {
    const h = await startRemoteHarness();
    h.user(NOTIFICATION);
    await h.report("working", {});
    h.reply("继续等。");
    await h.report("done", { wait1: WAIT_REC });
    await h.waitStarterCalls(1);
    expect(h.status()).toBe("working");
    const settled = h.starterCalls.length;
    await h.pollAndSettle();
    await h.pollAndSettle();
    await h.env.herdr.emit("title", "box/t1", { title: "changed-title" });
    await h.pollAndSettle();
    expect(h.starterCalls.length).toBe(settled);
  });
});

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return parseJson(text, AnyObjectSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function forwardScanJsonl(rawLines: readonly string[]): TurnStarter {
  let last: TurnStarter = "unknown";
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = tryParseJsonObject(trimmed);
    if (parsed === null) continue;
    const classified = classifyClaudeTurnStarterRecord(parsed);
    if (classified !== null) last = classified;
  }
  return last;
}

function makeRandomUserLine(rng: () => number, seq: number, allowLargeImage: boolean, allowHugeText: boolean): string {
  const origin = rng() < 0.5 ? { origin: { kind: "human" } } : {};
  const imgRoll = rng();
  if (allowLargeImage && imgRoll < 0.25) {
    const content = [{ type: "text", text: `图-${String(seq)}` }, { type: "image", source: { type: "base64", media_type: "image/png", data: "a".repeat(1_050_000) } }];
    return JSON.stringify({ type: "user", ...origin, message: { role: "user", content } });
  }
  if (allowHugeText && imgRoll < 0.4) {
    return JSON.stringify({ type: "user", ...origin, message: { role: "user", content: "巨".repeat(70_000) } });
  }
  return JSON.stringify({ type: "user", ...origin, message: { role: "user", content: `问-${String(seq)}` } });
}

function makeRandomCompactLine(rng: () => number): string {
  const origin = rng() < 0.5 ? { origin: { kind: "human" } } : {};
  const pick = rng();
  if (pick < 0.34) return JSON.stringify({ type: "user", ...origin, message: { role: "user", content: COMPACT_CMD } });
  if (pick < 0.67) return JSON.stringify({ type: "user", isCompactSummary: true, ...origin, message: { role: "user", content: "摘要" } });
  return JSON.stringify({ type: "system", subtype: "compact_boundary", ...origin, content: "compacted" });
}

function makeRandomNoiseLine(rng: () => number, seq: number): string {
  const bucket = rng();
  if (bucket < 0.30) return JSON.stringify({ type: "user", message: { role: "user", content: COMPACT_STDOUT } });
  if (bucket < 0.70) {
    const sizes = [120, 4_000, 32_000];
    const size = sizes[Math.floor(rng() * sizes.length)] ?? 120;
    return JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `r-${String(seq)}`, content: "z".repeat(size) }] },
    });
  }
  return JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `答-${String(seq)}` }] } });
}

function makeRandomLine(rng: () => number, seq: number, allowLargeImage: boolean, allowHugeText: boolean): string {
  const bucket = rng();
  if (bucket < 0.28) return makeRandomUserLine(rng, seq, allowLargeImage, allowHugeText);
  if (bucket < 0.40) {
    return JSON.stringify({
      type: "user",
      origin: { kind: rng() < 0.7 ? "human" : "internal" },
      message: { role: "user", content: rng() < 0.5 ? SKILL_WITH_ARGS : SKILL_NO_ARGS },
    });
  }
  if (bucket < 0.56) {
    if (rng() < 0.5) return JSON.stringify({ type: "user", message: { role: "user", content: NOTIFICATION } });
    return JSON.stringify({
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "task-notification", origin: { kind: "task-notification" }, prompt: NOTIFICATION },
    });
  }
  if (bucket < 0.70) return makeRandomCompactLine(rng);
  return makeRandomNoiseLine(rng, seq);
}

interface PropertyTrialOutcome {
  readonly forward: TurnStarter;
  readonly local: TurnStarter | null;
  readonly status: AgentSummary["status"];
  readonly endingMode: number;
}

async function runPropertyTrial(params: {
  readonly rng: () => number;
  readonly trial: number;
  readonly strict: boolean;
  readonly localReader: ReturnType<typeof createLocalFileSliceReader>;
}): Promise<PropertyTrialOutcome> {
  const { rng, trial, strict, localReader } = params;
  const seedLine = JSON.stringify({ type: "user", message: { role: "user", content: NOTIFICATION } });
  const seedReply = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "初始等候" } });
  const h = await startRemoteHarness({
    initialRecords: [parseJson(seedLine, AnyObjectSchema), parseJson(seedReply, AnyObjectSchema)],
    establishWait0: false,
  });
  await h.report("working", {});
  await h.report("done", { wait0: WAIT_REC });
  await h.waitStarterCalls(1);
  h.starterCalls.length = 0;

  const count = strict ? 3 + Math.floor(rng() * 8) : 10 + Math.floor(rng() * 18);
  const added: string[] = [];
  let largeImageUsed = false;
  for (let i = 0; i < count; i += 1) {
    const allowImg = strict ? !largeImageUsed && (i === 0 || rng() < 0.25) : rng() < 0.12;
    const line = makeRandomLine(rng, trial * 100 + i, allowImg, !strict);
    if (line.length > 500_000) largeImageUsed = true;
    added.push(line);
  }
  const endingMode = trial % 3;
  const suffix = endingMode === 1
    ? JSON.stringify({ type: "user", message: { role: "user", content: trial % 2 === 0 ? `尾行无换行-${String(trial)}` : NOTIFICATION } })
    : endingMode === 2 ? '{"type":"user","message":{"role":"user","cont' : "";
  const allLines = [seedLine, seedReply, ...added, ...(suffix.length > 0 ? [suffix] : [])];
  const payload = suffix.length > 0 ? `${added.join("\n")}\n${suffix}` : `${added.join("\n")}\n`;

  await h.report("working", {});
  appendFileSync(h.env.filePath, payload, "utf8");
  await h.report("done", { wait1: WAIT_REC });
  await h.waitStarterCalls(1);

  const forward = forwardScanJsonl(allLines);
  const tail = await localReader.readTail(h.env.filePath, 16_384);
  const local = await readLocalClaudeTurnStarterFromTail(localReader, h.env.filePath, tail);
  const status = h.status();
  await runTurnStarterCleanups();
  return { forward, local, status, endingMode };
}

describe("远端筛过再判随机属性测试", () => {
  it("固定种子常规记录（含大图、/compact 与末行无换行符）与整份顺扫及本机一致", async () => {
    const rng = createRng(205401);
    const localReader = createLocalFileSliceReader();
    const outcomes: PropertyTrialOutcome[] = [];
    for (let trial = 0; trial < 12; trial += 1) {
      outcomes.push(await runPropertyTrial({ rng, trial, strict: true, localReader }));
    }
    expect(outcomes.filter((o) => o.local !== o.forward)).toEqual([]);
    expect(outcomes.filter((o) => o.status !== (o.forward === "human" ? "new_reply" : "working"))).toEqual([]);
    expect(outcomes.filter((o) => o.forward === "human").length).toBeGreaterThanOrEqual(3);
    expect(outcomes.filter((o) => o.forward !== "human").length).toBeGreaterThanOrEqual(3);
    expect(outcomes.filter((o) => o.endingMode === 1).length).toBeGreaterThanOrEqual(1);
    expect(outcomes.filter((o) => o.endingMode === 2).length).toBeGreaterThanOrEqual(1);
  });

  it("固定种子高压记录（含超长非图片候选与大量噪声）绝不把非人起头判成人", async () => {
    const rng = createRng(205402);
    const localReader = createLocalFileSliceReader();
    const outcomes: PropertyTrialOutcome[] = [];
    for (let trial = 0; trial < 10; trial += 1) {
      outcomes.push(await runPropertyTrial({ rng, trial, strict: false, localReader }));
    }
    expect(outcomes.filter((o) => o.local !== o.forward)).toEqual([]);
    expect(outcomes.filter((o) => o.forward !== "human" && o.status === "new_reply")).toEqual([]);
  });
});
