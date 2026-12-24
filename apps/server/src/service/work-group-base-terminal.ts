import { LOCAL_MACHINE_CODE, ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** 主控机上几个组共用的底座终端 orca-base：起组时找或建，最后一个组解散时收。 */
interface BaseTerminalRef { readonly terminalId: string; readonly address: string; }
export interface BaseTerminalFlight { current: Promise<BaseTerminalRef> | null; }

/** 起和收之间的锁，按后台连着的那个 herdr-core 分。 */
interface BaseGate { launching: number; closing: Promise<void> | null; }
const gates = new WeakMap<object, BaseGate>();

function gateOf(owner: object): BaseGate {
  const gate = gates.get(owner) ?? { launching: 0, closing: null };
  gates.set(owner, gate);
  return gate;
}

/** 起组前调用：等正在进行的关闭做完，然后占住底座，直到调用返回的函数。 */
export async function holdBaseForLaunch(owner: object): Promise<() => void> {
  const gate = gateOf(owner);
  while (gate.closing !== null) await gate.closing;
  gate.launching += 1;
  return () => { gate.launching -= 1; };
}

/** 有组正在起就不做，返回 false；否则做 `close`，期间新来的起组等着。 */
export async function closeBaseUnlessLaunching(owner: object, close: () => Promise<void>): Promise<boolean> {
  const gate = gateOf(owner);
  while (gate.closing !== null) await gate.closing;
  if (gate.launching > 0) return false;
  let done: () => void = () => undefined;
  gate.closing = new Promise<void>((resolve) => { done = resolve; });
  try {
    await close();
  } finally {
    gate.closing = null;
    done();
  }
  return true;
}

function findLiveMasterBase(
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
): BaseTerminalRef | null {
  for (const terminal of terminals) {
    if (terminal.state !== "live") continue;
    if (terminal.name !== ORCA_BASE_TERMINAL_NAME) continue;
    if (terminal.labels["orca.role"] !== ORCA_BASE_ROLE_LABEL) continue;
    const resolved = resolveTerminalRef(terminal.address, machineCtx);
    if (resolved.terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`)) {
      return { terminalId: resolved.terminalId, address: resolved.address };
    }
  }
  return null;
}

async function createMasterBaseTerminal(
  herdrClient: HerdrClientPort,
  herdrDispatch: HerdrDispatchPort,
  machineCtx: MachineLookupContext,
): Promise<BaseTerminalRef> {
  // Re-check live terminals so a stale snapshot fetched before a previous launch finished reuses the existing base.
  const fresh = await herdrClient.listTerminals(true);
  const existing = findLiveMasterBase(fresh.terminals, machineCtx);
  if (existing !== null) return existing;
  // Shared controller base uses keep: true and is reused across work groups; a failed launch keeps it, the last disband closes it.
  const created = await herdrDispatch.runTerminal({
    name: ORCA_BASE_TERMINAL_NAME,
    noParent: true,
    keep: true,
    labels: { "orca.role": ORCA_BASE_ROLE_LABEL },
    argv: ["bash", "--norc", "--noprofile"],
  });
  const resolved = resolveTerminalRef(created.address, machineCtx);
  return { terminalId: resolved.terminalId, address: created.address };
}

export async function ensureMasterBaseTerminal(
  herdrClient: HerdrClientPort,
  herdrDispatch: HerdrDispatchPort,
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
  flight?: BaseTerminalFlight,
): Promise<BaseTerminalRef> {
  const existing = findLiveMasterBase(terminals, machineCtx);
  if (existing !== null) return existing;
  if (flight === undefined) return createMasterBaseTerminal(herdrClient, herdrDispatch, machineCtx);
  if (flight.current !== null) return flight.current;
  const promise = createMasterBaseTerminal(herdrClient, herdrDispatch, machineCtx);
  flight.current = promise;
  try {
    return await promise;
  } finally {
    if (flight.current === promise) flight.current = null;
  }
}
