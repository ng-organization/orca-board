import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, spawn, spawnOk, workerBody } from "./work-groups-855-test-fixture.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
  await runCleanups();
});

function makeCliDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-thin-cli-"));
  dirs.push(dir);
  return dir;
}

function runScript(
  script: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : (typeof err.code === "number" ? err.code : 1);
      resolveRun({ code, stdout, stderr });
    });
  });
}

it("#855 R2 Fix 6: thin orca forwards work-group list/get/device check and slots list with bearer auth", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "spawn worker");

  const dir = makeCliDir();
  const script = join(dir, "orca");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const credFile = join(dir, "cred.json");
  writeFileSync(credFile, JSON.stringify({ token: server.ownerToken, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    ORCA_TOKEN_FILE: credFile,
    ORCA_API_URL: `${server.baseUrl}/api`,
    ORCA_WORK_GROUP_ID: groupId,
  };

  const listRes = await runScript(script, ["work-group", "list", "--json"], env);
  expect(listRes.code, listRes.stderr).toBe(0);
  expect(listRes.stdout).toContain(groupId);

  const getRes = await runScript(script, ["work-group", "get", groupId], env);
  expect(getRes.code, getRes.stderr).toBe(0);
  expect(getRes.stdout).toContain(groupId);

  const checkRes = await runScript(script, ["work-group", "device", "check", REMOTE], env);
  expect(checkRes.code, checkRes.stderr).toBe(0);
  expect(checkRes.stdout).toContain('"machine":"m2"');

  const slotsRes = await runScript(script, ["slots", "list"], env);
  expect(slotsRes.code, slotsRes.stderr).toBe(0);
  expect(slotsRes.stdout).toContain('"slots"');
});

it("#855 R2 Fix 6: thin orca passes unknown subcommands through to full orca later in PATH without self-recursion", async () => {
  const root = makeCliDir();
  const thinDir = join(root, "thin");
  const fullDir = join(root, "full");
  mkdirSync(thinDir, { recursive: true });
  mkdirSync(fullDir, { recursive: true });
  const script = join(thinDir, "orca");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  const fullOrca = join(fullDir, "orca");
  writeFileSync(fullOrca, ["#!/bin/sh", 'printf "FULL:%s\\n" "$*"', "exit 7", ""].join("\n"), { mode: 0o755 });

  const res = await runScript(script, ["status", "--short"], {
    PATH: `${thinDir}:${fullDir}:/usr/bin:/bin`,
    HOME: root,
  });
  expect(res.code).toBe(7);
  expect(res.stdout).toBe("FULL:status --short\n");
});

it("#855 R2 Fix 6: thin orca reports friendly errors on missing fallback orca and malformed credential file", async () => {
  const root = makeCliDir();
  const script = join(root, "orca");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });

  const unknown = await runScript(script, ["nonexistent-cmd"], { PATH: `${root}:/usr/bin:/bin`, HOME: root });
  expect(unknown.code).not.toBe(0);
  expect(unknown.stderr).toMatch(/no full orca binary/iu);
  expect(unknown.stderr).not.toMatch(/^\s+at /mu);

  const badCred = join(root, "bad-cred.json");
  writeFileSync(badCred, "{not-json", { mode: 0o600 });
  const failed = await runScript(script, ["slots", "list"], {
    PATH: "/usr/bin:/bin",
    HOME: root,
    ORCA_TOKEN_FILE: badCred,
  });
  expect(failed.code).not.toBe(0);
  expect(failed.stderr.length).toBeGreaterThan(0);
  expect(failed.stderr).not.toMatch(/^\s+at /mu);
});
