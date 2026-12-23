import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  AGY_CHAT_BUILTIN_COMMANDS,
  assembleAgySlashCommands,
  scrubAgyCommandText,
} from "./agy-skill-frontmatter.ts";
import {
  probeAgySlashCommands,
  REMOTE_AGY_SKILLS_PY,
  resolveWorkspaceChain,
} from "./agy-slash-commands-probe.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "./herdr-rpc-protocol.ts";
import type { HerdrClientPort, RemoteExecParams } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeRemoteHerdr(
  execOnMachine: (params: RemoteExecParams) => ReturnType<HerdrClientPort["execOnMachine"]>,
): HerdrClientPort {
  return {
    start: vi.fn(),
    listTerminals: vi.fn(),
    listMachines: vi.fn(),
    isConnected: () => true,
    close: () => Promise.resolve(),
    execOnMachine,
  };
}

function seedRemoteSkillsFixture(root: string) {
  const remoteHome = join(root, "rhome");
  const remoteRepo = join(root, "rwork", "repo");
  const remoteSubdir = join(remoteRepo, "packages", "sub");
  const regSingle = join(remoteHome, "single-skill");
  mkdirSync(join(remoteRepo, ".git"), { recursive: true });
  mkdirSync(join(remoteRepo, ".agents", "skills", "repo-skill"), { recursive: true });
  mkdirSync(remoteSubdir, { recursive: true });
  mkdirSync(join(remoteHome, ".gemini", "config"), { recursive: true });
  mkdirSync(regSingle, { recursive: true });

  writeFileSync(
    join(remoteRepo, ".agents", "skills", "repo-skill", "SKILL.md"),
    `---\nname: repo-skill\ndescription: >\n  Runs from ${remoteRepo}/scripts/build.sh\n  and ${remoteHome}/secret/notes\nargument-hint: "[target]"\naliases: [rs]\n---\n\nREMOTE_SECRET_BODY\n`,
    "utf8",
  );
  writeFileSync(
    join(regSingle, "SKILL.md"),
    "---\ndescription: Direct registered skill at /opt/internal/tool\n---\n\nDIRECT_BODY\n",
    "utf8",
  );
  writeFileSync(
    join(remoteHome, ".gemini", "config", "skills.json"),
    JSON.stringify({
      entries: [
        { path: "~/single-skill" },
        { path: "~/disabled-skill", enabled: false },
      ],
    }),
    "utf8",
  );
  return { remoteHome, remoteRepo, remoteSubdir };
}

it("scans remote machine skills via REMOTE_AGY_SKILLS_PY with precedence, block scalars, and zero path/body leaks", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-agy-remote-probe-")));
  tempDirs.push(root);
  const { remoteHome, remoteRepo, remoteSubdir } = seedRemoteSkillsFixture(root);
  const herdrClient = makeRemoteHerdr((params) => {
    expect(params.machineName).toBe("box2");
    expect(params.argv[0]).toBe("python3");
    expect(params.argv[2]).toBe(REMOTE_AGY_SKILLS_PY);
    const res = spawnSync("python3", params.argv.slice(1), {
      cwd: params.cwd ?? remoteHome,
      env: { ...process.env, HOME: remoteHome },
      timeout: params.timeoutSeconds * 1000,
    });
    return Promise.resolve(fakeHcExecResult({ stdout: res.stdout, stderr: res.stderr, code: res.status }));
  });

  const result = await probeAgySlashCommands({
    herdrClient,
    machineName: "box2",
    machineCode: "m2",
    cwd: remoteSubdir,
    timeoutSeconds: 10,
    logger: createNoopLogger(),
  });
  expect(result.ok).toBe(true);
  const commands = result.ok ? result.commands : [];

  const repoSkill = commands.find((cmd) => cmd.name === "repo-skill");
  expect(repoSkill).toMatchObject({ name: "repo-skill", argumentHint: "[target]", aliases: ["rs"], builtin: false });
  expect(repoSkill?.description).toContain("~/secret/notes");
  expect(commands.find((cmd) => cmd.name === "single-skill")).toMatchObject({ name: "single-skill", builtin: false });
  for (const builtin of AGY_CHAT_BUILTIN_COMMANDS) {
    expect(commands.some((cmd) => cmd.name === builtin.name && cmd.builtin)).toBe(true);
  }
  const serialized = JSON.stringify(commands);
  for (const forbidden of [root, remoteHome, remoteRepo, "/opt/internal/tool", "REMOTE_SECRET_BODY", "DIRECT_BODY"]) {
    expect(serialized).not.toContain(forbidden);
  }
});

it("maps remote unreachable, timeout, and malformed JSON cleanly", async () => {
  const unreachable = await probeAgySlashCommands({
    herdrClient: makeRemoteHerdr(() => Promise.reject(new HerdrRpcError(-32000, "down", { kind: "unreachable" }))),
    machineName: "box2",
    machineCode: "m2",
    cwd: "/work",
    timeoutSeconds: 5,
    logger: createNoopLogger(),
  });
  expect(unreachable).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });

  const timedOut = await probeAgySlashCommands({
    herdrClient: makeRemoteHerdr(() => Promise.resolve(fakeHcExecResult({ stdout: "", code: null, timedOut: true }))),
    machineName: "box2",
    machineCode: "m2",
    cwd: "/work",
    timeoutSeconds: 5,
    logger: createNoopLogger(),
  });
  expect(timedOut).toEqual({ ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "probe_timed_out" });

  const badJson = await probeAgySlashCommands({
    herdrClient: makeRemoteHerdr(() => Promise.resolve(fakeHcExecResult({ stdout: "not-json", code: 0 }))),
    machineName: "box2",
    machineCode: "m2",
    cwd: "/work",
    timeoutSeconds: 5,
    logger: createNoopLogger(),
  });
  expect(badJson).toEqual({ ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "unreadable_probe_output" });
});

it("scrubs paths adjacent to Chinese/full-width punctuation and +/@ segments while preserving URLs and /cmd", () => {
  const sampleUrl = ["https:", "", "example.com", "work", "proj"].join("/");
  expect(
    scrubAgyCommandText(
      `Use /grill-me or /run-checks with ~/docs/spec.md or ${sampleUrl} instead of /var/tmp/raw.txt or C:\\temp\\x`,
      ["/Users/demo"],
      "/work/proj",
    ),
  ).toBe(
    `Use /grill-me or /run-checks with ~/docs/spec.md or ${sampleUrl} instead of <path> or <path>`,
  );
  expect(
    scrubAgyCommandText(
      "读取/opt/internal/tool配置，路径：/var/tmp/build.log（/etc/nginx/nginx.conf）见「/work/proj/secret.md」与工作区（/work/proj）里的脚本",
      ["/work/rhome"],
      "/work/proj",
    ),
  ).toBe("读取<path>配置，路径：<path>（<path>）见「./secret.md」与工作区（.）里的脚本");
  expect(
    scrubAgyCommandText(
      "家目录（/work/rhome）读取/work/rhome配置及（/Users/other）与读取C:\\temp\\build.log配置，运行 /data+1/@scope/pkg~1/run.sh",
      ["/work/rhome"],
      "/work/proj",
    ),
  ).toBe("家目录（~）读取~配置及（~）与读取<path>配置，运行 <path>");
});

it("strips unquoted YAML inline comments and drops whitespace command names or aliases", () => {
  const commands = assembleAgySlashCommands({
    homeDirs: ["/Users/demo"],
    cwd: "/work/proj",
    rawSkills: [
      {
        fallbackName: "hidden-commented",
        frontmatter: "name: hidden-commented\ndisable-slash-command: true # internal helper",
      },
      {
        fallbackName: "deploy-dir",
        frontmatter: [
          "name: deploy-preview # staging",
          'description: "Run #1 deploy" # trailing note',
          "argument-hint: foo#bar # tag hint",
          'aliases: [dp, "bad alias", ok#1] # inline array comment',
        ].join("\n"),
      },
      {
        fallbackName: "list-alias-skill",
        frontmatter: [
          "name: list-alias-skill",
          "aliases: # list comment",
          "  - la # short",
          '  - "spaced alias"',
        ].join("\n"),
      },
      {
        fallbackName: "spaced fallback",
        frontmatter: 'name: "invalid spaced name"\ndescription: should drop',
      },
    ],
  });

  expect(commands.find((c) => c.name === "hidden-commented")).toBeUndefined();
  expect(commands.find((c) => c.name.includes("invalid"))).toBeUndefined();
  expect(commands.find((c) => c.name === "deploy-preview")).toEqual({
    name: "deploy-preview",
    description: "Run #1 deploy",
    argumentHint: "foo#bar",
    aliases: ["dp", "ok#1"],
    builtin: false,
  });
  expect(commands.find((c) => c.name === "list-alias-skill")?.aliases).toEqual(["la"]);
});

it("stops workspace root search at home, skips non-file SKILL.md, and ignores oversized skills.json", async () => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), "orca-agy-guard-")));
  tempDirs.push(outer);
  const home = join(outer, "userhome");
  const bogusSkillMdDir = join(home, ".agents", "skills", "dir-not-file", "SKILL.md");
  const validSkillDir = join(home, ".agents", "skills", "valid-local");
  const regDir = join(home, "from-oversized-json");
  mkdirSync(join(outer, ".git"), { recursive: true });
  mkdirSync(join(outer, ".agents", "skills", "leaked-parent"), { recursive: true });
  writeFileSync(
    join(outer, ".agents", "skills", "leaked-parent", "SKILL.md"),
    "---\nname: leaked-parent\ndescription: should not climb above home\n---\n",
    "utf8",
  );
  mkdirSync(bogusSkillMdDir, { recursive: true });
  mkdirSync(validSkillDir, { recursive: true });
  writeFileSync(join(validSkillDir, "SKILL.md"), "---\nname: valid-local\ndescription: ok\n---\n", "utf8");
  mkdirSync(regDir, { recursive: true });
  writeFileSync(join(regDir, "SKILL.md"), "---\nname: oversized-reg\ndescription: skip\n---\n", "utf8");
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  writeFileSync(
    join(home, ".gemini", "config", "skills.json"),
    JSON.stringify({ entries: [{ path: regDir }], pad: "x".repeat(1024 * 1024 + 64) }),
    "utf8",
  );

  expect(resolveWorkspaceChain(home, home)).toEqual([home]);
  const res = await probeAgySlashCommands({
    herdrClient: makeRemoteHerdr(() => Promise.reject(new Error("local should not exec"))),
    machineName: null,
    machineCode: LOCAL_MACHINE_CODE,
    cwd: home,
    homeDir: home,
    timeoutSeconds: 5,
    logger: createNoopLogger(),
  });
  expect(res.ok).toBe(true);
  const names = res.ok ? res.commands.map((c) => c.name) : [];
  expect(names).toContain("valid-local");
  expect(names).not.toContain("leaked-parent");
  expect(names).not.toContain("dir-not-file");
  expect(names).not.toContain("oversized-reg");
});
