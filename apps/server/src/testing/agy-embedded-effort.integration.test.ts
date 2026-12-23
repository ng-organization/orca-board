// 验收：agy 的模型名自带思考档位（如 gemini-4-neon-high）时，角色另配的 effort 不再进启动命令，标签 orca.effort 以模型名为准。
// 黑盒：真后台 + 假 herdr-core，配置写在 orchestration.toml，只经 HTTP 起终端，只看 terminal.run 收到的命令和标签。
// 起角色、起负责人、起调度、起旁活四条路都走到；旁活不写 orca.effort，只看命令。
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, boot, okJson, startGroup } from "./work-groups-805-test-fixture.ts";
import { spawn, spawnOk, workerBody } from "./work-groups-855-test-fixture.ts";
import {
  createLaunchHarness, directOk, dispatchOk, launchedRole, runLaunchCleanups, startDirect, startDispatch,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(runLaunchCleanups);

interface RoleSetup {
  readonly program: "agy" | "claude_code";
  readonly model: string;
  /** 角色配置里的 effort；不写就是没配。 */
  readonly effort?: string | undefined;
}

interface Route {
  readonly name: string;
  readonly role: string;
  readonly launch: (server: RunningServer) => Promise<unknown>;
}

const SPAWN_ROLE: Route = {
  name: "起角色", role: "worker",
  launch: async (server) => {
    const { groupId } = await startGroup(server);
    return spawnOk(await spawn(server, groupId, workerBody({ machine: "m1" })), "workGroups.spawn");
  },
};
const START_LEAD: Route = {
  name: "起负责人", role: "lead",
  launch: async (server) => directOk(await startDirect(server), "workGroups.start"),
};
const START_DISPATCHER: Route = {
  name: "起调度", role: "dispatcher",
  launch: async (server) => dispatchOk(await startDispatch(server), "workGroups.dispatch"),
};
const START_SIDE: Route = {
  name: "起旁活", role: "side_reviewer",
  launch: async (server) => {
    const body = { role: "side_reviewer", projectId: PROJECT_ID, purpose: "Review the draft", prompt: "Write the conclusion file." };
    return okJson(await api(server, "POST", "/side/start", { token: server.ownerToken, body }), "side.start");
  },
};
const ROUTES = [SPAWN_ROLE, START_LEAD, START_DISPATCHER, START_SIDE];

/** 内置的分级表只认 `gemini-helium-` 开头的；补上不带档位的 `gemini-helium`，后台才收这份配置。 */
const MODEL_TIERS = ["[model_tiers]", 'light = ["claude-haiku-", "gemini-4-helium-", "gemini-helium"]'];

function roleToml(role: string, setup: RoleSetup): string {
  return [
    ...MODEL_TIERS,
    `[roles.${role}]`, `ai_program = "${setup.program}"`, `model = "${setup.model}"`,
    'min_model_tier = "light"', "must_differ_vendor_from = []",
    ...(setup.effort !== undefined ? [`effort = "${setup.effort}"`] : []),
  ].join("\n");
}

interface Launched {
  readonly argv: readonly string[];
  /** 启动命令里每个 --effort 的值，`--effort x` 和 `--effort=x` 两种写法都认。 */
  readonly effortArgs: readonly string[];
  readonly effortLabel: string | undefined;
}

/** 按 `setup` 配好角色，走一遍 `route`，取回最后交给核心的启动命令和标签。 */
async function launchWith(route: Route, setup: RoleSetup): Promise<Launched> {
  const h = await createLaunchHarness({ existingLead: true });
  h.launch.spawn.devices.profile("m1").models = [setup.model];
  const { server } = await boot(h, `${roleToml(route.role, setup)}\n`, h.launch);
  await route.launch(server);
  const { argv, labels } = launchedRole(h, route.role).params;
  const line = argv.join(" ");
  expect(line, "the configured model must reach the launch command").toContain(`--model ${setup.model}`);
  const effortArgs = [...line.matchAll(/(?<=^|\s)--effort(?:=|\s+|$)(\S*)/gu)].map((match) => match[1] ?? "");
  return { argv, effortArgs, effortLabel: labels?.["orca.effort"] };
}

/** 模型名自带档位 `tier`，角色另配了一个不一样的 `effort`。 */
const CONFLICTING = [
  { model: "gemini-4-neon-high", tier: "high", effort: "low" },
  { model: "gemini-helium-low", tier: "low", effort: "medium" },
  { model: "claude-sonnet-5-5-high", tier: "high", effort: "medium" },
] as const;
const MATCHING = { model: "gemini-4-neon-high", tier: "high", effort: "high" } as const;

describe.each(ROUTES)("第 1 条 启动命令：$name，agy 模型名自带档位时没有 --effort", (route) => {
  it.each([...CONFLICTING, MATCHING])("$model 配 effort = $effort", async ({ model, effort }) => {
    const { argv, effortArgs } = await launchWith(route, { program: "agy", model, effort });
    expect(effortArgs, `launch command: ${argv.join(" ")}`).toEqual([]);
  });
});

/** CONFLICTING 里每个模型该写的标签：模型名里的档位。 */
const TIER_LABELS = Object.fromEntries(CONFLICTING.map(({ model, tier }) => [model, tier]));

/** 逐个走一遍 CONFLICTING，按模型收回标签；三种起法各自一条测试。 */
async function conflictingLabels(route: Route): Promise<Record<string, string | undefined>> {
  const labels: Record<string, string | undefined> = {};
  for (const { model, effort } of CONFLICTING) {
    labels[model] = (await launchWith(route, { program: "agy", model, effort })).effortLabel;
  }
  return labels;
}

it("第 2 条 标签 orca.effort：起角色，写 agy 模型名里的档位", async () => {
  expect(await conflictingLabels(SPAWN_ROLE)).toEqual(TIER_LABELS);
});

it("第 2 条 标签 orca.effort：起负责人，写 agy 模型名里的档位", async () => {
  expect(await conflictingLabels(START_LEAD)).toEqual(TIER_LABELS);
});

it("第 2 条 标签 orca.effort：起调度，写 agy 模型名里的档位", async () => {
  expect(await conflictingLabels(START_DISPATCHER)).toEqual(TIER_LABELS);
});

/** 照旧的几种：`args` 是命令里该有的 --effort，`label` 是标签该写的档位。 */
const UNCHANGED: readonly (RoleSetup & { readonly what: string; readonly args: readonly string[]; readonly label: string | undefined })[] = [
  { what: "agy 模型名不带档位、配了 effort，照旧加", program: "agy", model: "gemini-helium", effort: "medium", args: ["medium"], label: "medium" },
  { what: "Claude 配了 effort，照旧加", program: "claude_code", model: "claude-opus-5-5", effort: "high", args: ["high"], label: "high" },
  { what: "Claude 模型名里碰巧有 high，照旧加角色配的", program: "claude_code", model: "claude-opus-5-5-high", effort: "low", args: ["low"], label: "low" },
  { what: "agy 模型名自带档位、没配 effort，跟现在一样", program: "agy", model: "gemini-4-neon-high", args: [], label: "high" },
  { what: "agy 模型名不带档位、没配 effort，跟现在一样", program: "agy", model: "gemini-helium", args: [], label: undefined },
  { what: "Claude 没配 effort，跟现在一样", program: "claude_code", model: "claude-opus-5-5", args: [], label: undefined },
];

describe.each(ROUTES)("第 3 条 不许改坏 启动命令：$name", (route) => {
  it.each(UNCHANGED)("$what（$model）", async ({ program, model, effort, args }) => {
    const { argv, effortArgs } = await launchWith(route, { program, model, effort });
    expect(effortArgs, `launch command: ${argv.join(" ")}`).toEqual(args);
  });
});

describe.each([SPAWN_ROLE, START_LEAD, START_DISPATCHER])("第 3 条 不许改坏 标签 orca.effort：$name", (route) => {
  it.each(UNCHANGED)("$what（$model）", async ({ program, model, effort, label }) => {
    expect((await launchWith(route, { program, model, effort })).effortLabel).toBe(label);
  });
});
