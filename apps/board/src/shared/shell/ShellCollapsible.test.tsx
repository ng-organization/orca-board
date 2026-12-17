// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FlatTreeRow } from "../../agents/tree/terminal-tree-rows.ts";
import { TreeRowItem } from "../../terminals/tree/ProjectTreeRows.tsx";
import {
  ShellCollapsiblePanel,
  ShellCollapsibleRoot,
  ShellCollapsibleTrigger,
} from "./ShellCollapsible.tsx";

afterEach(() => {
  cleanup();
});

it("links aria-controls to a mounted panel element when ShellCollapsiblePanel is rendered", () => {
  const label = t("zh-CN", "board.project_toggle_aria", { name: "demo" });
  render(
    <ShellCollapsibleRoot open onOpenChange={() => undefined}>
      <ShellCollapsibleTrigger ariaLabel={label} testId="with-panel-trigger">
        <span>{label}</span>
      </ShellCollapsibleTrigger>
      <ShellCollapsiblePanel>
        <div>{label}</div>
      </ShellCollapsiblePanel>
    </ShellCollapsibleRoot>,
  );

  const trigger = screen.getByTestId("with-panel-trigger");
  const controlsId = trigger.getAttribute("aria-controls");
  expect(controlsId).not.toBeNull();
  expect(controlsId === null ? null : document.getElementById(controlsId)).not.toBeNull();
});

it("omits dangling aria-controls on panel-less PlainToggleRow triggers in both collapsed and expanded states", () => {
  const baseRow: FlatTreeRow = {
    kind: "plain_toggle",
    key: "plain-toggle-p1",
    toggleId: "p1",
    isProjectRoot: true,
    count: 2,
    expanded: false,
    depth: 0,
    guides: [],
    parentRowKey: null,
  };
  const noop = vi.fn();
  const { rerender } = render(
    <ul>
      <TreeRowItem
        locale="zh-CN"
        row={baseRow}
        isSidebar
        referenceNowMs={0}
        selectedAgentId={null}
        selectedTerminalId={null}
        tabIndex={0}
        onFocusRow={noop}
        onKeyDownRow={noop}
        onSelectAgent={noop}
        onMarkReadAgent={noop}
        onSelectTerminal={noop}
        onTogglePlainGroup={noop}
      />
    </ul>,
  );

  const trigger = screen.getByTestId("plain-terminals-toggle-p1");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.hasAttribute("aria-controls")).toBe(false);

  rerender(
    <ul>
      <TreeRowItem
        locale="zh-CN"
        row={{ ...baseRow, expanded: true }}
        isSidebar
        referenceNowMs={0}
        selectedAgentId={null}
        selectedTerminalId={null}
        tabIndex={0}
        onFocusRow={noop}
        onKeyDownRow={noop}
        onSelectAgent={noop}
        onMarkReadAgent={noop}
        onSelectTerminal={noop}
        onTogglePlainGroup={noop}
      />
    </ul>,
  );

  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.hasAttribute("aria-controls")).toBe(false);
});
