// 换 `orca` 的那段脚本真的跑在临时目录里：只把 /tmp 换成测试自己的目录，别的一字不改。
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { replaceRoleCli, roleDirFromArgv, roleDirFromProcess } from "./work-group-role-cli-device.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const DIR = "/tmp/orca-role.AbCdEf0123";
const OLD = buildThinOrcaCliScript("v1-0123456789abcdef");
const NEW = buildThinOrcaCliScript();

let root = "";
let real = "";

const client: Pick<HerdrClientPort, "execOnMachine"> = {
  execOnMachine: ({ argv }) => new Promise((done) => {
    const [bin = "", ...args] = argv.map((arg) => (arg.startsWith("/tmp/") ? join(root, arg.slice(5)) : arg));
    execFile(bin, args, (err, stdout, stderr) => {
      done(fakeHcExecResult({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 127, stdout: stdout.replaceAll(root, "/tmp"), stderr }));
    });
  }),
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "role-cli-"));
  real = join(root, "orca-role.AbCdEf0123");
  mkdirSync(real, { mode: 0o700 });
  writeFileSync(join(real, "orca"), OLD, { mode: 0o700 });
  writeFileSync(join(real, "role-settings.json"), "{}\n", { mode: 0o600 });
});

afterEach(() => {
  chmodSync(real, 0o700);
  rmSync(root, { recursive: true, force: true });
});

it("整份换掉、权限照旧，上次断在半路留下的临时文件一并清掉", async () => {
  chmodSync(join(real, "orca"), 0o750);
  writeFileSync(join(real, ".orca-next.leftover"), "half");
  utimesSync(join(real, ".orca-next.leftover"), new Date(0), new Date(0));
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("current");
  expect(readFileSync(join(real, "orca"), "utf8")).toBe(NEW);
  expect(statSync(join(real, "orca")).mode & 0o777).toBe(0o750);
  expect(readdirSync(real).sort()).toEqual(["orca", "role-settings.json"]);
});

it("已经是这一版的不再写", async () => {
  writeFileSync(join(real, "orca"), NEW);
  const before = statSync(join(real, "orca"));
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("current");
  expect(statSync(join(real, "orca"))).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
});

it("刚建的临时文件不删：可能是另一份脚本正在写的", async () => {
  writeFileSync(join(real, ".orca-next.busy"), "half");
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("current");
  expect(readdirSync(real)).toContain(".orca-next.busy");
});

it.each([["内容还是旧的", OLD], ["内容已经是新的", NEW]])("丢了执行权限的补回来：%s", async (name, text) => {
  writeFileSync(join(real, "orca"), text);
  chmodSync(join(real, "orca"), 0o644);
  expect(await replaceRoleCli(client, "m1", DIR, NEW), name).toBe("current");
  expect(statSync(join(real, "orca")).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(real, "orca"), "utf8")).toBe(NEW);
});

it("目录本身是软链接：指着的那边一个字不写", async () => {
  const elsewhere = join(root, "elsewhere");
  renameSync(real, elsewhere);
  symlinkSync(elsewhere, real);
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("not_role_dir");
  expect(readFileSync(join(elsewhere, "orca"), "utf8")).toBe(OLD);
  expect(readdirSync(elsewhere).sort()).toEqual(["orca", "role-settings.json"]);
});

it.each([["超时", { timedOut: true }], ["没有退出码", { code: null }]])("%s：两种命令都算没应答，抛给调用方以后再试", async (name, output) => {
  const mute: typeof client = { execOnMachine: () => Promise.resolve(fakeHcExecResult(output)) };
  await expect(replaceRoleCli(mute, "m1", DIR, NEW), name).rejects.toThrow("did not answer");
  await expect(roleDirFromProcess(mute, "m1", 1), name).rejects.toThrow("did not answer");
});

it("目录没了：不重新建出来", async () => {
  rmSync(real, { recursive: true });
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("missing");
  expect(existsSync(real)).toBe(false);
  mkdirSync(real);
});

it.each([
  ["不是产品写的那份 orca", () => { writeFileSync(join(real, "orca"), "#!/bin/sh\necho mine\n"); }],
  ["没有角色设置文件", () => { rmSync(join(real, "role-settings.json")); }],
  ["orca 是软链接", () => {
    writeFileSync(join(root, "elsewhere"), OLD);
    rmSync(join(real, "orca"));
    symlinkSync(join(root, "elsewhere"), join(real, "orca"));
  }],
])("%s：一个字不写", async (name, arrange) => {
  arrange();
  const before = readFileSync(join(real, "orca"), "utf8");
  expect(await replaceRoleCli(client, "m1", DIR, NEW), name).toBe("not_role_dir");
  expect(readFileSync(join(real, "orca"), "utf8")).toBe(before);
});

it("目录写不进去：说是没权限，原来那份完好", async () => {
  chmodSync(real, 0o500);
  expect(await replaceRoleCli(client, "m1", DIR, NEW)).toBe("denied");
  expect(readFileSync(join(real, "orca"), "utf8")).toBe(OLD);
});

it("名字不像角色目录的，命令都不发", async () => {
  const silent: typeof client = { execOnMachine: () => Promise.reject(new Error("must not run")) };
  const dirs = ["/srv/kit", `${DIR}/sub`, `${DIR}/../x`, "/tmp/orca-role.short", ""];
  expect(await Promise.all(dirs.map((dir) => replaceRoleCli(silent, "m1", dir, NEW)))).toEqual(dirs.map(() => "not_role_dir"));
});

it("启动参数：指着一个角色目录才算认得，指着两个的不猜", () => {
  expect(roleDirFromArgv(["agy", "--add-dir", DIR, "--settings", `${DIR}/role-settings.json`])).toBe(DIR);
  expect(roleDirFromArgv(["agy", "--add-dir", DIR, "--settings", "/tmp/orca-role.ZZZZZZZZZZ/role-settings.json"])).toBeNull();
  expect(roleDirFromArgv(["codex", `read ${DIR}/notes`])).toBeNull();
});

it("启动参数里没有的（如 codex），从进程的环境变量认出目录，别的变量一个不带出来", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('up'); setInterval(() => {}, 1000)"], {
    env: { SECRET: "do-not-leak", ORCA_TOKEN_FILE: `${DIR}/role-credential.json` }, stdio: ["ignore", "pipe", "ignore"],
  });
  const outputs: string[] = [];
  const spying: typeof client = {
    execOnMachine: async (params) => {
      const res = await client.execOnMachine(params);
      outputs.push(res.stdout.toString("utf8"));
      return res;
    },
  };
  try {
    await new Promise((up) => { child.stdout.once("data", up); });
    expect(await roleDirFromProcess(spying, "m1", child.pid ?? 0)).toBe(DIR);
    expect(outputs).toEqual([`${DIR}\n`]);
  } finally {
    child.kill();
  }
});
