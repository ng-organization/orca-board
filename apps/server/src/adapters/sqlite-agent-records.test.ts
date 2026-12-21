import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentIdSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
} from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createSqliteStore, type StoragePort } from "./sqlite-store.ts";

const CountRowSchema = z.object({ n: z.number().int().nonnegative() });
const AGENT_ID = AgentIdSchema.parse("m1:t9");
const BASE_INPUT = {
  agentId: AGENT_ID,
  terminalId: TerminalIdSchema.parse("m1:t9"),
  machineCode: MachineCodeSchema.parse("m1"),
  provider: "claude_code" as const,
};
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const T0 = "2026-12-21T08:00:00.000Z";

interface Probe {
  readonly store: StoragePort;
  readonly writeCount: () => number;
  readonly close: () => void;
}

function createProbe(): Probe {
  const dir = mkdtempSync(join(tmpdir(), "orca-sqlite-noop-upsert-"));
  const dbFile = join(dir, "orca.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const probeDb = new DatabaseSync(dbFile);
  probeDb.exec(`
    CREATE TABLE writes (seq INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL);
    CREATE TRIGGER trg_ins AFTER INSERT ON agent_records BEGIN INSERT INTO writes (op) VALUES ('ins'); END;
    CREATE TRIGGER trg_upd AFTER UPDATE ON agent_records BEGIN INSERT INTO writes (op) VALUES ('upd'); END;
  `);
  return {
    store,
    writeCount: () => CountRowSchema.parse(probeDb.prepare("SELECT COUNT(*) AS n FROM writes").get()).n,
    close: () => {
      probeDb.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let probe: Probe;

beforeEach(() => {
  probe = createProbe();
});

afterEach(() => {
  probe.close();
});

function seedFullRecord() {
  return probe.store.upsertAgentRecord({
    ...BASE_INPUT,
    readUpToTurn: 3,
    crashedAt: "2026-12-21T07:59:00.000Z",
    crashExpiresAt: "2026-12-22T07:59:00.000Z",
    lastProjectId: PROJECT_ID,
    lastProjectKind: "remote_repo",
    lastProjectName: "demo",
    lastName: "worker",
    updatedAt: T0,
  });
}

describe("upsertAgentRecord skips noop writes", () => {
  it("skips writes for omitted optionals and smaller or equal readUpToTurn", () => {
    const initial = seedFullRecord();
    expect(probe.writeCount()).toBe(1);
    expect(initial.updatedAt).toBe(T0);

    expect(probe.store.upsertAgentRecord({ ...BASE_INPUT, updatedAt: "2026-12-21T08:01:00.000Z" })).toEqual(initial);
    expect(
      probe.store.upsertAgentRecord({ ...BASE_INPUT, readUpToTurn: 2, updatedAt: "2026-12-21T08:02:00.000Z" }),
    ).toEqual(initial);
    expect(
      probe.store.upsertAgentRecord({ ...BASE_INPUT, readUpToTurn: 3, updatedAt: "2026-12-21T08:03:00.000Z" }),
    ).toEqual(initial);
    expect(probe.writeCount()).toBe(1);
  });

  it("writes when identity or nullable fields change, then skips matching explicit nulls", () => {
    seedFullRecord();
    const clearedInput = {
      ...BASE_INPUT,
      terminalId: TerminalIdSchema.parse("m2:t9"),
      machineCode: MachineCodeSchema.parse("m2"),
      provider: "codex" as const,
      crashedAt: null,
      crashExpiresAt: null,
      lastProjectId: null,
      lastProjectKind: null,
      lastProjectName: null,
      lastName: null,
    };
    const t4 = "2026-12-21T08:04:00.000Z";
    const updated = probe.store.upsertAgentRecord({ ...clearedInput, updatedAt: t4 });
    expect(probe.writeCount()).toBe(2);
    expect(updated).toMatchObject({ ...clearedInput, readUpToTurn: 3, updatedAt: t4 });

    expect(probe.store.upsertAgentRecord({ ...clearedInput, updatedAt: "2026-12-21T08:05:00.000Z" })).toEqual(updated);
    expect(probe.writeCount()).toBe(2);
  });

  it("writes when only crashExpiresAt changes", () => {
    const initial = seedFullRecord();
    const t6 = "2026-12-21T08:06:00.000Z";
    const nextExpiry = "2026-12-23T07:59:00.000Z";
    const updated = probe.store.upsertAgentRecord({ ...BASE_INPUT, crashExpiresAt: nextExpiry, updatedAt: t6 });
    expect(probe.writeCount()).toBe(2);
    expect(updated).toEqual({ ...initial, crashExpiresAt: nextExpiry, updatedAt: t6 });
  });
});
