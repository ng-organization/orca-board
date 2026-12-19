import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

export const U12_PROJECT = "u12-proj";
export const U12_AGENT_ADDR = "t1";
export const U12_AGENT_ID = "m1:t1";
export const U12_AGENT_NAME = "u12-worker";
export const U12_PLAIN_ADDR = "t2";
export const U12_PLAIN_ID = "m1:t2";
export const U12_PLAIN_NAME = "u12-shell";
export const U12_AGENT_SCREEN_MARK = "U12_AGENT_TERM_READY";
export const U12_PLAIN_SCREEN_MARK = "U12_PLAIN_TERM_READY";

const BORN_MS = Date.parse("2026-12-10T09:00:00.000Z");
const INIT_COLS = 148;
const INIT_ROWS = 40;

function buildU12Terminals(projectDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    {
      address: U12_AGENT_ADDR,
      name: U12_AGENT_NAME,
      cwd: projectDir,
      argv: ["claude"],
      pid: 22_001,
      cols: INIT_COLS,
      rows: INIT_ROWS,
      createdMs: BORN_MS,
      turn: 1,
      reported: true,
      status: { state: "working", app: "claude-code" },
      statusMs: BORN_MS + 30_000,
      foreground: { pid: 22_001, name: "claude", argv: ["claude"], cwd: projectDir },
      screen: `${U12_AGENT_SCREEN_MARK}\r\n`,
    },
    {
      address: U12_PLAIN_ADDR,
      name: U12_PLAIN_NAME,
      cwd: projectDir,
      argv: ["zsh"],
      pid: 22_002,
      cols: INIT_COLS,
      rows: INIT_ROWS,
      createdMs: BORN_MS,
      turn: 0,
      reported: false,
      status: null,
      statusMs: null,
      foreground: { pid: 22_002, name: "zsh", argv: ["zsh"], cwd: projectDir },
      screen: `${U12_PLAIN_SCREEN_MARK}\r\n`,
    },
  ];
}

export class FakeU12Core {
  private readonly handle: FakeHerdrServerHandle;

  private constructor(handle: FakeHerdrServerHandle) {
    this.handle = handle;
  }

  static async start(rootDir: string): Promise<FakeU12Core> {
    const projectDir = join(rootDir, U12_PROJECT);
    mkdirSync(projectDir, { recursive: true });
    execFileSync("git", ["init", "-q", projectDir], { stdio: "ignore" });
    const terminals = buildU12Terminals(projectDir);
    const screens = new Map(terminals.map((t) => [t.address, t.screen ?? ""] as const));
    const handle = await startFakeHerdrServer({
      framed: true,
      coreInfo: { id: "u12-core", name: "u12-host" },
      emitLabelsOnWrite: true,
      terminals,
      initialAttachOutput: (terminalId) => screens.get(terminalId) ?? null,
    });
    return new FakeU12Core(handle);
  }

  writeRelay(dir: string): string { return this.handle.writeRelayIn(dir, "u12-hc-relay"); }
  sizeOf(address: string): { readonly cols: number; readonly rows: number } { return this.handle.readTerminalSize(address); }
  labelsOf(address: string): Readonly<Record<string, string>> { return this.handle.readTerminalLabels(address); }
  close(): Promise<void> { return this.handle.close(); }
}
