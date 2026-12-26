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
