import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { ORCA_NAME_LABEL } from "./board-helpers.ts";
import {
  extractPlainTerminalDisplayName,
  resolveAgentDisplayParts,
  stripProjectPrefixFromWhere,
} from "./status-calculator.ts";

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t2",
    name: null,
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/workspace/demo-repo",
    state: "live",
    created_ms: 1_700_000_000_000,
    title: "",
    turn: 1,
    reported: true,
    status: null,
    ...overrides,
  };
}

it("resolveAgentDisplayParts uses four tiers: typed name, where label, non-address terminal name, folder name", () => {
  expect(resolveAgentDisplayParts(makeTerminal({
    name: "raw-name",
    labels: { where: "main / tab", [ORCA_NAME_LABEL]: "  custom title  " },
  }))).toEqual({ name: "custom title", customName: "custom title", defaultFolderName: null });

  expect(resolveAgentDisplayParts(makeTerminal({
    name: "t2",
    labels: { where: "修复登录页" },
  }))).toEqual({ name: "修复登录页", customName: null, defaultFolderName: null });
});

it("resolveAgentDisplayParts keeps a non-address terminal name as tier 3", () => {
  expect(resolveAgentDisplayParts(makeTerminal({ name: "raw-name" }))).toEqual({
    name: "raw-name", customName: null, defaultFolderName: null,
  });
});

it("resolveAgentDisplayParts never shows an address-like terminal name and returns the bare folder", () => {
  for (const name of ["t13p", "m1:t13", null]) {
    expect(resolveAgentDisplayParts(makeTerminal({
      address: "t13",
      name,
      cwd: "/home/alice/repo-beta",
    }), "/home/alice")).toEqual({
      name: "repo-beta",
      customName: null,
      defaultFolderName: "repo-beta",
    });
  }
});

it("extractPlainTerminalDisplayName keeps plain terminal names unchanged", () => {
  expect(extractPlainTerminalDisplayName(makeTerminal({ address: "t2", name: "   " }))).toBe("t2");
  expect(extractPlainTerminalDisplayName(makeTerminal({ address: "box2/t9", name: "shell" }))).toBe("shell");
});

it("extractPlainTerminalDisplayName skips a where title that ends with a tab index", () => {
  for (const where of ["orca-board / A / 4", "orca-board / A / B / 18"]) {
    expect(extractPlainTerminalDisplayName(makeTerminal({ name: "dev-shell", labels: { where } }))).toBe("dev-shell");
  }
});

it("extractPlainTerminalDisplayName turns control characters inside a label into a space", () => {
  for (const labels of [
    { [ORCA_NAME_LABEL]: "修复\u0007登录页" },
    { title: "修复\u0007登录页" },
    { where: "orca-board / 修复\u0007登录页" },
  ]) {
    expect(extractPlainTerminalDisplayName(makeTerminal({ name: "dev-shell", labels }))).toBe("修复 登录页");
  }
});

it("stripProjectPrefixFromWhere strips only the owning project prefix and keeps non-empty values", () => {
  expect(stripProjectPrefixFromWhere("orca-board / 负责人：首页项目卡", "orca-board")).toBe("负责人：首页项目卡");
  expect(stripProjectPrefixFromWhere("orca-board / A / B", "orca-board")).toBe("A / B");
  expect(stripProjectPrefixFromWhere("修复登录页", "orca-board")).toBe("修复登录页");
  expect(stripProjectPrefixFromWhere("other-repo / 负责人：首页项目卡", "orca-board")).toBe("other-repo / 负责人：首页项目卡");
  expect(stripProjectPrefixFromWhere("orca-board2 / 负责人", "orca-board")).toBe("orca-board2 / 负责人");
  expect(stripProjectPrefixFromWhere("orca-board/负责人", "orca-board")).toBe("orca-board/负责人");
  expect(stripProjectPrefixFromWhere("orca-board /   ", "orca-board")).toBe("orca-board /   ");
  expect(stripProjectPrefixFromWhere("orca-board / 负责人", null)).toBe("orca-board / 负责人");
  expect(stripProjectPrefixFromWhere("orca-board / 负责人", "   ")).toBe("orca-board / 负责人");
});

it("resolveAgentDisplayParts strips project prefix from where label only, never from orca.name", () => {
  expect(resolveAgentDisplayParts(makeTerminal({
    labels: { where: "orca-board / 负责人：首页项目卡" },
  }), undefined, "orca-board")).toEqual({
    name: "负责人：首页项目卡", customName: null, defaultFolderName: null,
  });

  expect(resolveAgentDisplayParts(makeTerminal({
    labels: { [ORCA_NAME_LABEL]: "orca-board / 自定义", where: "orca-board / 负责人：首页项目卡" },
  }), undefined, "orca-board")).toEqual({
    name: "orca-board / 自定义", customName: "orca-board / 自定义", defaultFolderName: null,
  });
});

it("resolveAgentDisplayParts strips project prefix from where label before truncating to MAX_AGENT_NAME_LENGTH", () => {
  const withinLimit = "a".repeat(118);
  expect(resolveAgentDisplayParts(makeTerminal({
    labels: { where: `orca-board / ${withinLimit}` },
  }), undefined, "orca-board")).toEqual({
    name: withinLimit, customName: null, defaultFolderName: null,
  });

  const overLimit = "b".repeat(130);
  expect(resolveAgentDisplayParts(makeTerminal({
    labels: { where: `orca-board / ${overLimit}` },
  }), undefined, "orca-board")).toEqual({
    name: "b".repeat(120), customName: null, defaultFolderName: null,
  });
});

it("#1153 resolveAgentDisplayParts skips numeric tab indices in where and falls back to terminal name, purpose label, or folder", () => {
  expect(resolveAgentDisplayParts(makeTerminal({
    name: "wk-coding-queue",
    labels: { where: "orca-board / 4" },
  }), undefined, "orca-board")).toEqual({
    name: "wk-coding-queue", customName: null, defaultFolderName: null,
  });

  expect(resolveAgentDisplayParts(makeTerminal({
    name: "wk-ci-watch",
    labels: { where: "orca-board / 18", purpose: "ticket" },
  }), undefined, "orca-board")).toEqual({
    name: "wk-ci-watch", customName: null, defaultFolderName: null,
  });

  expect(resolveAgentDisplayParts(makeTerminal({
    name: null,
    labels: { where: "orca-board / 5", purpose: "ci-watch" },
  }), undefined, "orca-board")).toEqual({
    name: "ci-watch", customName: null, defaultFolderName: null,
  });

  expect(resolveAgentDisplayParts(makeTerminal({
    name: "t2",
    cwd: "/workspace/orca-board",
    labels: { where: "orca-board / 9" },
  }), undefined, "orca-board")).toEqual({
    name: "orca-board", customName: null, defaultFolderName: "orca-board",
  });
});
