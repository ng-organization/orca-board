import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOCAL_TURN_STARTER_MAX_BYTES,
  classifyClaudeTurnStarterRecord,
  isHcFromEnvelopeMessage,
  readLocalClaudeTurnStarterFromTail,
  type TurnStarter,
} from "./claude-turn-starter.ts";
import { createLocalFileSliceReader } from "./local-file-slice-reader.ts";

const cleanDirs: string[] = [];

afterEach(() => {
  while (cleanDirs.length > 0) {
    const dir = cleanDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function writeTempTranscript(records: readonly Readonly<Record<string, unknown>>[]): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-turn-starter-adapter-"));
  cleanDirs.push(dir);
  const filePath = join(dir, "session.jsonl");
  writeFileSync(filePath, records.map((rec) => `${JSON.stringify(rec)}\n`).join(""), "utf8");
  return filePath;
}

describe("isHcFromEnvelopeMessage", () => {
  it("recognizes valid single, nested, quoted, and concatenated envelopes", () => {
    expect(isHcFromEnvelopeMessage('<hc from="t3 lead">hello</hc>')).toBe(true);
    expect(isHcFromEnvelopeMessage("  <HC from='t3' attr=\"a > b\">outer <hc from=\"t4\">inner</hc></hc>\n")).toBe(true);
    expect(isHcFromEnvelopeMessage('<hc from="t1">a</hc><hc from="t2">b</hc>')).toBe(true);
  });

  it("rejects non-envelope text and text outside the envelope", () => {
    expect(isHcFromEnvelopeMessage("plain question")).toBe(false);
    expect(isHcFromEnvelopeMessage('prefix <hc from="t1">inner</hc>')).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc from="t1">inner</hc> suffix')).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc attr="x">no from</hc>')).toBe(false);
  });

  it("handles unclosed and adversarial inputs linearly", () => {
    expect(isHcFromEnvelopeMessage('<hc from="t1">unclosed')).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc from="t1" ')).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc from="t1" attr="unterminated')).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc from="t1" '.repeat(5_000))).toBe(false);
    expect(isHcFromEnvelopeMessage('<hc from="t1">'.repeat(5_000))).toBe(false);
  });
});

describe("classifyClaudeTurnStarterRecord", () => {
  it("handles compact traces regardless of origin", () => {
    const compactCmd = "<command-name>/compact</command-name>\n<command-args></command-args>";
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "human" }, message: { role: "user", content: compactCmd } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "user", isCompactSummary: true, origin: { kind: "human" }, message: { role: "user", content: "sum" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "system", subtype: "compact_boundary", origin: { kind: "human" }, content: "done" })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "internal" }, message: { role: "user", content: compactCmd } })).toBeNull();
  });

  it("applies uniform origin.kind rule to non-compact user records", () => {
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "internal" }, message: { role: "user", content: "hi" } })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "internal" }, message: { role: "user", content: [{ type: "image", source: {} }] } })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "internal" }, message: { role: "user", content: "<command-name>/skill</command-name>" } })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "<command-name>/skill</command-name>" } })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "<command-name>/status</command-name>" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: [{ type: "image", source: {} }] } })).toBe("human");
  });

  it("classifies role markers, hc envelopes, and task notifications as background", () => {
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "[orca-board:role] worker\ntask" } })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({ type: "user", origin: { kind: "human" }, message: { role: "user", content: '<hc from="t1">task</hc>' } })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "<task-notification><task-id>1</task-id></task-notification>" } })).toBe("background");
  });
});

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function forwardScanStarter(records: readonly Readonly<Record<string, unknown>>[]): TurnStarter {
  let last: TurnStarter = "unknown";
  for (const rec of records) {
    const classified = classifyClaudeTurnStarterRecord(rec);
    if (classified !== null) last = classified;
  }
  return last;
}

describe("readLocalClaudeTurnStarterFromTail", () => {
  it("reads lines spanning chunk boundaries and stops at 2MB", async () => {
    const reader = createLocalFileSliceReader();
    const bigHumanPath = writeTempTranscript([
      { type: "user", message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { data: "a".repeat(1_100_000) } }] } },
      { type: "assistant", message: { role: "assistant", content: "seen" } },
    ]);
    const tail1 = await reader.readTail(bigHumanPath, 16_384);
    expect(await readLocalClaudeTurnStarterFromTail(reader, bigHumanPath, tail1)).toBe("human");

    const buriedPath = writeTempTranscript([
      { type: "user", message: { role: "user", content: "too far" } },
      ...Array.from({ length: 6 }, (...[, i]) => ({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${String(i)}`, content: "x".repeat(400_000) }] },
      })),
      { type: "assistant", message: { role: "assistant", content: "done" } },
    ]);
    const tail2 = await reader.readTail(buriedPath, 16_384);
    expect(await readLocalClaudeTurnStarterFromTail(reader, buriedPath, tail2, LOCAL_TURN_STARTER_MAX_BYTES)).toBe("unknown");
  });

  it("matches forward full scan on randomized transcripts", async () => {
    const reader = createLocalFileSliceReader();
    const rng = createRng(99123);
    const pool: readonly (() => Readonly<Record<string, unknown>>)[] = [
      () => ({ type: "user", message: { role: "user", content: "hi" } }),
      () => ({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "<command-name>/ask</command-name>" } }),
      () => ({ type: "user", origin: { kind: "internal" }, message: { role: "user", content: "auto" } }),
      () => ({ type: "user", origin: { kind: "human" }, message: { role: "user", content: "<command-name>/compact</command-name>" } }),
      () => ({ type: "user", isCompactSummary: true, message: { role: "user", content: "summary" } }),
      () => ({ type: "system", subtype: "compact_boundary", content: "compacted" }),
      () => ({ type: "user", message: { role: "user", content: "<task-notification>done</task-notification>" } }),
      () => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "z".repeat(40_000) }] } }),
      () => ({ type: "assistant", message: { role: "assistant", content: "ok" } }),
    ];
    for (let trial = 0; trial < 30; trial += 1) {
      const count = 1 + Math.floor(rng() * 15);
      const records = Array.from({ length: count }, () => {
        const factory = pool[Math.floor(rng() * pool.length)] ?? pool[0];
        return factory !== undefined ? factory() : { type: "assistant", message: { role: "assistant", content: "ok" } };
      });
      const filePath = writeTempTranscript(records);
      const tail = await reader.readTail(filePath, 16_384);
      const actual = await readLocalClaudeTurnStarterFromTail(reader, filePath, tail);
      expect(actual, `trial ${String(trial)}`).toBe(forwardScanStarter(records));
    }
  });
});
