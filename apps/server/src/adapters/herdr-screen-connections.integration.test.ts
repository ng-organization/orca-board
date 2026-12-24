// #1170 读屏不占看板状态那条连接：一条连接一次只跑一个命令，读屏不回时别的调用要照常。
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHerdrClient } from "./herdr-client.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** 假 hc：`terminal.read` 读名叫 stuck 的终端时永远不回；每起一条连接记一行。 */
function startClient(): { readonly client: HerdrClientPort; readonly connections: () => number } {
  const dir = mkdtempSync(join(tmpdir(), "orca-screen-conn-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const bin = join(dir, "hc");
  const starts = join(dir, "starts");
  writeFileSync(starts, "");
  writeFileSync(bin, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(starts)}, "x\\n");
const answer = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "terminal.list") answer(id, { terminals: [], hidden_finished: 0, machines: [] });
  if (method === "terminal.read" && params.terminal !== "stuck") answer(id, { text: params.terminal, complete: true, how: "plain" });
}).on("close", () => process.exit(0));
`);
  chmodSync(bin, 0o755);
  const client = createHerdrClient({
    bin, reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 10_000, logger: createNoopLogger(),
  });
  cleanups.push(() => client.close());
  return { client, connections: () => readFileSync(starts, "utf8").split("\n").filter((line) => line.length > 0).length };
}

async function read(client: HerdrClientPort, terminal: string): Promise<string> {
  if (client.readTerminalScreen === undefined) throw new Error("this client cannot read screens");
  return (await client.readTerminalScreen({ terminal, lines: 20 })).text;
}

it("一个终端读屏不回时，看板状态和别的终端读屏照常", async () => {
  const { client } = startClient();
  expect(await read(client, "a")).toBe("a");
  const stuck = read(client, "stuck").then(() => "answered", (err: unknown) => String(err));
  await expect(client.listTerminals(true)).resolves.toMatchObject({ terminals: [] });
  await expect(read(client, "b")).resolves.toBe("b");
  await client.close();
  await expect(stuck).resolves.toMatch(/closed/u);
});

it("读完的连接接着用，不是每读一次起一条", async () => {
  const { client, connections } = startClient();
  for (const terminal of ["a", "b", "c"]) await read(client, terminal);
  expect(connections()).toBe(1);
});
