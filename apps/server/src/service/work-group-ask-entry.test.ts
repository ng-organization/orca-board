import type { DecideReportPayload, WorkGroupInboxEntry } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { buildInboxAsk, parseTicketLabel, placeReport } from "./work-group-ask-entry.ts";

const EARLIER = "2026-12-23T00:00:00.000Z";
const NOW = "2026-12-23T01:00:00.000Z";
const ORIGIN = { fromLead: true, issueNumber: 101, projectId: null };
const REPORT: DecideReportPayload = { kind: "decide", question: "Which way?", options: ["A", "B", "C"], recommendation: "A", reason: "Cheaper" };
const ANSWER = { at: NOW, by: { kind: "owner", terminalId: null }, text: "A", via: "sent", deliveredTo: "m1:t1" } as const;

function entry(id: string, extra: Partial<WorkGroupInboxEntry> = {}): WorkGroupInboxEntry {
  return { id, seq: 1, time: EARLIER, from: "m1:t1", role: "lead", kind: "decide", summary: "Which way?", links: [], read: false, ask: buildInboxAsk(REPORT, ORIGIN, EARLIER), ...extra };
}

const place = (entries: readonly WorkGroupInboxEntry[], report: WorkGroupInboxEntry, replaces?: string, own = true) =>
  placeReport({ entries, report, replaces, existing: entries.find((item) => item.id === report.id), isOwn: () => own });

describe("上报变成收件箱条目", () => {
  it("没写的影响存 null，不当成没事", () => {
    const free = { costsMoney: false, sendsOut: false, irreversible: false };
    expect(buildInboxAsk(REPORT, ORIGIN, NOW).optionEffects).toEqual([null, null, null]);
    expect(buildInboxAsk({ ...REPORT, optionEffects: [free, null, null] }, ORIGIN, NOW).optionEffects).toEqual([free, null, null]);
  });

  it("没说是要人定还是要人动手的，不替他填", () => {
    expect(buildInboxAsk(REPORT, ORIGIN, NOW)).not.toHaveProperty("needs");
    expect(buildInboxAsk({ ...REPORT, needs: "decide" }, ORIGIN, NOW)).toHaveProperty("needs", "decide");
  });

  it("单号标签认不出就是 null", () => {
    expect(["101", undefined, "", "0", "#101", "99999999999999999999"].map(parseTicketLabel)).toEqual([101, null, null, null, null, null]);
  });

  it("标签先到、正式后到：换成全的，已写的答复和等的时间留住", () => {
    const placeholder: WorkGroupInboxEntry = { ...entry("e1", { recoveredFromLabel: true, answer: ANSWER }), ask: undefined };
    const placed = place([placeholder], entry("e1", { time: NOW, ask: buildInboxAsk(REPORT, ORIGIN, NOW) }));
    expect(placed).toMatchObject({ ok: true, changed: true, entry: { recoveredFromLabel: false, answer: ANSWER, ask: { since: EARLIER, options: ["A", "B", "C"] } } });
  });

  it("同一次上报重发：什么都不改", () => {
    expect(place([entry("e1")], entry("e1", { time: NOW }))).toMatchObject({ ok: true, changed: false, entry: { time: EARLIER } });
  });

  it("改问法：版本加一，等的时间沿用，旧的同时标成被顶掉", () => {
    const placed = place([entry("e1")], entry("e2", { ask: buildInboxAsk(REPORT, ORIGIN, NOW) }), "e1");
    if (!placed.ok || !placed.changed) throw new Error("没有写入");
    expect(placed.entries.map(({ id, supersededBy, ask }) => [id, supersededBy, ask?.version, ask?.since])).toEqual([["e1", "e2", 1, EARLIER], ["e2", undefined, 2, EARLIER]]);
  });

  it.each([
    ["不在", [], true, "not in this inbox"],
    ["不是要你定", [entry("e1", { kind: "stuck" })], true, "stuck"],
    ["不是自己报的", [entry("e1")], false, "someone else"],
    ["已经答过", [entry("e1", { answer: ANSWER })], true, "already answered"],
    ["已经被顶掉", [entry("e1", { supersededBy: "e0" })], true, "already replaced"],
  ] as const)("要顶掉的那条%s：拒绝，说明是哪种", (label, entries, own, reason) => {
    const placed = place(entries, entry("e2"), "e1", own);
    expect(placed.ok ? "" : placed.message, label).toContain(reason);
  });
});
