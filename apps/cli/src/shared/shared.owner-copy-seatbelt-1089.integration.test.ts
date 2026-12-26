// #1089 验收预写：自检可以复用，但头一次仍得真跑，绝不绕过安全带校验。
// 本文件单独一个进程：这里起的每个子进程都被去掉 NODE_OPTIONS，安全带（靠 NODE_OPTIONS 的 --import 预装）在子进程里装不上。
// 要求：自检真跑，发现拦不住，沙箱建不出来；紧接着再建一次照样拒——失败不能被当成「已经自检过」记下来放行。
// 自检只在沙箱自己的临时目录和自己起的临时端口上试，碰不到交办人那份。
import type { SpawnOptions, SpawnSyncOptions } from "node:child_process";
import { expect, it, vi } from "vitest";
import { createGuardSandbox } from "./owner-copy-sandbox.e2e-helper.ts";

const mockState = vi.hoisted(() => ({ stripNodeOptions: true }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const applyEnv = (env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined =>
    mockState.stripNodeOptions
      ? Object.fromEntries(Object.entries(env ?? process.env).filter(([key]) => key !== "NODE_OPTIONS"))
      : env;
  return {
    ...real,
    spawn: (command: string, args: readonly string[], options?: SpawnOptions) =>
      real.spawn(command, args, { ...options, env: applyEnv(options?.env) }),
    spawnSync: (command: string, args: readonly string[], options?: SpawnSyncOptions) =>
      real.spawnSync(command, args, { ...options, env: applyEnv(options?.env) }),
  };
});

it("#1089 安全带在子进程里装不上时，头一个沙箱建不出来；再建一次照样拒，不把失败的自检当成通过复用", async () => {
  mockState.stripNodeOptions = true;
  await expect(createGuardSandbox()).rejects.toThrow(/seatbelt self-test failed/u);
  await expect(createGuardSandbox()).rejects.toThrow(/seatbelt self-test failed/u);

  mockState.stripNodeOptions = false;
  const recovered = await createGuardSandbox();
  await recovered.cleanup();
});
