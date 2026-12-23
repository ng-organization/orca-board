import { posix } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import {
  AI_PROGRAM_ADAPTERS,
  AI_PROGRAM_MODES,
  AiProgramEntrySchema,
  API_PREFIX,
  ProjectIdSchema,
  RoleEntrySchema,
  RoleIdSchema,
  type AiProgramAdapter,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WiringCore } from "../testing/work-groups-910-core-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupService } from "./work-group-service.ts";

// 同一台机器上别的账号看进程列表就能读到启动参数，任务正文一个字都不许进去（ADR 0018）。
// 这里查的是最后真发给 herdr-core 的命令；章程和简介由 packages/charters 的 render.launch-args-privacy.test.ts 管。
// 家数从契约的清单里取：以后加新的 AI，这里自动多查一家。
// 不进参数的东西靠文件和环境变量送到，所以一并查：渲染给的环境变量真带上了，codex 的章程文件真写了。

const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const MODEL = "gemini-helium-high";
const TASK_MARK = "MARK-TASK-TEXT";
const TASK = `**先复现。**后文：“引号” "双" '单' \`反引号\` $HOME ${TASK_MARK}\n第二行`;
const ROLE_BY_PATH = { 起负责人: "lead", 起成员: "worker", 派单: "dispatcher", 旁支任务: "researcher" } as const;
const charterOf = (roleId: string): string => `# 章程 ${roleId}\n- **先说结论。**后文：“引号” $HOME \`反引号\``;
type LaunchPath = keyof typeof ROLE_BY_PATH;
const LAUNCH_PATHS = ["起负责人", "起成员", "派单", "旁支任务"] as const satisfies readonly LaunchPath[];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function programFor(adapter: AiProgramAdapter): AiProgramEntry {
  for (const mode of AI_PROGRAM_MODES) {
    const parsed = AiProgramEntrySchema.safeParse({
      id: "some_ai", mode, adapter, command: ["some-ai", "--model", "{model}"],
      modelCheckCommand: ["agy", "models", "--plain"], modelVendorRules: { gemini: "google" },
    });
    if (parsed.success) return parsed.data;
  }
  throw new Error(`清单里的 ${adapter} 拼不出一条合格的程序`);
}

function roleOn(program: AiProgramEntry, id: string, layer: 1 | 2, canSpawnChildren: boolean): RoleEntry {
  return RoleEntrySchema.parse({
    id, layer, displayName: id, summary: id, invocation: program.mode, aiProgram: program.id, model: MODEL,
    canSpawnChildren, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only", charter: charterOf(id),
  });
}

async function setup(adapter: AiProgramAdapter) {
  const core = new FakeWorkGroupCore("/srv/orca/work");
  const wiring = new WiringCore(core);
  wiring.prepareMac("m1");
  const program = programFor(adapter);
  const roles = [
    roleOn(program, "lead", 1, true), roleOn(program, "dispatcher", 1, true),
    roleOn(program, "worker", 2, false), roleOn(program, "researcher", 1, false),
  ];
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = createBoardService({
    herdrClient: wiring.client, store, logger,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 10, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.reject(new Error("unused")),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient: wiring.client, herdrDispatch: wiring.dispatch, boardService, store, logger, configVersion: "a".repeat(64),
    authService: createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null }),
    aiPrograms: [program], roles,
    stateDir: "/srv/orca/state", getApiBaseUrl: () => `http://127.0.0.1:47821${API_PREFIX}`,
  });
  await boardService.start();
  cleanups.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  return { wiring, service, program, roles };
}

async function launch({ service }: Awaited<ReturnType<typeof setup>>, path: LaunchPath): Promise<void> {
  const startLead = () => service.startWorkGroup(OWNER, { projectId: PROJECT_ID, issueNumber: 7, prompt: TASK });
  let result: unknown;
  if (path === "起负责人") {
    result = await startLead();
  } else if (path === "派单") {
    result = await service.dispatchWorkGroups(OWNER, { projectId: PROJECT_ID, event: TASK });
  } else if (path === "旁支任务") {
    result = await service.startSideTask(OWNER, {
      role: RoleIdSchema.parse("researcher"), purpose: `查资料 ${TASK_MARK}`, prompt: TASK, cwd: "/srv/side", outputFile: "/srv/side/report.md",
    });
  } else {
    const group = await startLead();
    if (!group.ok) throw new Error(`起负责人没成：${JSON.stringify(group)}`);
    result = await service.spawnWorkGroup(OWNER, {
      groupId: group.output.groupId, role: RoleIdSchema.parse("worker"), machine: "m1", name: "wk", prompt: TASK,
    });
  }
  expect(result, `${path}没起成：${JSON.stringify(result)}`).toMatchObject({ ok: true });
}

describe.each(AI_PROGRAM_ADAPTERS)("%s：任务正文不进启动参数", (adapter) => {
  it.each(LAUNCH_PATHS)("%s：发给 herdr-core 的命令里没有任务正文，任务写进了任务文件，渲染给的环境变量都带上了", async (path) => {
    const env = await setup(adapter);
    await launch(env, path);
    const { runs, writes } = env.wiring.spawn;
    // 起终端的和在设备上跑的命令都算（写文件那几条只记路径）。
    expect(env.wiring.timeline.filter((step) => step.detail.includes(TASK_MARK))).toEqual([]);
    const taskFiles = writes.filter((file) => file.path.endsWith("/task-prompt.md"));
    expect(taskFiles.at(-1)?.data.toString("utf8")).toContain(TASK);
    // 真起了角色终端才算数：没起起来，上面自然什么也查不到。
    const launched = runs.at(-1)?.params;
    expect(launched?.labels).toMatchObject({ "orca.role": ROLE_BY_PATH[path] });

    const role = env.roles.find((item) => item.id === ROLE_BY_PATH[path]);
    if (role === undefined) throw new Error(`角色表里没有 ${ROLE_BY_PATH[path]}`);
    const roleDirPath = posix.dirname(taskFiles.at(-1)?.path ?? "");
    const { providerEnv } = renderRoleLaunchAssets({
      role, program: env.program, roleDirPath, settingsFilePath: posix.join(roleDirPath, "role-settings.json"), cwd: "/srv/any",
    });
    expect(launched?.env).toMatchObject(providerEnv);
  });
});

describe("codex 的章程真送得到", () => {
  it.each(LAUNCH_PATHS)("%s：ORCA_CHARTER_FILE 指的文件真写过，内容是这个角色的章程", async (path) => {
    const env = await setup("builtin:codex");
    await launch(env, path);
    const { runs, writes } = env.wiring.spawn;
    const charterPath = runs.at(-1)?.params.env?.["ORCA_CHARTER_FILE"] ?? "没带 ORCA_CHARTER_FILE";
    const written = writes.filter((file) => file.path === charterPath).map((file) => file.data.toString("utf8"));
    expect(written, charterPath).toEqual([expect.stringContaining(charterOf(ROLE_BY_PATH[path]))]);
  });
});
