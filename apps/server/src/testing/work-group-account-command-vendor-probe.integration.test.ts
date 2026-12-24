// 判法 4：起角色因命令第一个词对不上被拒时，模型清单命令一次都不跑（连不带账号的探测也不跑）。
// 这里的角色要求跟写代码的换厂商，设备上又只有同一家可用：第一遍按厂商规则跳过，回头重试时才被拒。
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const WRONG = "/opt/orca-wrong/my-tool";
const TOML = [
  "[roles.probe]", "layer = 2", 'display_name = "Probe"', 'summary = "probe"', 'charter = "Do the assigned task."', 'invocation = "cli"',
  'tool_policy = "read_only"', 'ai_program = "claude_code"', 'model = "claude-sonnet-5-5"', 'account_alias = "acct-alpha"',
  'must_differ_vendor_from = ["worker"]',
  "[roles.worker]", 'ai_program = "claude_code"', 'model = "claude-opus-5-5"',
  bindingToml("m1", "acct-alpha", "cswap", "1"),
].join("\n");

const wrongListCommand = (loaded: LoadedOrchestrationConfig): LoadedOrchestrationConfig => ({
  ...loaded,
  aiPrograms: loaded.aiPrograms.map((entry) => (entry.id === "claude_code" ? { ...entry, modelCheckCommand: [WRONG, "models"] } : entry)),
});

it("判法 4 换厂商回头重试时被拒，清单命令也一次没跑", async () => {
  const execs: string[] = [];
  const env = await startMemorySpawn({
    toml: TOML,
    tables: wrongListCommand,
    wrap: ({ client, dispatch }) => ({
      dispatch,
      client: {
        ...client,
        execOnMachine: (params) => {
          execs.push(params.argv.join(" "));
          return /\bmodels\b/u.test(params.argv.join(" "))
            ? Promise.resolve(fakeHcExecResult({ stdout: "claude-sonnet-5-5\nclaude-opus-5-5\n" }))
            : client.execOnMachine(params);
        },
      },
    }),
  });
  const group = await env.startGroup();
  const peer = await env.spawn(group, { role: "worker", name: "coder", prompt: "Implement.", machine: "m1" });
  expect(peer.status, peer.text).toBe(200);
  execs.length = 0;
  const res = await env.spawn(group, { role: "probe", name: "wk", prompt: "Check.", machine: "m1" });
  expect(res.status, res.text).toBeGreaterThanOrEqual(400);
  expect(res.text).toContain("model_check_command");
  expect(execs.filter((line) => line.startsWith(WRONG)), "写错的清单命令一次没跑").toEqual([]);
});
