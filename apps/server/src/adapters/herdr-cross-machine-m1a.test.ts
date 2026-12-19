import { expect, it, vi } from "vitest";
import type { z } from "zod";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import { createHerdrClient } from "./herdr-client.ts";
import {
  HerdrRpcError,
  type HerdrConnection,
  type HerdrConnectionOptions,
} from "./herdr-connection.ts";
import { createHerdrDispatch } from "./herdr-dispatch.ts";
import type { HerdrFactEvent } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

/*
 * #759（M1a）验收标准 3：herdr-core 跨设备原语的线协议。
 * 假 herdr-core 只记下每次 RPC 的方法与参数，按 `hc schema`（0.1.23）的结果形状回包；不起子进程。
 */
interface WireCall {
  readonly label: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

type Responder = (method: string, params: Record<string, unknown>) => unknown;

const DOC_NAME = "orca-wg-746-abc123";

function terminalRecord(address: string, state: "live" | "finished"): Record<string, unknown> {
  return {
    address, name: address.replace("/", "-"), labels: {}, argv: ["claude"], cwd: "/work/repo-a",
    state, created_ms: 1000, title: "", turn: 0, reported: false, status: null, foreground: null,
  };
}

const WIRE_RESULTS = new Map<string, unknown>([
  ["doc.get", { value: { phase: "build" }, version: 3 }],
  ["doc.set", { version: 4 }],
  ["file.read", { text: "hello\n", first: 1, last: 1, lines: 1 }],
  ["file.write", { path: "/work/repo-a/notes.txt", bytes: 6 }],
  ["terminal.wait", {
    terminal: "t1", ended: true, reason: "children", turn: 3,
    children: [{ terminal: "box/t4", ended: true, reason: "status", status: "done", turn: 2, children: [] }],
  }],
  ["terminal.kill", terminalRecord("box/t4", "finished")],
  ["terminal.rm", { removed: "box/t4" }],
  ["terminal.run", terminalRecord("box/t9", "live")],
  ["events.subscribe", { seq: 1, terminals: [] }],
  ["terminal.list", { terminals: [], hidden_finished: 0, machines: [] }],
  ["hello", { core: { id: "core-id-main", name: "main-host" } }],
]);

function respondFromTable(method: string): unknown {
  if (!WIRE_RESULTS.has(method)) throw new Error(`unexpected method ${method}`);
  return WIRE_RESULTS.get(method);
}

function fakeOpen(
  calls: WireCall[],
  respond: Responder,
  opened: HerdrConnectionOptions[] = [],
): (opts: HerdrConnectionOptions) => HerdrConnection {
  return (opts) => {
    opened.push(opts);
    let closed = false;
    return {
      async call<T>(method: string, params: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
        calls.push({ label: opts.label, method, params });
        const raw = await respond(method, params);
        return schema.parse(raw);
      },
      isClosed: () => closed,
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    };
  };
}

function makeClient(calls: WireCall[], respond: Responder, opened: HerdrConnectionOptions[] = []) {
  return createHerdrClient({
    bin: "fake-hc", reconnectInitialMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(), openConnection: fakeOpen(calls, respond, opened),
  });
}

function makeDispatch(calls: WireCall[], respond: Responder) {
  return createHerdrDispatch({ bin: "fake-hc", logger: createNoopLogger(), openConnection: fakeOpen(calls, respond) });
}

function readCallable(target: object, name: string): (...args: unknown[]) => unknown {
  const value: unknown = Reflect.get(target, name);
  expect(typeof value, `${name} should be a method`).toBe("function");
  if (typeof value !== "function") throw new Error(`missing method ${name}`);
  return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
}

function paramsOf(calls: readonly WireCall[], method: string): readonly Record<string, unknown>[] {
  return calls.filter((c) => c.method === method).map((c) => c.params);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function fieldOrSelf(result: unknown, field: string): unknown {
  return typeof result === "object" && result !== null ? Reflect.get(result, field) : result;
}

it("#759 验收3 getDoc 走 doc.get（本机不带 on、远端带 on），返回 { value, version }", async () => {
  const calls: WireCall[] = [];
  const client = makeClient(calls, respondFromTable);
  const getDoc = readCallable(client, "getDoc");
  expect(await getDoc({ name: DOC_NAME })).toEqual({ value: { phase: "build" }, version: 3 });
  expect(await getDoc({ name: DOC_NAME, on: "box" })).toEqual({ value: { phase: "build" }, version: 3 });
  expect(paramsOf(calls, "doc.get")).toEqual([{ name: DOC_NAME }, { name: DOC_NAME, on: "box" }]);
  await client.close();
});

it("#759 验收3 setDoc 走 doc.set 透传 name/value/version/on，版本冲突保留 HerdrRpcError 与 conflict", async () => {
  const calls: WireCall[] = [];
  const dispatch = makeDispatch(calls, (method, params) => {
    if (method === "doc.set" && params["version"] === 1) {
      throw new HerdrRpcError(-32000, "conflict", { kind: "conflict" });
    }
    return respondFromTable(method);
  });
  const setDoc = readCallable(dispatch, "setDoc");
  const written = await setDoc({ name: DOC_NAME, value: { phase: "review" }, version: 3, on: "box" });
  expect(fieldOrSelf(written, "version")).toBe(4);

  const stale = setDoc({ name: DOC_NAME, value: { phase: "stale" }, version: 1 });
  await expect(stale).rejects.toBeInstanceOf(HerdrRpcError);
  const err: unknown = await Promise.resolve(stale).then(() => null, (e: unknown) => e);
  expect(extractHerdrRpcErrorKind(err)).toBe("conflict");
  expect(paramsOf(calls, "doc.set")).toEqual([
    { name: DOC_NAME, value: { phase: "review" }, version: 3, on: "box" },
    { name: DOC_NAME, value: { phase: "stale" }, version: 1 },
  ]);
});

it("#759 验收3 readFile 走 file.read、writeFile 走 file.write（dataBase64 发成 data），透传 on/cwd", async () => {
  const calls: WireCall[] = [];
  const client = makeClient(calls, respondFromTable);
  const readFile = readCallable(client, "readFile");
  expect(fieldOrSelf(await readFile({ path: "notes.txt", on: "box", cwd: "/work/repo-a" }), "text")).toBe("hello\n");
  await readFile({ path: "/work/notes.txt" });
  expect(paramsOf(calls, "file.read")).toEqual([
    { path: "notes.txt", on: "box", cwd: "/work/repo-a" },
    { path: "/work/notes.txt" },
  ]);
  await client.close();

  const dispatchCalls: WireCall[] = [];
  const dispatch = makeDispatch(dispatchCalls, respondFromTable);
  const writeFile = readCallable(dispatch, "writeFile");
  const data = Buffer.from("hello\n", "utf8").toString("base64");
  await writeFile({ path: "notes.txt", dataBase64: data, on: "box", cwd: "/work/repo-a" });
  await writeFile({ path: "/work/notes.txt", dataBase64: data });
  expect(paramsOf(dispatchCalls, "file.write")).toEqual([
    { path: "notes.txt", data, on: "box", cwd: "/work/repo-a" },
    { path: "/work/notes.txt", data },
  ]);
});

it("#759 验收3 runTerminal 透传 caller/keep/parent，跨机 on+caller 时绝不带 parent", async () => {
  const calls: WireCall[] = [];
  const dispatch = makeDispatch(calls, respondFromTable);
  const remoteChild = { argv: ["claude"], on: "box", caller: "t1", keep: true, cwd: "/work/repo-a" };
  expect((await dispatch.runTerminal(remoteChild)).address).toBe("box/t9");
  const localChild = { argv: ["claude"], caller: "t1", parent: "t1" };
  await dispatch.runTerminal(localChild);
  const crossWithParent = { argv: ["claude"], on: "box", caller: "t1", parent: "t1" };
  const outcome: unknown = await dispatch.runTerminal(crossWithParent).then(() => "sent", (e: unknown) => e);

  const runs = paramsOf(calls, "terminal.run");
  expect(runs[0]).toMatchObject({ argv: ["claude"], on: "box", caller: "t1", keep: true, cwd: "/work/repo-a" });
  expect(isAbsent(runs[0]?.["parent"])).toBe(true);
  expect(runs[1]).toMatchObject({ argv: ["claude"], caller: "t1", parent: "t1" });
  expect(isAbsent(runs[1]?.["on"])).toBe(true);
  expect(runs.filter((p) => !isAbsent(p["on"]) && !isAbsent(p["parent"]))).toEqual([]);
  expect(runs).toHaveLength(outcome === "sent" ? 3 : 2);
  expect(outcome === "sent" || outcome instanceof Error).toBe(true);
});

it("#759 验收3 waitTerminal 走 terminal.wait，透传 terminal/children=any/caller/timeout 与 output", async () => {
  const calls: WireCall[] = [];
  const client = makeClient(calls, respondFromTable);
  const waitTerminal = readCallable(client, "waitTerminal");
  expect(await waitTerminal({ terminal: "t1", children: "any", caller: "t1", timeout: 30 })).toMatchObject({
    terminal: "t1", ended: true, reason: "children",
    children: [{ terminal: "box/t4", reason: "status", status: "done" }],
  });
  await waitTerminal({ terminal: "box/t5", output: "READY", timeout: 5 });
  expect(paramsOf(calls, "terminal.wait")).toEqual([
    { terminal: "t1", children: "any", caller: "t1", timeout: 30 },
    { terminal: "box/t5", output: "READY", timeout: 5 },
  ]);
  await client.close();
});

it("#759 验收3 killTerminal 走 terminal.kill、removeTerminal 走 terminal.rm", async () => {
  const calls: WireCall[] = [];
  const dispatch = makeDispatch(calls, respondFromTable);
  await readCallable(dispatch, "killTerminal")({ terminal: "box/t4" });
  await readCallable(dispatch, "removeTerminal")({ terminal: "box/t4" });
  expect(paramsOf(calls, "terminal.kill")).toEqual([{ terminal: "box/t4" }]);
  expect(paramsOf(calls, "terminal.rm")).toEqual([{ terminal: "box/t4" }]);
});

it("#759 验收3 events.subscribe 派发本机与远端（带 machine 字段）doc 事件，既有终端事件零回归", async () => {
  const calls: WireCall[] = [];
  const opened: HerdrConnectionOptions[] = [];
  const client = makeClient(calls, respondFromTable, opened);
  const facts: HerdrFactEvent[] = [];
  await client.start({ onSnapshot: () => undefined, onEvent: (fact) => { facts.push(fact); } });
  const events = opened.find((o) => o.label === "events");
  expect(events?.onNotification).toBeDefined();
  const emit = (params: Record<string, unknown>): void => {
    events?.onNotification?.({ method: "event", params });
  };
  emit({ seq: 2, type: "doc", data: { name: DOC_NAME, version: 3 } });
  emit({ seq: 3, type: "doc", machine: "box", data: { name: DOC_NAME, version: 4 } });
  emit({ seq: 4, type: "title", terminal: "box/t4", data: { title: "building" } });
  await vi.waitFor(() => { expect(facts).toHaveLength(3); });

  expect(facts[0]).toMatchObject({ seq: 2, type: "doc", data: { name: DOC_NAME, version: 3 } });
  expect(isAbsent(Reflect.get(facts[0] ?? {}, "machine"))).toBe(true);
  expect(facts[1]).toMatchObject({ seq: 3, type: "doc", machine: "box", data: { name: DOC_NAME, version: 4 } });
  expect(facts[2]).toMatchObject({ seq: 4, type: "title", terminal: "box/t4", data: { title: "building" } });
  const subscribes = paramsOf(calls, "events.subscribe");
  expect(subscribes).toHaveLength(1);
  expect(subscribes[0]?.["docs"] ?? []).toEqual([]);
  await client.close();
});
