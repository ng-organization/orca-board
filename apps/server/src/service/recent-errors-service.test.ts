import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RECENT_ERROR_ID_PATTERN,
  RECENT_ERROR_SUMMARY_MAX_LENGTH,
  RecentErrorIdSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createFileLogger } from "../adapters/logger.ts";
import { createRecentErrorsService } from "./recent-errors-service.ts";

const FAKE_TS_DOMAIN = ["node9", "tail9999", "ts", "net"].join(".");
const FAKE_BEARER = ["tok", "sample", "12345678"].join("_");
const FAKE_GH_PAT = `github_pat_${"a".repeat(24)}`;
const FAKE_OPENAI_KEY = `sk-proj-${"b".repeat(20)}`;
const FAKE_ORCA_KEY = `orca_${"c".repeat(22)}`;
const FAKE_GH_CLASSIC = `ghp_${"d".repeat(24)}`;
const ESC = String.fromCharCode(0x1b);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempLogger() {
  const dir = mkdtempSync(join(tmpdir(), "orca-recent-errors-svc-"));
  tempDirs.push(dir);
  const logDir = join(dir, "logs");
  const logger = createFileLogger({
    logDir,
    ringBufferSize: 10,
    maxDiagnosticFileBytes: 1_048_576,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 65_536,
    maxOperationFiles: 2,
    maxUsageFileBytes: 65_536,
    maxUsageFiles: 2,
    sanitizerContext: {
      homeDir: "/Users/owner-demo",
      hostName: "studio-box.local",
      extraSecrets: ["super-extra-token-987654321"],
    },
  });
  return { logger, logDir };
}

it("deduplicates by (step, summary), preserves firstSeenAt, promotes recency, and caps entries at maxEntries", () => {
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const service = createRecentErrorsService({ maxEntries: 2, now: () => new Date(nowMs) });

  const first = service.recordUnexpectedError({ step: "conversations.get", error: new Error("socket closed") });
  expect(first.errorId).toMatch(RECENT_ERROR_ID_PATTERN);
  expect(first.count).toBe(1);

  nowMs += 1_000;
  const second = service.recordUnexpectedError({ step: "agents.sendMessage", error: new Error("socket closed") });
  expect(second.errorId).not.toBe(first.errorId);

  nowMs += 1_000;
  const repeatedFirst = service.recordUnexpectedError({ step: "conversations.get", error: new Error("socket closed") });
  expect(repeatedFirst.errorId).toBe(first.errorId);
  expect(repeatedFirst.count).toBe(2);
  expect(repeatedFirst.firstSeenAt).toBe("2026-12-20T10:00:00.000Z");
  expect(repeatedFirst.lastSeenAt).toBe("2026-12-20T10:00:02.000Z");

  nowMs += 1_000;
  const third = service.recordUnexpectedError({ step: "http.api", error: new Error("different failure") });
  expect(service.listRecentErrors().items.map((item) => item.errorId)).toEqual([third.errorId, first.errorId]);
});

it("avoids active ID collisions when the generator repeats an active errorId", () => {
  const ids = [
    RecentErrorIdSchema.parse("E-AAAAAA"),
    RecentErrorIdSchema.parse("E-AAAAAA"),
    RecentErrorIdSchema.parse("E-BBBBBB"),
  ];
  let idx = 0;
  const service = createRecentErrorsService({
    generateErrorId: () => {
      const picked = ids[idx] ?? RecentErrorIdSchema.parse("E-CCCCCC");
      idx += 1;
      return picked;
    },
  });

  const a = service.recordUnexpectedError({ step: "step.a", error: new Error("cause a") });
  const b = service.recordUnexpectedError({ step: "step.b", error: new Error("cause b") });
  expect(a.errorId).toBe("E-AAAAAA");
  expect(b.errorId).toBe("E-BBBBBB");
});

it("scrubs paths, emails, hostnames, remote machines via logger.sanitizeText, Tailscale domains, secrets, and stack lines", () => {
  const { logger, logDir } = createTempLogger();
  logger.registerRemoteMachines([
    { machineCode: "m2", name: "buildbox", host: "buildbox.lan", target: "ops@buildbox.lan" },
  ]);
  const service = createRecentErrorsService({
    logger,
    sanitizerContext: {
      homeDir: "/Users/owner-demo",
      hostName: "studio-box.local",
      extraSecrets: ["super-extra-token-987654321"],
    },
  });

  const raw = [
    `failed reading C:\\Users\\carol\\secret.txt and /Users/owner-demo/repo/.env on studio-box.local (studio-box) via ${FAKE_TS_DOMAIN}`,
    `remote buildbox ops@buildbox.lan alice@example.com Bearer ${FAKE_BEARER} ${FAKE_GH_PAT} ${FAKE_OPENAI_KEY} ${FAKE_ORCA_KEY} super-extra-token-987654321`,
    "    at secretFunction (/Users/owner-demo/app/src/index.ts:42:9)",
  ].join("\n");

  const entry = service.recordUnexpectedError({ step: "conversations.get", error: new Error(raw), event: "api_unhandled_error" });
  expect(entry.summary.length).toBeLessThanOrEqual(RECENT_ERROR_SUMMARY_MAX_LENGTH);
  expect(entry.summary).not.toMatch(/[\r\n]/u);
  const forbidden = [
    "C:\\Users\\carol", "/Users/owner-demo", "studio-box.local", "studio-box",
    FAKE_TS_DOMAIN, "tail9999", "buildbox", "ops@buildbox.lan", "alice@example.com",
    FAKE_BEARER, FAKE_GH_PAT, FAKE_OPENAI_KEY, FAKE_ORCA_KEY, "super-extra-token-987654321", "secretFunction",
  ];
  expect(forbidden.filter((item) => entry.summary.includes(item))).toEqual([]);

  const diagText = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8").trim();
  const record = parseJson(
    diagText,
    z.object({
      event: z.string(),
      level: z.string(),
      fields: z.object({ errorId: z.string(), errorStep: z.string(), errorSummary: z.string(), occurrenceCount: z.number() }),
    }),
  );
  expect(record).toMatchObject({
    event: "api_unhandled_error",
    level: "error",
    fields: { errorId: entry.errorId, errorStep: "conversations.get", errorSummary: entry.summary, occurrenceCount: 1 },
  });
  expect(diagText).not.toContain("studio-box");
});

it("strips ANSI color codes and zero-width format chars before redaction in both summary and diagnostic logs", () => {
  const { logger, logDir } = createTempLogger();
  const service = createRecentErrorsService({
    logger,
    sanitizerContext: { homeDir: "/Users/owner-demo", hostName: "studio-box.local" },
  });
  const coloredToken = `${ESC}[31mghp_${ESC}[0m\u200b${"d".repeat(12)}\u200d${"d".repeat(12)}`;
  const coloredBearer = `Bearer ${ESC}[33m${FAKE_BEARER.slice(0, 6)}\u200b${FAKE_BEARER.slice(6)}${ESC}[0m`;
  const coloredHost = `${ESC}[32mstudio\u200b-box${ESC}[0m`;
  const coloredPath = `${ESC}[36m/Users/owner\u200b-demo/private/key.pem${ESC}[0m`;

  const entry = service.recordUnexpectedError({
    step: "conversations.get",
    error: new Error(`auth ${coloredBearer} ${coloredToken} on ${coloredHost} at ${coloredPath}`),
  });
  const diagText = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  const forbidden = [FAKE_GH_CLASSIC, "d".repeat(12), FAKE_BEARER, "studio-box", "/Users/owner-demo", ESC, "\u200b", "\u200d"];
  expect(forbidden.filter((item) => entry.summary.includes(item))).toEqual([]);
  expect(forbidden.filter((item) => diagText.includes(item))).toEqual([]);
});

it("handles non-Error values, empty messages, and oversized strings without leaking newlines", () => {
  const service = createRecentErrorsService();
  const fromEmpty = service.recordUnexpectedError({ step: " ", error: new Error("") });
  expect(fromEmpty.step).toBe("server.unexpected");
  expect(fromEmpty.summary).toBe("Error");

  const fromLong = service.recordUnexpectedError({ step: "agents.list", error: `${"x".repeat(260)}\nignored` });
  expect(fromLong.summary.length).toBeLessThanOrEqual(RECENT_ERROR_SUMMARY_MAX_LENGTH);
  expect(fromLong.summary).not.toMatch(/[\r\n]/u);

  const fromObject = service.recordUnexpectedError({ step: "agents.list", error: { opaque: true } });
  expect(fromObject.summary).toBe("Unexpected error");
});

it("#1648 原因码和参数原样记下、合并后还在；名字照说明一样脱敏", () => {
  const { logger } = createTempLogger();
  logger.registerRemoteMachines([
    { machineCode: "m2", name: "buildbox", host: "buildbox.lan", target: "ops@buildbox.lan" },
  ]);
  const service = createRecentErrorsService({
    logger,
    sanitizerContext: { homeDir: "/Users/owner-demo", hostName: "studio-box.local" },
  });
  const reason = {
    code: "role_cli_write_failed" as const,
    names: ["前端工人", "alice@example.com", `${FAKE_GH_CLASSIC} on studio-box.local`, "ops@buildbox.lan /Users/owner-demo/repo"],
    count: 7,
  };
  const input = { step: "workGroups.refreshRoleCli", error: "4 of 7 still have the old orca command", reason };

  service.recordUnexpectedError(input);
  service.recordUnexpectedError(input);
  const [entry, ...others] = service.listRecentErrors().items;

  expect(others).toEqual([]);
  expect(entry?.count).toBe(2);
  expect(entry?.reason).toMatchObject({ code: "role_cli_write_failed", count: 7 });
  expect(entry?.reason?.names).toHaveLength(4);
  expect(entry?.reason?.names[0]).toBe("前端工人");
  const forbidden = ["alice@example.com", FAKE_GH_CLASSIC, "studio-box", "buildbox", "/Users/owner-demo"];
  expect(forbidden.filter((item) => JSON.stringify(entry?.reason).includes(item))).toEqual([]);

  const plain = service.recordUnexpectedError({ step: "agents.list", error: "boom" });
  expect(plain.reason).toBeUndefined();
});
