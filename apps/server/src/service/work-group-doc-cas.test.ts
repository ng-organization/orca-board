// 共享文档反复写冲突时，返回里保留我们自己写的那句话，不带核心报错的原文（ADR 0032 §3.7）。邮箱是编的。
import { afterEach, expect, it } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import { REMOTE } from "../testing/work-group-core-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "../testing/work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

it("占名额时一直写冲突：起不来，返回里说是哪份文档冲突、试了几次", async () => {
  const conflict = new HerdrRpcError(-32000, "version moved: raw-owner@example.com", { kind: "conflict" });
  let broken = false;
  const env = await startMemorySpawn({
    wrap: ({ client, dispatch }) => ({
      client,
      dispatch: {
        ...dispatch,
        setDoc: (params) => broken && params.name === "orca-slots" ? Promise.reject(conflict) : dispatch.setDoc?.(params) ?? Promise.reject(new Error("fake core has no setDoc")),
      },
    }),
  });
  const groupId = await env.startGroup();
  broken = true;
  const { status, text } = await env.spawn(groupId, { role: "worker", machine: REMOTE, name: "wk", slotScopes: [`resource:${REMOTE}:privacy`] });
  expect(status, text).toBe(503);
  expect(text).toContain('herdr-core document \\"orca-slots\\" CAS conflict exhausted after 8 attempts');
  expect(text).not.toContain("raw-owner");
});
