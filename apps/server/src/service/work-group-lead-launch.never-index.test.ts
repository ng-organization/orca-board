// 验收测试：直接起负责人（work-group-lead-launch.ts）给角色临时目录写 .metadata_never_index 失败时，只记一条 warn，工作组与负责人照常起。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import { PROJECT } from "../testing/work-group-memory-service-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "../testing/work-group-memory-spawn-test-fixture.ts";
import { MARKER, resetSandboxes, setHostPlatform } from "../testing/work-group-role-dir-sandbox-test-fixture.ts";

afterEach(async () => {
  resetSandboxes();
  await closeMemorySpawns();
});

type DirectFault = "exit" | "timeout" | "reject";

const LogEntrySchema = z.looseObject({ level: z.string(), event: z.string() });
const StartDirectSchema = z.looseObject({
  groupId: z.string().regex(/^wg-101-[a-z0-9]{6}$/u),
  leadLaunched: z.literal(true),
  baseTerminalId: z.string().min(1),
});

function rejectMarker(fault: DirectFault): Promise<HerdrExecResult> {
  if (fault === "reject") return Promise.reject(new Error("spotlight touch failed"));
  if (fault === "timeout") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
  return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "read-only directory\n" }));
}

it.each<DirectFault>(["exit", "timeout", "reject"])("直接起负责人写防索引标记失败（%s）时只记一条 warn，底座、负责人与组文档照常建好", async (fault) => {
  setHostPlatform("darwin");
  let touched = 0;
  const env = await startMemorySpawn({
    wrap: ({ client, dispatch }) => ({
      client: {
        ...client,
        execOnMachine: (params) => {
          if (!params.argv.join(" ").includes(MARKER)) return client.execOnMachine(params);
          touched += 1;
          return rejectMarker(fault);
        },
      },
      dispatch,
    }),
  });
  env.core.herdrRules = true;
  const logStart = env.logs.length;

  const reply = await env.send("POST", "/work-groups", {
    projectId: PROJECT, issueNumber: 101, name: "lead-direct",
  });

  expect(reply.status, reply.text).toBe(200);
  const created = StartDirectSchema.parse(parseJson(reply.text, z.unknown()));
  expect(touched, "应试过写防索引标记").toBe(1);
  const problems = env.logs
    .slice(logStart)
    .map((line) => parseJson(line, LogEntrySchema))
    .filter((item) => item.level === "warn" || item.level === "error");
  expect(problems, "只记一条防索引标记失败的 warn，没有 error").toEqual([
    expect.objectContaining({ level: "warn", event: "work_group_spotlight_marker_failed" }),
  ]);
  expect(env.roster(created.groupId).groupId).toBe(created.groupId);
  expect(env.wiring.spawn.started().map((run) => run.params.labels?.["orca.role"])).toEqual(["base", "lead"]);
});
