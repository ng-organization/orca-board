import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it } from "vitest";
import { HerdrTerminalSchema } from "../adapters/herdr-types.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MachineRegistry } from "./board-machine-registry.ts";

// 终端的角色从标签里取：手起的写 `role`，`orca` 起的只写 `orca.role`。取不到角色，看板左栏就按普通终端跟着上级挂。

const registry = new MachineRegistry(createSqliteStore({ dbFile: ":memory:", backupsDir: "" }));

function roleLabelOf(labels: Readonly<Record<string, string>>): string | null {
  const terminal = HerdrTerminalSchema.parse({
    address: "t1", name: "claude-t1", parent: null, labels, argv: ["claude"], cwd: "/work/demo", state: "live",
    created_ms: Date.parse("2026-12-23T10:00:00.000Z"), title: "", turn: 1, reported: true,
    status: { state: "idle", app: "claude-code" }, status_ms: null, foreground: null,
  });
  return registry.extractParentLabels(terminal, LOCAL_MACHINE_CODE).roleLabel;
}

it.each([
  { title: "负责人", labels: { group: "wg-1-abc123", "orca.role": "lead" }, role: "lead" },
  { title: "组里角色", labels: { group: "wg-1-abc123", "orca.role": "worker.simple" }, role: "worker.simple" },
  { title: "旁活", labels: { group: "side", "orca.side": "1", "orca.role": "side_reviewer" }, role: "side_reviewer" },
  { title: "底座", labels: { "orca.role": "base" }, role: "base" },
])("只写了 orca.role 的$title → 取得到角色 $role", ({ labels, role }) => {
  expect(roleLabelOf(labels)).toBe(role);
});

it("role 是空的 → 用 orca.role", () => {
  expect(roleLabelOf({ role: "", "orca.role": "lead" })).toBe("lead");
});

it("两个都写了 → 以 role 为准", () => {
  expect(roleLabelOf({ role: "reviewer", "orca.role": "lead" })).toBe("reviewer");
});

it.each([
  { title: "都没写", labels: { group: "g1" } },
  { title: "都是空的", labels: { role: "", "orca.role": "" } },
])("$title → 没有角色", ({ labels }) => {
  expect(roleLabelOf(labels)).toBeNull();
});
