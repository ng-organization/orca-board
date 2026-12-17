// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  type AgentSummary,
} from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";

const agent: AgentSummary = AgentSummarySchema.parse({
  id: AgentIdSchema.parse("m1:t1"),
  terminalId: "m1:t1",
  machineCode: "m1",
  machineLabel: null,
  projectId: "local:m1:aaaaaaaaaaaaaaaa",
  name: "demo",
  provider: "claude_code",
  status: "idle",
  waitingKind: null,
  statusSince: "2026-12-09T10:00:00.000Z",
  activity: null,
  turnSeq: 1,
  conversationSeq: 1,
  parentTerminalId: null,
  roleLabel: null,
  groupLabel: null,
});

afterEach(cleanup);

function startRenaming() {
  const saves: { readonly name: string; readonly finish: () => void }[] = [];
  render(
    <ul role="tree">
      <AgentRow
        locale="zh-CN"
        agent={agent}
        isSidebar
        referenceNowMs={Date.parse("2026-12-09T10:10:00.000Z")}
        isSelected={false}
        tabIndex={0}
        onSelectAgent={() => undefined}
        onMarkReadAgent={() => undefined}
        onRenameAgent={(...[, name]) =>
          new Promise<void>((finish) => {
            saves.push({ name, finish });
          })
        }
      />
    </ul>,
  );
  const row = screen.getByRole("treeitem");
  row.focus();
  fireEvent.keyDown(row, { key: "F2" });
  const input = screen.getByTestId<HTMLInputElement>("agent-rename-input-m1:t1");
  fireEvent.change(input, { target: { value: "修登录页" } });
  return { row, input, saves };
}

it.each(["Enter", "Escape"])(
  "%s pressed while an input method is composing belongs to the input method",
  (key) => {
    const { input, saves } = startRenaming();
    fireEvent.keyDown(input, { key, isComposing: true });
    expect(saves).toEqual([]);
    expect(screen.queryByTestId("agent-rename-input-m1:t1")).toBe(input);
  },
);

it("keeps focus in the name box while saving, then gives it back to the row", async () => {
  const { row, input, saves } = startRenaming();
  fireEvent.keyDown(input, { key: "Enter" });
  // A browser drops focus to <body> as soon as the focused box is disabled, so it must not be.
  expect(input.disabled).toBe(false);
  expect(input.readOnly).toBe(true);
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(saves.map((save) => save.name)).toEqual(["修登录页"]);
  expect(screen.queryByTestId("agent-rename-input-m1:t1")).toBe(input);
  saves[0]?.finish();
  await waitFor(() => {
    expect(document.activeElement).toBe(row);
  });
});
