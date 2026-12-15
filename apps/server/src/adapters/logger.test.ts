import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFileLogger } from "./logger.ts";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("separates operation, usage, and diagnostic logs with 0700/0600 permissions", () => {
  const logDir = join(makeTempDir("orca-log-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 4096,
    maxDiagnosticFiles: 3,
    maxOperationFileBytes: 4096,
    maxOperationFiles: 3,
    maxUsageFileBytes: 4096,
    maxUsageFiles: 3,
    ringBufferSize: 10,
    sanitizerContext: { homeDir: "/home/demo", hostName: "demo-workstation" },
  });
  logger.operation("server_started", { port: 47821 });
  logger.usage("api_calls", { total: 3 });
  logger.debug("buffered_step", { step: 1 });
  logger.info("ready");

  expect(statSync(logDir).mode & 0o777).toBe(0o700);
  expect(statSync(join(logDir, "operation.jsonl")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(logDir, "operation.jsonl"), "utf8")).toContain("server_started");
  expect(readFileSync(join(logDir, "usage.jsonl"), "utf8")).toContain("api_calls");
  const diagBefore = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(diagBefore).toContain("ready");
  expect(diagBefore).not.toContain("buffered_step");

  logger.error("something_failed", { reason: "timeout" });
  const diagAfter = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(diagAfter).toContain("buffered_step");
  expect(diagAfter).toContain("something_failed");
});

it("redacts secrets, home paths, hostnames, and strips status activity fields", () => {
  const logDir = join(makeTempDir("orca-redact-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 16384,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 16384,
    maxOperationFiles: 2,
    maxUsageFileBytes: 16384,
    maxUsageFiles: 2,
    ringBufferSize: 10,
    sanitizerContext: { homeDir: "/home/alice", hostName: "secret-workstation" },
  });
  const err = new Error(
    "Failed at file:///home/alice/repo on secret-workstation with Bearer secret_token_1234567890 and https://u:pass123@example.com/a?token=abc999",
  );
  logger.error("request_failed", {
    error: err,
    activity: "Approve Bash: rm -rf /secret",
    statusMsg: "private prompt question",
    authorization: "Bearer orca_super_secret_token_999999",
  });
  const content = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(content).not.toContain("/home/alice");
  expect(content).not.toContain("secret-workstation");
  expect(content).not.toContain("secret_token_1234567890");
  expect(content).not.toContain("pass123");
  expect(content).not.toContain("abc999");
  expect(content).not.toContain("Approve Bash");
  expect(content).not.toContain("private prompt question");
  expect(content).not.toContain("orca_super_secret_token_999999");
  expect(content).toContain("file://~/repo");
  expect(content).toContain("m1");
  expect(content).toContain("[omitted]");
});

it("redacts remote machine name/host/target, remote home paths, and herdr msg/title keys (review #5)", () => {
  const logDir = join(makeTempDir("orca-redact-remote-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 16384,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 16384,
    maxOperationFiles: 2,
    maxUsageFileBytes: 16384,
    maxUsageFiles: 2,
    ringBufferSize: 10,
    sanitizerContext: {
      homeDir: "/home/alice",
      hostName: "local-box",
      remoteMachines: [
        { machineCode: "m2", name: "remote-laptop", host: "corp-laptop.local", target: "user@corp-laptop.local" },
      ],
    },
  });

  logger.error("remote_exec_failed", {
    detail: "ssh user@corp-laptop.local on remote-laptop failed at /Users/bob/project and /home/carol/work",
    msg: "secret OSC 7501 message",
    title: "secret OSC 7501 title",
  });

  const content = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(content).not.toContain("remote-laptop");
  expect(content).not.toContain("corp-laptop.local");
  expect(content).not.toContain("/Users/bob");
  expect(content).not.toContain("/home/carol");
  expect(content).not.toContain("secret OSC 7501 message");
  expect(content).not.toContain("secret OSC 7501 title");
  expect(content).toContain("m2");
});

it("redacts 3-char remote names and host extracted from user@host target when host is empty (review2 #3)", () => {
  const logDir = join(makeTempDir("orca-redact-short-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 16384,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 16384,
    maxOperationFiles: 2,
    maxUsageFileBytes: 16384,
    maxUsageFiles: 2,
    ringBufferSize: 10,
    sanitizerContext: {
      homeDir: "/home/alice",
      hostName: "local-box",
      remoteMachines: [
        { machineCode: "m2", name: "box", host: "", target: "user@host.lan" },
      ],
    },
  });

  logger.error("remote_unreachable", {
    detail: "Error on box/t3 while dialing host.lan via user@host.lan",
  });

  const content = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(content).not.toContain("box/t3");
  expect(content).not.toContain("host.lan");
  expect(content).not.toContain("user@host.lan");
  expect(content).toContain("m2/t3");
});

it("enforces file size and file count rotation cap", () => {
  const logDir = join(makeTempDir("orca-rotate-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 200,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 4096,
    maxOperationFiles: 2,
    maxUsageFileBytes: 4096,
    maxUsageFiles: 2,
    ringBufferSize: 5,
    sanitizerContext: { homeDir: "/home/demo", hostName: "demo-host" },
  });
  for (let i = 0; i < 15; i += 1) {
    logger.info(`event_${String(i)}`, { payload: "x".repeat(60) });
  }
  expect(statSync(join(logDir, "diagnostic.jsonl")).size).toBeLessThanOrEqual(200);
  expect(statSync(join(logDir, "diagnostic.jsonl.1")).size).toBeLessThanOrEqual(200);
  expect(() => statSync(join(logDir, "diagnostic.jsonl.2"))).toThrow();
});

it("degrades silently and counts drops when disk writes fail (ENOSPC)", () => {
  const logDir = join(makeTempDir("orca-enospc-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 4096,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 4096,
    maxOperationFiles: 2,
    maxUsageFileBytes: 4096,
    maxUsageFiles: 2,
    ringBufferSize: 5,
    writeLine: () => {
      const err = new Error("no space left on device");
      Object.assign(err, { code: "ENOSPC" });
      throw err;
    },
  });
  expect(() => {
    logger.info("hello");
    logger.operation("started");
    logger.usage("count", { n: 1 });
  }).not.toThrow();
  expect(logger.getDroppedCount()).toBe(3);
});

it("redacts Tailscale MagicDNS domains in diagnostic logs", () => {
  const logDir = join(makeTempDir("orca-redact-ts-"), "logs");
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 16384,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: 16384,
    maxOperationFiles: 2,
    maxUsageFileBytes: 16384,
    maxUsageFiles: 2,
    ringBufferSize: 5,
    sanitizerContext: { homeDir: "/home/alice", hostName: "local-box" },
  });
  const tsHost = ["dev-mac", "tail-42ef", "ts", "net"].join(".");
  logger.warn("http_rejected_host", { host: `${tsHost}:8443` });

  const content = readFileSync(join(logDir, "diagnostic.jsonl"), "utf8");
  expect(content).not.toContain(tsHost);
  expect(content).not.toContain("tail-42ef");
  expect(content).toContain("<redacted-ts-domain>:8443");
});
