import { utimesSync, writeFileSync } from "node:fs";
import {
  AgentIdSchema,
  ListQuestionsOutputSchema,
  parseJson,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Page } from "playwright-core";
import {
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { api } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import {
  agyTerminal,
  bootSidebarScene,
  nudgeScene,
} from "./board-sidebar-1153-test-fixture.ts";
import { IPHONE } from "./board-wide-layout-scrollbar-test-fixture.ts";

export const AGY_ASK_AGENT_ID = "m1:t1";
const AGY_ASK_AGENT_NAME = "agy-ask-worker";

export interface AgyAskPhoneSession {
  readonly page: Page;
  readonly listQuestions: () => Promise<readonly PendingQuestion[]>;
  readonly openAgentConversation: () => Promise<void>;
}

async function fetchQuestions(
  server: RunningServer,
  token: string,
): Promise<readonly PendingQuestion[]> {
  const res = await api(server, "GET", "/questions", { token });
  if (res.status !== 200) {
    throw new Error(`listing questions failed with status ${String(res.status)}`);
  }
  return parseJson(res.text, ListQuestionsOutputSchema).questions;
}

async function signInPhone(page: Page, server: RunningServer): Promise<string> {
  const authorized = page.waitForRequest(
    (req) => req.headers()["authorization"]?.startsWith("Bearer ") === true,
  );
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  const header = (await authorized).headers()["authorization"] ?? "";
  await page
    .getByTestId("project-list")
    .filter({ visible: true })
    .waitFor({ state: "visible" });
  return header.slice("Bearer ".length);
}

async function tapOpenAgyConversation(page: Page): Promise<void> {
  const row = page
    .getByTestId(`agent-open-${AGY_ASK_AGENT_ID}`)
    .filter({ visible: true });
  if ((await row.count()) === 0) {
    await page
      .locator('[data-testid^="project-row-"] [aria-expanded="false"]')
      .filter({ visible: true })
      .first()
      .tap();
  }
  await row.first().tap();
  await page
    .getByTestId("conversation-view")
    .filter({ visible: true })
    .waitFor({ state: "visible" });
}

function writeAgyTranscript(
  server: RunningServer,
  conversation: readonly Readonly<Record<string, unknown>>[],
  mtimeMs: number,
): void {
  const session = server.store.listConversationSessions(
    AgentIdSchema.parse(AGY_ASK_AGENT_ID),
  )[0];
  const filePath = session?.filePath ?? null;
  if (filePath === null) {
    throw new Error(`missing seeded agy session for ${AGY_ASK_AGENT_ID}`);
  }
  writeFileSync(
    filePath,
    `${conversation.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );
  const mtimeSec = mtimeMs / 1_000;
  utimesSync(filePath, mtimeSec, mtimeSec);
}

export async function withAgyAskPhoneBoard(
  conversation: readonly Readonly<Record<string, unknown>>[],
  run: (session: AgyAskPhoneSession) => Promise<void>,
): Promise<void> {
  const nowMs = Date.now();
  const dist = await resolvePrebuiltBoardDist();
  try {
    const scene = await bootSidebarScene({
      distDir: dist.distDir,
      bootAtMs: nowMs - 30_000,
      settleAtMs: nowMs,
      transcripts: { t1: nowMs - 30_000 },
      terminals: [
        agyTerminal("t1", {
          name: AGY_ASK_AGENT_NAME,
          status: {
            state: "blocked",
            app: "agy",
            kind: "question",
            msg: "Waiting for answer",
          },
          status_ms: nowMs - 30_000,
        }),
      ],
    });
    try {
      writeAgyTranscript(scene.server, conversation, nowMs);
      await nudgeScene(scene);
      await withBoardBrowserContext(IPHONE.context, async (context) => {
        context.setDefaultTimeout(8_000);
        const page = await context.newPage();
        const token = await signInPhone(page, scene.server);
        await run({
          page,
          listQuestions: () => fetchQuestions(scene.server, token),
          openAgentConversation: () => tapOpenAgyConversation(page),
        });
      });
    } finally {
      await scene.close();
    }
  } finally {
    await dist.cleanup();
  }
}
