import { describe, expect, it } from "vitest";
import { findMemberActivity } from "./work-group-member-activity.ts";

const status = (state: "idle" | "working" | "done" | "blocked" | "error") => ({ state });

describe("一个终端还有没有活 (#1380)", () => {
  it.each([
    { when: "停着，没报后台任务", terminal: { status: status("idle") }, kind: undefined },
    { when: "做完了，后台任务是空的", terminal: { status: status("done"), records: {} }, kind: undefined },
    { when: "后台任务都结束了，有一条出错", terminal: { status: status("done"), records: { a: status("done"), b: status("error") } }, kind: undefined },
    { when: "后台任务还有一条在跑", terminal: { status: status("done"), records: { a: status("done"), b: status("working") } }, kind: "background_task" },
    { when: "后台任务停在等人批", terminal: { status: status("idle"), records: { a: status("blocked") } }, kind: "background_task" },
    { when: "自己在干活", terminal: { status: status("working") }, kind: "working" },
    { when: "在等人批", terminal: { status: status("blocked") }, kind: "waiting" },
    { when: "出错停下", terminal: { status: status("error") }, kind: "waiting" },
    { when: "状态是 null", terminal: { status: null }, kind: "status_unknown" },
    { when: "没有状态字段", terminal: {}, kind: "status_unknown" },
  ])("$when → $kind", ({ terminal, kind }) => {
    expect(findMemberActivity(terminal)?.kind).toBe(kind);
  });
});
