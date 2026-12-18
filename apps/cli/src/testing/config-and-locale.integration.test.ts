import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson, sha256Hex } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_PORT, deriveIsolatedPort, resolveCliConfig, resolveCliPaths } from "../config/config.ts";
import { resolveCliCredential } from "../credentials/credentials.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const ErrSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    aiHintText: z.string(),
    detailKey: z.string().optional(),
    detail: z.string().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it("aligns default port, ORCA_HOME port formula, TOML config with line numbers, owner-credential.json, and removes --host", async () => {
  expect(DEFAULT_PORT).toBe(47821);
  const isolatedRoot = "/tmp/orca-align-check";
  const expectedPort =
    15000 +
    (Number.parseInt(
      sha256Hex(`orca-home-port:${resolve(isolatedRoot)}`).slice(0, 8),
      16,
    ) %
      15000);
  expect(deriveIsolatedPort(isolatedRoot)).toBe(expectedPort);

  const dir = await makeTempDir("orca-rev-cfg-");
  const paths = resolveCliPaths({ ORCA_HOME: dir }, dir);
  expect(paths.configFilePath).toBe(join(dir, "config", "config.toml"));
  expect(paths.ownerTokenPath).toBe(join(dir, "config", "owner-credential.json"));

  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(
    join(dir, "config", "config.toml"),
    '[server]\nhost = "0.0.0.0"\nport = 47821\n',
    "utf8",
  );
  const badCfg = await resolveCliConfig({
    env: { ORCA_HOME: dir },
    homeDir: dir,
  });
  expect(badCfg.ok).toBe(false);
  expect(!badCfg.ok ? badCfg.failure.envelope.error.params["line"] : -1).toBe(2);

  const hostFlagStderr: string[] = [];
  const hostCode = await runOrcaCli(
    ["serve", "--host", "0.0.0.0"],
    createDefaultCliDeps({
      env: { ORCA_HOME: dir },
      homeDir: dir,
      writeStdout: () => undefined,
      writeStderr: (t) => { hostFlagStderr.push(t); },
    }),
  );
  expect(hostCode).toBe(CLI_EXIT_CODES.USAGE);
});

it("renders real localized bilingual help/errors from @orca-board/i18n and handles FS errors cleanly", async () => {
  const dir = await makeTempDir("orca-rev-fs-");
  const loopA = join(dir, "loop-a");
  const loopB = join(dir, "loop-b");
  await symlink(loopB, loopA);
  await symlink(loopA, loopB);
  const subDir = join(dir, "a-dir");
  await mkdir(subDir, { recursive: true });
  const unreadable = join(dir, "no-read.json");
  await writeFile(unreadable, "{}\n", "utf8");
  await chmod(unreadable, 0o000);
  cleanups.push(() => chmod(unreadable, 0o600));

  for (const badPath of [loopA, subDir, unreadable]) {
    const res = await resolveCliCredential({
      env: { HC_TERMINAL_ID: "t1", ORCA_TOKEN_FILE: badPath },
      ownerTokenPath: join(dir, "config", "owner-credential.json"),
    });
    expect(res.ok).toBe(false);
    expect(!res.ok ? res.failure.exitCode : -1).toBe(CLI_EXIT_CODES.AUTH);
  }

  const zhOut: string[] = [];
  await runOrcaCli(
    ["--help"],
    createDefaultCliDeps({
      env: { ORCA_HOME: dir, ORCA_LANG: "zh-CN" },
      homeDir: dir,
      writeStdout: (t) => { zhOut.push(t); },
      writeStderr: () => undefined,
    }),
  );
  expect(zhOut.join("")).not.toContain("cli.help.usage_header");
  expect(zhOut.join("")).toContain("用法");

  const enErr: string[] = [];
  await runOrcaCli(
    ["ls"],
    createDefaultCliDeps({
      env: { ORCA_HOME: dir, ORCA_LANG: "en" },
      homeDir: dir,
      writeStdout: () => undefined,
      writeStderr: (t) => { enErr.push(t); },
    }),
  );
  const parsedErr = parseJson(enErr.join(""), ErrSchema);
  expect(parsedErr.error.message).not.toBe("errors.message.unauthorized");
  expect(parsedErr.error.detail).not.toBe("cli.error.credential_missing");
});
