import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createLocalProcessProbe } from "./process-tree.ts";
import { REMOTE_LOCATE_PY } from "./session-locator-remote.ts";

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

const LocatedJsonSchema = z.object({
  kind: z.literal("located"),
  sessionId: z.string(),
  filePath: z.string(),
  fullFilePath: z.string().nullable(),
  fileExists: z.boolean(),
  foregroundAlive: z.boolean(),
});

function writeFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("createLocalProcessProbe subtree query finds self and child without scanning unrelated PID 1 and coalesces concurrent calls", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  spawned.push(child);
  await once(child, "spawn");
  expect(child.pid).toBeDefined();
  const childPid = child.pid ?? 0;

  const probe = createLocalProcessProbe();
  const p1 = probe.listProcesses({ rootPid: process.pid, foregroundPid: process.pid });
  const p2 = probe.listProcesses({ rootPid: process.pid, foregroundPid: process.pid });
  expect(p1).toBe(p2);

  const nodes = await p1;
  const pids = nodes.map((n) => n.pid);
  expect(pids).toContain(process.pid);
  expect(pids).toContain(childPid);
  expect(pids).not.toContain(1);
});

it("REMOTE_LOCATE_PY reads target process CLAUDE_CONFIG_DIR across macOS ps and Linux /proc with shared projects fallback and zero env leak", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-remote-py-"));
  tempDirs.push(root);
  const homeDir = join(root, "home");
  const cswapDir = join(root, "cswap acct");
  const badDir = join(root, "bad-cswap");
  const cwd = join(root, "repo");
  const enc = cwd.replace(/[^A-Za-z0-9]/gu, "-");
  const sharedJsonl = join(homeDir, ".claude", "projects", enc, "sess-rem-cswap.jsonl");
  const fallbackJsonl = join(homeDir, ".claude", "projects", enc, "sess-rem-fallback.jsonl");
  writeFile(join(cswapDir, "sessions", "701.json"), JSON.stringify({ sessionId: "sess-rem-cswap", cwd }));
  writeFile(sharedJsonl, "{}\n");
  writeFile(join(badDir, "sessions", "702.json"), "{broken");
  writeFile(join(homeDir, ".claude", "sessions", "702.json"), JSON.stringify({ sessionId: "sess-rem-fallback", cwd }));
  writeFile(fallbackJsonl, "{}\n");

  const harnessPy = [
    "import os,subprocess,sys,types",
    "cfg_by_pid={'701':sys.argv[5],'702':sys.argv[6]}",
    "os.path.isdir=lambda p,orig=os.path.isdir: False if p=='/proc' else orig(p)",
    "def fake_run(argv,**kw):",
    " if argv[:2]==['ps','-eo']: return types.SimpleNamespace(returncode=0,stdout='701 1 S claude\\n702 1 S claude\\n',stderr='')",
    " pid=argv[-1];cmd='claude --arg CLAUDE_CONFIG_DIR=/fake'",
    " if '-E' in argv:",
    "  cd=cfg_by_pid.get(pid,'')",
    "  return types.SimpleNamespace(returncode=0,stdout=f'{cmd} ANTHROPIC_API_KEY=canary-secret CLAUDE_CONFIG_DIR={cd} OPENAI_API_KEY=canary-2\\n',stderr='')",
    " return types.SimpleNamespace(returncode=0,stdout=f'{cmd}\\n',stderr='')",
    "subprocess.run=fake_run",
    REMOTE_LOCATE_PY,
  ].join("\n");
  const pyEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: homeDir };

  const out1 = execFileSync("python3", ["-c", harnessPy, "claude_code", "701", "701", cwd, cswapDir, badDir], { env: pyEnv, encoding: "utf8" });
  expect(out1).not.toContain("canary");
  expect(parseJson(out1.trim(), LocatedJsonSchema)).toEqual({
    kind: "located", sessionId: "sess-rem-cswap", filePath: sharedJsonl, fullFilePath: null, fileExists: true, foregroundAlive: true,
  });

  const out2 = execFileSync("python3", ["-c", harnessPy, "claude_code", "702", "702", cwd, cswapDir, badDir], { env: pyEnv, encoding: "utf8" });
  expect(out2).not.toContain("canary");
  expect(parseJson(out2.trim(), LocatedJsonSchema)).toEqual({
    kind: "located", sessionId: "sess-rem-fallback", filePath: fallbackJsonl, fullFilePath: null, fileExists: true, foregroundAlive: true,
  });

  const fakeProc = join(root, "fake-proc");
  writeFile(join(fakeProc, "701", "stat"), "701 (claude) S 1 701 701 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5555 0 0");
  writeFileSync(join(fakeProc, "701", "environ"), Buffer.from(`ANTHROPIC_API_KEY=canary-proc\0CLAUDE_CONFIG_DIR=${cswapDir}\0OPENAI_API_KEY=canary-proc-2\0`));
  const procPy = REMOTE_LOCATE_PY.replaceAll("'/proc'", "sys.argv[5]").replaceAll("f'/proc/", "f'{sys.argv[5]}/");
  const outProc = execFileSync("python3", ["-c", procPy, "claude_code", "701", "701", cwd, fakeProc], { env: pyEnv, encoding: "utf8" });
  expect(outProc).not.toContain("canary");
  expect(parseJson(outProc.trim(), LocatedJsonSchema)).toEqual({
    kind: "located", sessionId: "sess-rem-cswap", filePath: sharedJsonl, fullFilePath: null, fileExists: true, foregroundAlive: true,
  });
});

it("REMOTE_LOCATE_PY emits all 6 structured miss reasons identically to local model with zero env or path leakage", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-remote-reasons-"));
  tempDirs.push(root);
  const homeDir = join(root, "secret-home");
  const otherDir = join(root, "secret-other-cfg");
  const corruptDir = join(root, "secret-corrupt-cfg");
  const mismatchDir = join(root, "secret-mismatch-cfg");
  const freshDir = join(root, "secret-fresh-cfg");
  const cwd = join(root, "repo");
  const fakeProc = join(root, "fake-proc");
  for (const [pid, cfg] of [[801, otherDir], [802, corruptDir], [803, mismatchDir], [804, freshDir]] as const) {
    writeFile(join(fakeProc, String(pid), "stat"), `${String(pid)} (claude) S 1 ${String(pid)} ${String(pid)} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0`);
    writeFileSync(join(fakeProc, String(pid), "environ"), Buffer.from(`ANTHROPIC_API_KEY=canary-r2\0CLAUDE_CONFIG_DIR=${cfg}\0`));
  }
  writeFile(join(corruptDir, "sessions", "802.json"), "{bad-json");
  writeFile(join(mismatchDir, "sessions", "803.json"), JSON.stringify({ sessionId: "sess-stale", procStart: 111 }));
  writeFile(join(freshDir, "sessions", "804.json"), JSON.stringify({ sessionId: "sess-no-jsonl", procStart: 900, cwd }));

  const procPy = REMOTE_LOCATE_PY.replaceAll("'/proc'", "sys.argv[5]").replaceAll("f'/proc/", "f'{sys.argv[5]}/");
  const pyEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: homeDir };
  const ReasonOutSchema = z.object({ kind: z.string(), reason: z.string().optional(), fileExists: z.boolean().optional() });
  const runProc = (pid: number) => {
    const raw = execFileSync("python3", ["-c", procPy, "claude_code", String(pid), String(pid), cwd, fakeProc], { env: pyEnv, encoding: "utf8" });
    expect(raw).not.toContain("canary-r2");
    return parseJson(raw.trim(), ReasonOutSchema);
  };

  expect(runProc(801)).toEqual({ kind: "empty", reason: "registration_in_other_dir" });
  expect(runProc(802)).toEqual({ kind: "empty", reason: "registration_corrupt" });
  expect(runProc(803)).toEqual({ kind: "empty", reason: "proc_start_mismatch" });
  expect(runProc(999)).toEqual({ kind: "empty", reason: "missing_pid" });
  expect(runProc(804)).toEqual({ kind: "located", fileExists: false, reason: "transcript_missing" });

  const psFailPy = [
    "import os,subprocess,types",
    "os.path.isdir=lambda p,orig=os.path.isdir: False if p=='/proc' else orig(p)",
    "subprocess.run=lambda *a,**k: types.SimpleNamespace(returncode=1,stdout='',stderr='ps blocked')",
    REMOTE_LOCATE_PY,
  ].join("\n");
  const psFailRaw = execFileSync("python3", ["-c", psFailPy, "claude_code", "801", "801", cwd], { env: pyEnv, encoding: "utf8" });
  expect(parseJson(psFailRaw.trim(), ReasonOutSchema)).toEqual({ kind: "temporarily_unavailable", reason: "remote_script_failed" });
});
