// @vitest-environment happy-dom
// 整页看板：同一个项目里两个对接同时在时左栏摊平，多出来的那个没了，不用刷新就挂回去；摊平时每一行都点得开自己的对话。
// 谁挂在谁下面的各种情形在 ./team-tree-roles.unique-anchor.test.ts，这里只看打开着的页面。
// 两种视图：电脑看左栏 `sidebar-project-list`，鼠标点；iPhone 看首页和抽屉里的 `project-list`，手指点（tapWithFinger，不拿 click() 冒充）。
import { Segment3BoardEventSchema, type ConversationEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  IDS,
  PROJECT_A,
  shapeIn,
  spec,
  standardSet,
  teamBoardProps,
  teamShape,
  type Shape,
  type TermSpec,
} from "../../testing/agents-tree/team-tree-test-fixture.ts";
import { tapWithFinger } from "../../testing/board-shell/foreground-version-update-test-fixture.tsx";
import { QueueStream, createFakeSeg3Fetch } from "../../testing/conversation/board-conversation-test-fixture.ts";

type View = "电脑" | "iPhone";
const VIEWS: readonly View[] = ["电脑", "iPhone"];

const originalMatchMedia: unknown = Reflect.get(window, "matchMedia");

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

const FAKE_LIAISON = "m1:t9";
const SIDE = "m1:t50";
/** 标准一套，加一个假对接（刚有动静，排在真的前面）和一个旁活。 */
const SPECS: readonly TermSpec[] = [
  ...standardSet(),
  spec("Q2", FAKE_LIAISON, { role: "liaison", status: "waiting" }),
  spec("RS", SIDE, { role: "researcher", group: "side", parent: IDS.Q }),
];
const FLAT: Shape = {
  ...teamShape({ q: false, s: true }),
  "agent-q": [1, null], "agent-q2": [1, null], "agent-rs": [1, null],
};
const UNDER_REAL: Shape = { ...teamShape({ q: true, s: true }), "agent-rs": [2, "agent-q"] };

/** 要点开的四行：终端编号和它自己的对话内容。 */
const REPLIES: ReadonlyArray<readonly [id: string, reply: string]> = [
  [IDS.Q, "真对接的对话"], [FAKE_LIAISON, "假对接的对话"], [IDS.S, "调度的对话"], [SIDE, "旁活的对话"],
];

function enterIphoneView(): void {
  const matching = new Set(["(pointer: coarse)", "(hover: none)"]);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => Object.assign(new EventTarget(), {
      matches: matching.has(query), media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
    }),
  });
}

function conversationResponse(agentId: string, text: string): Response {
  const sessionId = `sess-${agentId}`;
  return Response.json({
    agentId, serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId, isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [{ id: `reply-${agentId}`, sessionId, timestamp: "2026-12-10T10:05:00.000Z", kind: "assistant_reply", text, isError: false, truncated: false, outputId: null }],
  });
}

/** 假后台：四个要点开的终端各回自己的一段对话，别的照共用的假后台。 */
function fetchWithReplies(): typeof globalThis.fetch {
  const replies = new Map(REPLIES);
  const fallback = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, new QueueStream<ConversationEvent>());
  return (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const agentId = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(decodeURIComponent(new URL(href).pathname))?.[1] ?? "";
    const reply = replies.get(agentId);
    return reply === undefined ? fallback(input, init) : Promise.resolve(conversationResponse(agentId, reply));
  };
}

async function press(view: View, element: HTMLElement): Promise<void> {
  if (view === "电脑") await userEvent.setup().click(element);
  else tapWithFinger(element);
}

/** 把列表里的项目展开，等到有行。 */
async function expandProject(view: View, list: HTMLElement): Promise<HTMLElement> {
  const closed = (await within(list).findByTestId(`project-row-${PROJECT_A}`)).querySelector<HTMLElement>('[aria-expanded="false"]');
  if (closed !== null) await press(view, closed);
  await within(list).findByTestId(`agent-open-${IDS.S}`);
  return list;
}

async function openBoard(view: View) {
  if (view === "iPhone") enterIphoneView();
  const board = teamBoardProps(SPECS);
  const { credentialStore } = board.props;
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore?.read() ?? null, fetch: fetchWithReplies() });
  render(<BoardApp {...board.props} apiBundle={apiBundle} />);
  const list = await expandProject(view, await screen.findByTestId(view === "电脑" ? "sidebar-project-list" : "project-list"));
  return { list, pushEvent: board.pushEvent };
}

/** 对话开着时再看列表：电脑的左栏一直在；iPhone 用手指点左上角，从抽屉里看。 */
async function listBesideConversation(view: View): Promise<HTMLElement> {
  if (view === "电脑") return screen.getByTestId("sidebar-project-list");
  tapWithFinger(await screen.findByTestId("mobile-drawer-trigger"));
  return expandProject(view, await within(await screen.findByRole("dialog")).findByTestId("project-list"));
}

it.each(VIEWS)("第 3 条（%s）：打开着的看板收到「假对接没了」，不刷新，调度、旁活、各组自己挂回真对接下面", async (view) => {
  const { list, pushEvent } = await openBoard(view);
  expect(...shapeIn(list, PROJECT_A, SPECS)).toEqual(FLAT);

  pushEvent(Segment3BoardEventSchema.parse({
    kind: "agent_removed", seq: 2, serverTime: "2026-12-10T10:11:00.000Z", projectId: PROJECT_A, agentId: FAKE_LIAISON,
  }));
  await waitFor(() => { expect(within(list).queryByTestId(`agent-open-${FAKE_LIAISON}`)).toBeNull(); });
  expect(list.isConnected, "还是同一份列表，没有重开页面").toBe(true);
  expect(...shapeIn(list, PROJECT_A, SPECS)).toEqual(UNDER_REAL);
});

it.each(VIEWS)("第 6 条（%s）：两个对接同时在时，点两个对接、调度、旁活，各自打开自己的对话，左栏一直摊平着", async (view) => {
  let { list } = await openBoard(view);
  expect(...shapeIn(list, PROJECT_A, SPECS)).toEqual(FLAT);

  for (const [id, reply] of REPLIES) {
    await press(view, within(list).getByTestId(`agent-open-${id}`));
    await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toContain(reply); });
    expect(screen.queryByTestId("conversation-error"), "对话不报错").toBeNull();
    list = await listBesideConversation(view);
    const selected = within(list).getAllByRole("treeitem").filter((row) => row.getAttribute("aria-selected") === "true");
    expect(selected.map((row) => row.getAttribute("data-terminal-id")), "选中的只有点的那一行").toEqual([id]);
    expect(...shapeIn(list, PROJECT_A, SPECS)).toEqual(FLAT);
  }
});
