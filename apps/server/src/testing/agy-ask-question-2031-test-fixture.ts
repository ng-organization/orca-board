import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationSessionIdSchema,
  ListQuestionsOutputSchema,
  parseJson,
  type PendingQuestion,
  type ProjectSummary,
} from "@orca-board/contract";
import type { Page } from "playwright-core";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { api } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import {
  REPO_PROJECT_ID,
  SceneCore,
  terminal,
} from "../service/board-activity-1124-test-fixture.ts";
import { IPHONE } from "./board-wide-layout-scrollbar-test-fixture.ts";

export const AGY_ASK_AGENT_ID = "m1:t1";
export const AGY_ASK_AGENT_NAME = "agy-ask-worker";
export const AGY_ASK_PROJECT_NAME = "demo-widgets";
const AGY_PID = 65_001;
const AGY_CWD = "/work/demo-widgets-t1";

function makeResolver(): ProjectResolverPort {
  return {
    resolveProject: (): Promise<ProjectSummary> =>
      Promise.resolve({
        kind: "remote_repo",
        id: REPO_PROJECT_ID,
        machineCode: null,
        name: AGY_ASK_PROJECT_NAME,
      }),
    lookupRemoteRepo: () => Promise.resolve("github.com/acme/demo-widgets"),
    clearCache: () => undefined,
  };
}

function makeLocator(transcriptPath: string): SessionLocatorPort {
  return {
    locate: (target) =>
      target.rootPid === AGY_PID
        ? Promise.resolve({
            kind: "located",
            session: {
              provider: "agy",
              sessionId: ConversationSessionIdSchema.parse("sess-agy-2031"),
              filePath: transcriptPath,
              fullFilePath: null,
              fileExists: true,
            },
          })
        : Promise.resolve({ kind: "empty" }),
  };
}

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

export async function withAgyAskPhoneBoard(
  conversation: readonly Readonly<Record<string, unknown>>[],
  run: (session: AgyAskPhoneSession) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "orca-agy-ask-2031-"));
  const transcriptPath = join(root, "transcript.jsonl");
  writeFileSync(
    transcriptPath,
    `${conversation.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );
  const core = new SceneCore([
    terminal("t1", {
      name: AGY_ASK_AGENT_NAME,
      argv: ["agy"],
      cwd: AGY_CWD,
      pid: AGY_PID,
      foreground: { pid: AGY_PID, name: "agy", argv: ["agy"], cwd: AGY_CWD },
      status: {
        state: "blocked",
        app: "agy",
        kind: "question",
        msg: "Waiting for answer",
      },
      status_ms: Date.now() - 30_000,
    }),
  ]);
  let server: RunningServer | null = null;
  try {
    const env = {
      ORCA_HOME: join(root, "orca-home"),
      ORCA_PORT: "0",
      ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
      XDG_RUNTIME_DIR: join(root, "xdg-run"),
      XDG_DATA_HOME: join(root, "xdg-data"),
    };
    const dist = await resolvePrebuiltBoardDist();
    const running = await bootWithDistCleanup(dist, (boardDistDir) =>
      bootWithBoardClock((now) =>
        startServer({
          boardDistDir,
          now,
          configOptions: { env, homeDir: join(root, "home") },
          herdrClient: core.client,
          herdrDispatch: core.base.dispatch,
          projectResolver: makeResolver(),
          sessionLocator: makeLocator(transcriptPath),
        }),
      ),
    );
    server = running;
    await withBoardBrowserContext(IPHONE.context, async (context) => {
      context.setDefaultTimeout(8_000);
      const page = await context.newPage();
      const token = await signInPhone(page, running);
      await run({
        page,
        listQuestions: () => fetchQuestions(running, token),
        openAgentConversation: () => tapOpenAgyConversation(page),
      });
    });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
