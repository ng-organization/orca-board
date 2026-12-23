// 换了编排配置不用重启后台：同一个问题服务实例，中途换角色表，看哪些角色的问题要转给上级。对应工单标准 6。
// 接口约定见 ../testing/live-orchestration-config-test-fixture.ts 开头。
import { LOCAL_MACHINE_CODE, type RegisterQuestionInput } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  LIVE_PROJECT, loadLiveConfig, onLiveConfigCleanup, runLiveConfigCleanups, startLiveBoard,
} from "../testing/live-orchestration-config-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createQuestionService } from "./question-service.ts";

afterEach(runLiveConfigCleanups);

const ASK: RegisterQuestionInput = {
  source: "cli", kind: "ask_user",
  askUser: { items: [{ question: "Continue?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
};

function roleToml(id: string, escalate: boolean): string {
  return `[roles.${id}]\nlayer = 2\ndisplay_name = "${id}"\nsummary = "Custom role."\ninvocation = "cli"\nai_program = "agy"\nmodel = "gemini-helium-high"\nescalate_questions_to_parent = ${String(escalate)}\ntool_policy = "read_only"`;
}

async function setup() {
  const live = await loadLiveConfig(
    [roleToml("builder", true), roleToml("scout", false)].join("\n"),
    [roleToml("builder", false), roleToml("scout", true)].join("\n"),
  );
  const core = new FakeWorkGroupCore("/tmp/orca-live-config-questions");
  const { store, logger, authService, boardService } = await startLiveBoard(core, core.client);
  const questionService = createQuestionService({
    boardService, herdrDispatch: core.dispatch, store, logger, roles: live.initial.roles, getOrchestration: () => live.current,
  });
  onLiveConfigCleanup(() => { questionService.close(); });
  const ask = (token: string): boolean => {
    const auth = authService.authenticateBearerHeaderWithMeta(`Bearer ${token}`);
    if (auth === null) throw new Error("expected a valid credential");
    const res = questionService.registerQuestion(auth, ASK);
    if (!res.ok) throw new Error(`registerQuestion failed: ${JSON.stringify(res)}`);
    return res.output.question.isWorkerRole;
  };
  return { live, core, authService, ask };
}

it("标准 6：换角色表以后，带角色凭证的提问按新表决定转不转给上级", async () => {
  const { live, authService, ask } = await setup();
  const askAs = (role: string): boolean => ask(authService.issueCredential({
    kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: LIVE_PROJECT, workGroupId: "m1:wg-1272-c0ffee", issueNumber: 1272,
  }).token);
  expect({ builder: askAs("builder"), scout: askAs("scout") }).toEqual({ builder: true, scout: false });
  live.current = live.next;
  expect({ builder: askAs("builder"), scout: askAs("scout") }).toEqual({ builder: false, scout: true });
});

it("标准 6：换角色表以后，终端上贴着角色标签的 AI 提问也按新表决定", async () => {
  const { live, core, authService, ask } = await setup();
  await core.addTerminal("m1:t21", { "orca.role": "builder" });
  await core.addTerminal("m1:t22", { "orca.role": "scout" });
  const askFrom = (agentId: string): boolean => ask(authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300, { origin: "restricted_hook", boundAgentId: agentId },
  ).token);
  expect({ builder: askFrom("m1:t21"), scout: askFrom("m1:t22") }).toEqual({ builder: true, scout: false });
  live.current = live.next;
  expect({ builder: askFrom("m1:t21"), scout: askFrom("m1:t22") }).toEqual({ builder: false, scout: true });
});
