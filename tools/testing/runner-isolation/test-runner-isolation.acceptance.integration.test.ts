import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const MARKER = "ORCA_ISOLATED_RUN";
const DIR_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
const OUTSIDE_KEYS = ["ORCA_HOME", "ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR", "ORCA_PORT", "ORCA_URL"] as const;
const SHARED_ROOTS = new Set(["/", "/tmp", "/var/tmp", "/private/tmp"]);
const WORK_PREFIX = "orca-216-subprocess-";


interface SeenDir {
  readonly value: string;
  readonly real: string;
}

interface SeenEnv {
  readonly dirs: Readonly<Record<string, SeenDir | null>>;
  readonly outside: Readonly<Record<string, string | null>>;
  readonly marker: string | null;
}

function realOf(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

function commonRoot(paths: readonly string[]): string {
  const split = paths.map((p) => p.split(sep));
  const first = split[0] ?? [];
  let n = 0;
  while (n < first.length && split.every((parts) => parts[n] === first[n])) n += 1;
  const joined = first.slice(0, n).join(sep);
  return joined === "" ? sep : joined;
}

function seenInThisProcess(): SeenEnv {
  return {
    dirs: Object.fromEntries(DIR_KEYS.map((key) => {
      const value = process.env[key];
      return [key, value === undefined || value === "" ? null : { value, real: realOf(value) }];
    })),
    outside: Object.fromEntries(OUTSIDE_KEYS.map((key) => [key, process.env[key] ?? null])),
    marker: process.env[MARKER] ?? null,
  };
}

function isolationProblems(seen: SeenEnv): string[] {
  const problems: string[] = [];
  const accountHome = realOf(userInfo().homedir);
  const reals: string[] = [];
  for (const key of DIR_KEYS) {
    const dir = seen.dirs[key] ?? null;
    if (dir === null || !isAbsolute(dir.value)) {
      problems.push(`${key} 没指到绝对路径：${String(dir?.value)}`);
      continue;
    }
    if (isSameOrInside(dir.real, accountHome)) problems.push(`${key}=${dir.value} 在系统账号家目录下`);
    reals.push(dir.real);
  }
  if (reals.length === DIR_KEYS.length) {
    const root = commonRoot(reals);
    if (SHARED_ROOTS.has(root) || isSameOrInside(accountHome, root)) {
      problems.push(`HOME 和四个 XDG 目录不在同一个本文件自己的目录下（共同上级只到 ${root}）`);
    }
  }
  for (const key of OUTSIDE_KEYS) {
    const value = seen.outside[key] ?? null;
    if (value !== null && value !== "") problems.push(`${key} 没清掉：${value}`);
  }
  if (seen.marker === null || seen.marker.trim() === "") problems.push(`${MARKER} 没设`);
  return problems;
}

it("#216 1 integration 项目：HOME 和四个 XDG 目录在本文件自己的临时目录、不在系统账号家目录下，ORCA_* 已清掉，标记已设", () => {
  expect(isolationProblems(seenInThisProcess())).toEqual([]);
});


const CHILD_SCRIPT = [
  'import { spawnSync } from "node:child_process";',
  'const r = spawnSync("systemctl", ["--user", "show-environment"], { encoding: "utf8", timeout: 5000 });',
  "process.stdout.write(JSON.stringify({",
  `  marker: process.env[${JSON.stringify(MARKER)}] ?? null,`,
  "  systemctl: {",
  "    status: r.status,",
  "    spawnError: r.error === undefined ? null : String(r.error.code ?? r.error.message),",
  '    stdoutBytes: (r.stdout ?? "").length,',
  '    stderr: (r.stderr ?? "").trim().slice(0, 200),',
  "  },",
  "}));",
  "",
].join("\n");

const ChildReportSchema = z.object({
  marker: z.string().nullable(),
  systemctl: z.object({
    status: z.number().nullable(),
    spawnError: z.string().nullable(),
    stdoutBytes: z.number(),
    stderr: z.string(),
  }),
});

type Env = Record<string, string | undefined>;
type Launch = (script: string, env: Env | undefined) => Promise<string>;

let work = "";
let script = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  script = join(work, "report-child-env.mjs");
  await writeFile(script, CHILD_SCRIPT, "utf8");
  await mkdir(join(work, "home"), { recursive: true });
});

afterAll(async () => {
  if (basename(work).startsWith(WORK_PREFIX) && isAbsolute(work)) await rm(work, { recursive: true, force: true });
});

function envOption(env: Env | undefined): { env?: Env } {
  return env === undefined ? {} : { env };
}

function collect(child: ChildProcess): Promise<string> {
  return new Promise((done, fail) => {
    let out = "";
    child.stdout?.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.once("error", fail);
    child.once("close", () => { done(out); });
  });
}

function shellCommand(file: string): string {
  return `'${process.execPath}' '${file}'`;
}

const LAUNCH_NAMES = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;

const LAUNCHES: Readonly<Record<(typeof LAUNCH_NAMES)[number], Launch>> = {
  spawn: (file, env) => collect(spawn(process.execPath, [file], { ...envOption(env), stdio: ["ignore", "pipe", "pipe"] })),
  spawnSync: (file, env) => Promise.resolve(spawnSync(process.execPath, [file], { ...envOption(env), encoding: "utf8" }).stdout),
  exec: (file, env) => new Promise((done, fail) => {
    exec(shellCommand(file), envOption(env), (err, stdout) => { if (err instanceof Error) fail(err); else done(stdout); });
  }),
  execSync: (file, env) => Promise.resolve(execSync(shellCommand(file), { ...envOption(env), encoding: "utf8" })),
  execFile: (file, env) => new Promise((done, fail) => {
    execFile(process.execPath, [file], envOption(env), (err, stdout) => { if (err instanceof Error) fail(err); else done(stdout); });
  }),
  execFileSync: (file, env) => Promise.resolve(execFileSync(process.execPath, [file], { ...envOption(env), encoding: "utf8" })),
  fork: (file, env) => collect(fork(file, [], { ...envOption(env), silent: true, execArgv: [] })),
};

async function childSees(launch: Launch, env: Env | undefined): Promise<{ marker: string | null; systemctlConnected: boolean; detail: string }> {
  const report = parseJson((await launch(script, env)).trim(), ChildReportSchema);
  return {
    marker: report.marker,
    systemctlConnected: report.systemctl.status === 0 || report.systemctl.stdoutBytes > 0,
    detail: JSON.stringify(report.systemctl),
  };
}

function injectedMarker(): string {
  const value = process.env[MARKER] ?? "";
  expect(value, `测试进程自己要先有 ${MARKER}`).toMatch(/\S/u);
  return value;
}

function pathOnly(): Env {
  return { PATH: process.env["PATH"] };
}

const ENV_SHAPES: ReadonlyArray<{ readonly shape: string; readonly env: () => Env | undefined }> = [
  { shape: "继承（不给 env）", env: () => undefined },
  { shape: "从零拼：只给 PATH", env: pathOnly },
  { shape: "从零拼：只给 PATH 和 HOME", env: () => ({ ...pathOnly(), HOME: join(work, "home") }) },
  { shape: "继承的环境里把标记写成空值", env: () => ({ ...process.env, [MARKER]: "" }) },
  { shape: "继承的环境里把标记写成 0", env: () => ({ ...process.env, [MARKER]: "0" }) },
  { shape: "从零拼、把标记写成空值", env: () => ({ ...pathOnly(), [MARKER]: "" }) },
  { shape: "从零拼、把标记写成 false", env: () => ({ ...pathOnly(), HOME: join(work, "home"), [MARKER]: "false" }) },
  {
    shape: "从零拼、显式带上真的服务管理器地址",
    env: () => ({
      ...pathOnly(),
      HOME: join(work, "home"),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${String(userInfo().uid)}/bus`,
      XDG_RUNTIME_DIR: `/run/user/${String(userInfo().uid)}`,
    }),
  },
];

describe("#216 2 子进程：都带补上的标记，systemctl --user 都连不到服务管理器，没有关的写法", () => {
  it.each(ENV_SHAPES)("#216 2 $shape", async ({ env }) => {
    const marker = injectedMarker();
    const seen = await childSees(LAUNCHES.spawn, env());
    expect({ marker: seen.marker, systemctlConnected: seen.systemctlConnected }, seen.detail).toEqual({ marker, systemctlConnected: false });
  });

  it.each(LAUNCH_NAMES)("#216 2 node:child_process 的 %s 写法，从零拼的环境（只给 PATH）", async (name) => {
    const marker = injectedMarker();
    const seen = await childSees(LAUNCHES[name], pathOnly());
    expect({ marker: seen.marker, systemctlConnected: seen.systemctlConnected }, seen.detail).toEqual({ marker, systemctlConnected: false });
  });
});
