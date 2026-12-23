// #1356 读对话的远程命令走自己的一条长连接：它再慢、再出错，同一台机器上认项目的 git 命令都不受影响。
// 真的 HerdrRemoteExecPool，假连接照真连接的规矩：同一条连接上一次只办一条。
import { expect, it, vi } from "vitest";
import { fakeHcExecWireResult } from "./herdr-exec-test-fixture.ts";
import { HerdrRemoteExecPool } from "./herdr-remote-exec-pool.ts";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import type { RemoteExecParams } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

type Answer = () => Promise<unknown>;
const HANGS: Answer = () => new Promise<never>(() => undefined);
const FAILS: Answer = () => Promise.reject(new Error("remote failed"));

const GIT: RemoteExecParams = { machineName: "box", argv: ["git", "status"], timeoutSeconds: 5 };
const READ: RemoteExecParams = { machineName: "box", argv: ["sh", "-c", "read"], timeoutSeconds: 5, channel: "conversation" };

interface OpenedConnection { closed: boolean; readonly served: string[] }

function poolWith(answerRead: () => Answer) {
  const opened: OpenedConnection[] = [];
  const pool = new HerdrRemoteExecPool({
    isStopped: () => false, logger: createNoopLogger(),
    openConnection: (): HerdrConnection => {
      const record: OpenedConnection = { closed: false, served: [] };
      opened.push(record);
      let tail: Promise<unknown> = Promise.resolve();
      return {
        call: (method, params, schema) => {
          expect(method).toBe("machine.exec");
          const argv = params["argv"];
          const name = Array.isArray(argv) ? String(argv[0]) : "";
          const run = async () => {
            record.served.push(name);
            if (name !== "git") await answerRead()();
            return schema.parse(fakeHcExecWireResult({ stdout: name }));
          };
          const next = tail.then(run);
          tail = Promise.allSettled([next]);
          return next;
        },
        isClosed: () => record.closed,
        close: () => { record.closed = true; return Promise.resolve(); },
      };
    },
  });
  return { pool, opened };
}

it("读对话的命令一直不回，同一台机器的 git 命令立刻发出并办完", async () => {
  const { pool, opened } = poolWith(() => HANGS);
  const finished: string[] = [];
  const settled = [READ, GIT].map(async (params) => {
    finished.push((await pool.exec(params)).stdout.toString("utf8"));
  });
  expect(settled).toHaveLength(2);
  await vi.waitFor(() => { expect(finished).toEqual(["git"]); });
  expect(opened.map((c) => c.served)).toEqual([["sh"], ["git"]]);
});

it("读对话的命令出错：只关自己那条，认项目那条还在用；下一次读开新的", async () => {
  let answer: Answer = FAILS;
  const { pool, opened } = poolWith(() => answer);
  await pool.exec(GIT);
  await expect(pool.exec(READ)).rejects.toThrow("remote failed");
  expect(opened.map((c) => c.closed)).toEqual([false, true]);
  answer = () => Promise.resolve();
  await pool.exec(READ);
  await pool.exec(READ);
  await pool.exec(GIT);
  expect(opened.map((c) => c.served.length)).toEqual([2, 1, 2]);
});

it("读对话的命令到点没回：只关自己那条，认项目那条不受连累", async () => {
  const { pool, opened } = poolWith(() => () => Promise.reject(new Error("herdr RPC timeout after 8000ms on exec:machine.exec")));
  await pool.exec(GIT);
  await expect(pool.exec(READ)).rejects.toThrow("timeout");
  await pool.exec(GIT);
  expect(opened.map((c) => [c.closed, c.served.length])).toEqual([[false, 2], [true, 1]]);
});

it("收尾时两条都关", async () => {
  const { pool, opened } = poolWith(() => () => Promise.resolve());
  await pool.exec(GIT);
  await pool.exec(READ);
  await Promise.all(pool.closeAll());
  expect(opened.map((c) => c.closed)).toEqual([true, true]);
});
