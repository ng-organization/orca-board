// #1170 读屏不占看板状态那条连接：一条连接一次只跑一个命令，读屏不回时别的调用要照常。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startFakeHerdrServer } from "../testing/fake-herdr-server.ts";
import { createHerdrClient } from "./herdr-client.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const ReadParamsSchema = z.object({ terminal: z.string() });

/** `terminal.read` 读名叫 stuck 的终端时永远不回；`connections` = 一共起过几条连接（每条是一个 hc 进程）。 */
async function startClient(): Promise<{ readonly client: HerdrClientPort; readonly connections: () => number }> {
  const dir = mkdtempSync(join(tmpdir(), "orca-screen-conn-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const pidFile = join(dir, "pids");
  writeFileSync(pidFile, "");
  const core = await startFakeHerdrServer({
    relay: { pidFile },
    handlers: {
      "terminal.read": (params) => {
        const { terminal } = ReadParamsSchema.parse(params);
        return terminal === "stuck" ? new Promise(() => undefined) : { text: terminal, complete: true, how: "plain" };
      },
    },
  });
  cleanups.push(() => core.close());
  const client = createHerdrClient({
    bin: core.hcBin, reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 10_000, logger: createNoopLogger(),
  });
  cleanups.push(() => client.close());
  return { client, connections: () => readFileSync(pidFile, "utf8").split("\n").filter((line) => line.length > 0).length };
}

async function read(client: HerdrClientPort, terminal: string): Promise<string> {
  if (client.readTerminalScreen === undefined) throw new Error("this client cannot read screens");
  return (await client.readTerminalScreen({ terminal, lines: 20 })).text;
}

it("一个终端读屏不回时，看板状态和别的终端读屏照常", async () => {
  const { client } = await startClient();
  expect(await read(client, "a")).toBe("a");
  const stuck = read(client, "stuck").then(() => "answered", (err: unknown) => String(err));
  await expect(client.listTerminals(true)).resolves.toMatchObject({ terminals: [] });
  await expect(read(client, "b")).resolves.toBe("b");
  await client.close();
  await expect(stuck).resolves.toMatch(/closed/u);
});

it("读完的连接接着用，不是每读一次起一条", async () => {
  const { client, connections } = await startClient();
  for (const terminal of ["a", "b", "c"]) await read(client, terminal);
  expect(connections()).toBe(1);
});
