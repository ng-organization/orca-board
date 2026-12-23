// 批准、拒绝、过期、断开撞在一起时只了结一次：用假的连接把「密码正在写」停在半路，真套接字上停不住。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AskpassClaimPeer } from "../adapters/askpass-socket-server.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAskpassService, type AskpassChange, type AskpassService } from "./askpass-service.ts";

const TTL_MS = 60_000;
const passwordBytes = (): Buffer => Buffer.from("假密码-Pa ss$1", "utf8");
const isWiped = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

interface Waiting {
  readonly service: AskpassService;
  readonly requestId: string;
  readonly events: string[];
  readonly finishWrite: (written: boolean) => void;
  readonly initiatorGone: () => void;
  readonly askpassGone: () => void;
}

function claimOne(onChanged?: (change: AskpassChange) => void): Waiting {
  const events: string[] = [];
  const write = Promise.withResolvers<boolean>();
  const service = createAskpassService({ ttlMs: TTL_MS, logger: createNoopLogger(), ...(onChanged === undefined ? {} : { onChanged }) });
  const command = { program: "sudo", argv: ["true"], cwd: "/work", reason: "demo", terminalId: null } as const;
  const session = service.openSession(command, { outcome: (...[, outcome]) => { events.push(`outcome:${outcome}`); } });
  if (!session.ok) throw new Error("openSession failed");
  const peer: AskpassClaimPeer = {
    pending: () => { events.push("pending"); },
    deliver: () => { events.push("deliver"); return write.promise; },
    deny: (reason) => { events.push(`deny:${reason}`); },
  };
  const claimed = service.claim(session.sessionToken, "Password:", peer);
  if (!claimed.ok) throw new Error("claim failed");
  const requestId = service.listPending().requests[0]?.requestId ?? "";
  return { service, requestId, events, finishWrite: write.resolve, initiatorGone: session.disconnected, askpassGone: claimed.disconnected };
}

it("密码正在写时，过期、断开、关服务都改不了结果；写完才清零", async () => {
  const { service, requestId, events, finishWrite, initiatorGone, askpassGone } = claimOne();
  const password = passwordBytes();
  const approving = service.approve(requestId, password);
  await vi.advanceTimersByTimeAsync(TTL_MS + 1);
  askpassGone();
  initiatorGone();
  service.close();
  expect(service.listPending().requests).toEqual([]);
  expect([password.equals(passwordBytes()), events]).toEqual([true, ["pending", "deliver"]]);
  finishWrite(true);
  expect(await approving).toEqual({ ok: true });
  expect([isWiped(password), events]).toEqual([true, ["pending", "deliver", "outcome:approved"]]);
});

it("密码没写出去：不算批准，记成 cancelled，同时来的拒绝也得到同一个答复，密码清零", async () => {
  const { service, requestId, events, finishWrite } = claimOne();
  const password = passwordBytes();
  const approving = service.approve(requestId, password);
  const rejecting = service.reject(requestId);
  finishWrite(false);
  const answer = { ok: false, code: "ASKPASS_REQUEST_NOT_PENDING", reason: "cancelled" };
  expect([await approving, await rejecting]).toEqual([answer, answer]);
  expect(isWiped(password)).toBe(true);
  expect(events).toEqual(["pending", "deliver", "deny:cancelled", "outcome:cancelled"]);
});

it("先断开再过期、再拒绝：只了结一次", async () => {
  const { service, requestId, events, askpassGone, initiatorGone } = claimOne();
  askpassGone();
  initiatorGone();
  await vi.advanceTimersByTimeAsync(TTL_MS - 1);
  expect(await service.reject(requestId)).toMatchObject({ reason: "cancelled" });
  expect(events).toEqual(["pending", "deny:cancelled", "outcome:cancelled"]);
});

it("听变化的一方抛错，批准照样算数", async () => {
  const { service, requestId, finishWrite } = claimOne(() => { throw new Error("listener failed"); });
  const approving = service.approve(requestId, passwordBytes());
  finishWrite(true);
  expect(await approving).toEqual({ ok: true });
});
