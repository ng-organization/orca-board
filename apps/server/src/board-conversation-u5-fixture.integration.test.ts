import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  FakeU5Core,
  U5_NAME_LABEL_KEY,
  U5_PIN_LABEL_KEY,
  type U5HcState,
  type U5TerminalSpec,
} from "./board-conversation-u5-test-fixture.ts";

const ALL_STATES: readonly U5HcState[] = [
  "working",
  "done",
  "idle",
  "unreported",
  "permission",
  "question",
  "auth",
  "error",
];

function sendRelayRpc(relayPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [relayPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("\n")) child.stdin.end();
    });
    child.on("error", reject);
    child.on("close", () => { resolve(stdout.trim()); });
    child.stdin.write(`${line}\n`);
  });
}

it("FakeU5Core serves all U5HcState terminals and applies or deletes terminal labels over relay", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-u5-core-check-"));
  const specs: readonly U5TerminalSpec[] = ALL_STATES.map((state, idx) => ({
    address: `t${String(idx + 1)}`,
    name: `agent-${state}`,
    project: "u5-fixture-repo",
    state,
  }));
  const core = await FakeU5Core.start(specs, rootDir);
  try {
    const relay = core.relayIn(rootDir);
    await sendRelayRpc(
      relay,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "terminal.label",
        params: { terminal: "t1", labels: { [U5_PIN_LABEL_KEY]: "1700000000000", [U5_NAME_LABEL_KEY]: "自定义名" } },
      }),
    );
    expect(core.labelsOf("t1")).toEqual({
      [U5_PIN_LABEL_KEY]: "1700000000000",
      [U5_NAME_LABEL_KEY]: "自定义名",
    });

    await sendRelayRpc(
      relay,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "terminal.label",
        params: { terminal: "t1", labels: { [U5_NAME_LABEL_KEY]: "" } },
      }),
    );
    expect(core.labelsOf("t1")).toEqual({ [U5_PIN_LABEL_KEY]: "1700000000000" });
  } finally {
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
