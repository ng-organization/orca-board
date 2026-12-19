import { LOCAL_MACHINE_CODE, ProjectIdSchema } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createQuestionService } from "./question-service.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";

const DEMO_PROJECT = ProjectIdSchema.parse("repo:fedcba9876543210");
const ASK_INPUT = {
  source: "cli" as const,
  kind: "ask_user" as const,
  askUser: {
    items: [
      {
        question: "Continue?",
        multiSelect: false,
        allowFreeText: true,
        options: [{ label: "Yes" }],
      },
    ],
  },
};

function buildOverrideToml(): string {
  return [
    "[roles.implementer]",
    "layer = 2",
    'display_name = "implementer"',
    'summary = "Escalating custom role"',
    'invocation = "cli"',
    'ai_program = "agy"',
    'model = "gemini-helium-high"',
    "escalate_questions_to_parent = true",
    'tool_policy = "worker"',
    "",
    "[roles.explorer]",
    "layer = 2",
    'display_name = "explorer"',
    'summary = "Non-escalating custom role"',
    'invocation = "cli"',
    'ai_program = "agy"',
    'model = "gemini-helium-high"',
    "escalate_questions_to_parent = false",
    'tool_policy = "read_only"',
    "",
  ].join("\n");
}

async function setupQuestionHarness(localOverrideToml?: string) {
  const core = new FakeWorkGroupCore("/tmp/question-roles");
  const loaded = await loadOrchestrationConfig(
    localOverrideToml !== undefined ? { localOverrideToml } : undefined,
  );
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({
    store,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 50, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient: core.client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger,
    activityThrottleMs: 10,
    crashedAgentRetentionHours: 1,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const questionService = createQuestionService({
    boardService,
    herdrDispatch: core.dispatch,
    store,
    logger,
    roles: loaded.roles,
  });
  const cleanup = async (): Promise<void> => {
    questionService.close();
    await boardService.stop();
    store.close();
  };
  return { core, authService, boardService, questionService, cleanup };
}

it("evaluates escalateQuestionsToParent from role table for role credentials and standalone orca.role labels", async () => {
  const h = await setupQuestionHarness(buildOverrideToml());
  try {
    for (const [role, expected] of [
      ["worker", true],
      ["implementer", true],
      ["explorer", false],
    ] as const) {
      const issued = h.authService.issueCredential({
        kind: "role",
        role,
        machineCode: LOCAL_MACHINE_CODE,
        projectId: DEMO_PROJECT,
        workGroupId: "m1:wg-805-c0ffee",
        issueNumber: 805,
      });
      const auth = h.authService.authenticateBearerHeaderWithMeta(`Bearer ${issued.token}`);
      if (auth === null) throw new Error("expected valid role credential");
      const res = h.questionService.registerQuestion(auth, ASK_INPUT);
      expect(res.ok && res.output.question.isWorkerRole, role).toBe(expected);
    }

    for (const [termId, role, expected] of [
      ["m1:t21", "worker", true],
      ["m1:t22", "implementer", true],
      ["m1:t23", "explorer", false],
    ] as const) {
      await h.core.addTerminal(termId, { "orca.role": role });
      const issued = h.authService.issueCredential(
        { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: termId },
        300,
        { origin: "restricted_hook", boundAgentId: termId },
      );
      const auth = h.authService.authenticateBearerHeaderWithMeta(`Bearer ${issued.token}`);
      if (auth === null) throw new Error("expected valid standalone credential");
      const res = h.questionService.registerQuestion(auth, ASK_INPUT);
      expect(res.ok && res.output.question.isWorkerRole, termId).toBe(expected);
    }
  } finally {
    await h.cleanup();
  }
});

it("respects local override turning worker escalate_questions_to_parent to false", async () => {
  const h = await setupQuestionHarness("[roles.worker]\nescalate_questions_to_parent = false\n");
  try {
    await h.core.addTerminal("m1:t31", { "orca.role": "worker" });
    const issued = h.authService.issueCredential(
      { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t31" },
      300,
      { origin: "restricted_hook", boundAgentId: "m1:t31" },
    );
    const auth = h.authService.authenticateBearerHeaderWithMeta(`Bearer ${issued.token}`);
    if (auth === null) throw new Error("expected valid standalone credential");
    const res = h.questionService.registerQuestion(auth, ASK_INPUT);
    expect(res.ok && res.output.question.isWorkerRole).toBe(false);
  } finally {
    await h.cleanup();
  }
});
