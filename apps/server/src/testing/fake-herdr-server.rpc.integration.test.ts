// #892 acceptance, criterion 2: every terminal.* / machine.* method the shared fake herdr-core answers.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  HerdrInterruptResultSchema, HerdrListResultSchema, HerdrMachineListResultSchema, HerdrReadResultSchema,
  HerdrSendResultSchema, HerdrTerminalSchema,
} from "../adapters/herdr-types.ts";
import {
  ALPHA_TERMINAL, BETA_TERMINAL, REMOTE_MACHINE, RPC_TIMEOUT_MS, createTrackedHerdrClient,
  openRecordedConnection, releaseFakeHerdrResources, startFakeHerdrServerForTest,
} from "./fake-herdr-server-contract-test-fixture.ts";

afterEach(async () => {
  await releaseFakeHerdrResources();
});

const TESTING_DIR = dirname(fileURLToPath(import.meta.url));

it("AC2: terminal.list and machine.list report the configured terminals and machines", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL, BETA_TERMINAL], machines: [REMOTE_MACHINE] });
  const { conn } = openRecordedConnection(server.hcBin);
  const listed = await conn.call("terminal.list", { all: true }, HerdrListResultSchema, RPC_TIMEOUT_MS);
  expect(listed.terminals.map((terminal) => [terminal.address, terminal.name])).toEqual([["t1", "alpha"], ["t2", "beta"]]);
  const machines = await conn.call("machine.list", {}, HerdrMachineListResultSchema, RPC_TIMEOUT_MS);
  expect(machines.machines.map((machine) => [machine.name, machine.state])).toEqual([["m2", "connected"]]);
});

it("AC2: terminal.read returns a known terminal's screen and -32000 with data {kind: not_found} for an unknown one", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
  const { conn } = openRecordedConnection(server.hcBin);
  const read = await conn.call("terminal.read", { terminal: "t1" }, HerdrReadResultSchema, RPC_TIMEOUT_MS);
  expect(read.text).toContain("ALPHA-READY");

  const missing = conn.call("terminal.read", { terminal: "t404" }, HerdrReadResultSchema, RPC_TIMEOUT_MS);
  await expect(missing).rejects.toBeInstanceOf(HerdrRpcError);
  await expect(missing).rejects.toMatchObject({ code: -32000, data: { kind: "not_found" } });
});

it("AC2: terminal.send, terminal.interrupt, terminal.run, terminal.kill and terminal.resize answer in herdr-core's shape and are recorded", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
  const { conn } = openRecordedConnection(server.hcBin, true);
  const sent = await conn.call("terminal.send", { terminal: "t1", text: "echo hi\n" }, HerdrSendResultSchema, RPC_TIMEOUT_MS);
  expect(sent.turn).toBeGreaterThanOrEqual(0);
  const interrupted = await conn.call("terminal.interrupt", { terminal: "t1" }, HerdrInterruptResultSchema, RPC_TIMEOUT_MS);
  expect(interrupted.outcome.length).toBeGreaterThan(0);
  const runParams = { argv: ["zsh"], name: "gamma", labels: { role: "runner" } };
  const ran = await conn.call("terminal.run", runParams, HerdrTerminalSchema, RPC_TIMEOUT_MS);
  expect(ran).toMatchObject({ name: "gamma", labels: { role: "runner" }, state: "live" });
  expect(["t1", "t2"]).not.toContain(ran.address);
  const killed = await conn.call("terminal.kill", { terminal: "t2" }, HerdrTerminalSchema, RPC_TIMEOUT_MS);
  expect(killed).toMatchObject({ address: "t2", state: "finished" });
  await conn.call("terminal.resize", { terminal: "t1", cols: 132, rows: 43 }, z.unknown(), RPC_TIMEOUT_MS);

  const listed = await conn.call("terminal.list", { all: true }, HerdrListResultSchema, RPC_TIMEOUT_MS);
  expect(listed.terminals.find((terminal) => terminal.address === "t1")).toMatchObject({ cols: 132, rows: 43 });
  expect(listed.terminals.map((terminal) => terminal.address)).toContain(ran.address);
  expect(server.getCalls()).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: "terminal.send", params: { terminal: "t1", text: "echo hi\n" } }),
    expect.objectContaining({ method: "terminal.interrupt", params: { terminal: "t1" } }),
    expect.objectContaining({ method: "terminal.run", params: runParams }),
    expect.objectContaining({ method: "terminal.kill", params: { terminal: "t2" } }),
    expect.objectContaining({ method: "terminal.resize", params: { terminal: "t1", cols: 132, rows: 43 } }),
  ]));
});

it("AC2: terminal.label sets a label, and an empty value deletes that key instead of keeping an empty string", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
  const { conn } = openRecordedConnection(server.hcBin);
  const labelled = await conn.call("terminal.label", { terminal: "t1", labels: { role: "lead" } }, HerdrTerminalSchema, RPC_TIMEOUT_MS);
  expect(labelled.labels).toEqual({ team: "core", role: "lead" });

  const cleared = await conn.call("terminal.label", { terminal: "t1", labels: { role: "" } }, HerdrTerminalSchema, RPC_TIMEOUT_MS);
  expect(Object.hasOwn(cleared.labels, "role")).toBe(false);
  expect(cleared.labels).toEqual({ team: "core" });
  const listed = await conn.call("terminal.list", { all: true }, HerdrListResultSchema, RPC_TIMEOUT_MS);
  const alpha = listed.terminals.find((terminal) => terminal.address === "t1");
  expect(Object.hasOwn(alpha?.labels ?? { role: "missing terminal" }, "role")).toBe(false);
});

it("AC2: terminal.attach streams 9-byte screen frames to the client and records the client's input and resize frames", async () => {
  const inputs: [string, string][] = [];
  const resizes: [string, number, number][] = [];
  const server = await startFakeHerdrServerForTest({
    framed: true,
    terminals: [ALPHA_TERMINAL, BETA_TERMINAL],
    onAttachInput: (terminalId, data) => { inputs.push([terminalId, Buffer.from(data).toString("utf8")]); },
    onAttachResize: (terminalId, cols, rows) => { resizes.push([terminalId, cols, rows]); },
  });
  const session = await createTrackedHerdrClient(server.hcBin).attachTerminal?.({ terminal: "t1", cols: 100, rows: 30 });
  expect(session?.sendInput !== undefined && session.sendResize !== undefined).toBe(true);
  const chunks: Buffer[] = [];
  const closeReasons: string[] = [];
  session?.bind({
    onData: (payload) => { chunks.push(payload); },
    onResize: () => undefined,
    onClose: (reason) => { closeReasons.push(reason); },
  });
  const rawBytes = Uint8Array.from([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x00, 0xff, 0x0a]);
  server.emitScreenOutput("t1", rawBytes);
  server.emitScreenOutput("t1", "SCREEN-FROM-FAKE");
  await vi.waitFor(() => {
    const received = Buffer.concat(chunks);
    expect(received.includes(Buffer.from(rawBytes))).toBe(true);
    expect(received.toString("utf8")).toContain("SCREEN-FROM-FAKE");
  }, { timeout: RPC_TIMEOUT_MS });

  session?.sendInput?.(Buffer.from("typed-input", "utf8"));
  session?.sendResize?.(120, 40);
  await vi.waitFor(() => {
    expect(inputs).toContainEqual(["t1", "typed-input"]);
    expect(resizes).toContainEqual(["t1", 120, 40]);
  }, { timeout: RPC_TIMEOUT_MS });

  server.disconnectAll();
  await vi.waitFor(() => {
    expect(closeReasons).toHaveLength(1);
  }, { timeout: RPC_TIMEOUT_MS });
});

it("AC2: machine.exec answers HerdrClient in herdr-core's base64 wire shape, by default and through an override", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL], machines: [REMOTE_MACHINE] });
  const client = createTrackedHerdrClient(server.hcBin);
  const execParams = { machineName: "m2", argv: ["echo", "hi"], timeoutSeconds: 5 };
  const byDefault = await client.execOnMachine(execParams);
  expect(byDefault.code).toBe(0);
  expect(Buffer.isBuffer(byDefault.stdout)).toBe(true);

  server.setHandler("machine.exec", () => fakeHcExecWireResult({ stdout: "exec-out", stderr: "exec-err", code: 3 }));
  const overridden = await client.execOnMachine(execParams);
  expect([overridden.code, overridden.stdout.toString("utf8"), overridden.stderr.toString("utf8")]).toEqual([3, "exec-out", "exec-err"]);
  const execCalls = server.getCalls().filter((call) => call.method === "machine.exec");
  expect(execCalls).toHaveLength(2);
  expect(execCalls[0]?.params).toMatchObject({ on: "m2", argv: ["echo", "hi"] });
});

it("AC2: the fake server builds machine.exec results with the shared herdr-exec-test-fixture instead of spelling them out", () => {
  const sources = readdirSync(TESTING_DIR)
    .filter((name) => name.startsWith("fake-herdr") && name.endsWith(".ts"))
    .filter((name) => !name.endsWith(".test.ts") && name !== "fake-herdr-server-contract-test-fixture.ts");
  expect(sources).toContain("fake-herdr-server.ts");
  const reusing = sources.filter((name) => readFileSync(join(TESTING_DIR, name), "utf8").includes("herdr-exec-test-fixture"));
  expect(reusing.length).toBeGreaterThan(0);
});
