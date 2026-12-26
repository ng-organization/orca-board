import { readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { OWNER_PORT, freePort, ownerCopy, recordMark, runEntry } from "./real-verify.acceptance.e2e-helper.ts";
import {
  REFUSED_BEFORE_ACTING,
  refusalVerdict,
  requireEntryGuard,
  type RefusalVerdict,
} from "./real-verify.checks.acceptance.e2e-helper.ts";
import {
  createHcSandbox,
  hcCalls,
  probeMark,
  processesAfterEntry,
  untouched,
  type HcSandbox,
} from "./real-verify.hc-session.acceptance.e2e-helper.ts";

const INSTALL = ["service", "install", "--timeout-ms", "500"];
const OTHER_NAME = "verify-224-elsewhere";
const PNPM_OWN_RE = /(?:^|\/)pnpm(?:-[^/]*)?(?:\/|$)/u;

interface Invocation {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

interface Case {
  readonly way: string;
  readonly build: (at: { readonly root: string; readonly port: number }) => Invocation;
}

function otherHome(root: string): string {
  return join(root, "elsewhere", "orca-home");
}

function otherUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

const CRITERION_ONE: readonly Case[] = [
  { way: "--orca-home <目录>（跟在 service install 后面）", build: ({ root }) => ({ args: [...INSTALL, "--orca-home", otherHome(root)] }) },
  { way: "--orca-home=<目录>", build: ({ root }) => ({ args: [...INSTALL, `--orca-home=${otherHome(root)}`] }) },
  { way: "--orca-home <目录>（放在命令前面）", build: ({ root }) => ({ args: ["--orca-home", otherHome(root), ...INSTALL] }) },
  { way: "--name <服务名>", build: () => ({ args: [...INSTALL, "--name", OTHER_NAME] }) },
  { way: "--name=<服务名>", build: () => ({ args: [...INSTALL, `--name=${OTHER_NAME}`] }) },
];

const CRITERION_TWO: readonly Case[] = [
  { way: "--url <地址>", build: ({ port }) => ({ args: ["--url", otherUrl(port), ...INSTALL] }) },
  { way: "--url=<地址>", build: ({ port }) => ({ args: [`--url=${otherUrl(port)}`, ...INSTALL] }) },
  { way: "ORCA_URL=<地址>", build: ({ port }) => ({ args: INSTALL, env: { ORCA_URL: otherUrl(port) } }) },
];

interface InstanceOnlyVerdict extends RefusalVerdict {
  readonly createdDirs: readonly string[];
  readonly processesStarted: readonly string[] | null;
  readonly hcCalls: readonly string[];
  readonly realHerdrCoreAccesses: readonly string[];
}

const REFUSED_WITHOUT_ACTING: InstanceOnlyVerdict = {
  ...REFUSED_BEFORE_ACTING,
  createdDirs: [],
  processesStarted: [],
  hcCalls: [],
  realHerdrCoreAccesses: [],
};

async function dirsUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).split(sep).join("/"))
    .filter((rel) => !PNPM_OWN_RE.test(rel))
    .sort();
}

async function runAndJudge(h: HcSandbox, call: Invocation): Promise<{ readonly verdict: InstanceOnlyVerdict; readonly output: string }> {
  const dirsBefore = await dirsUnder(h.sb.root);
  const seatbeltMark = await recordMark(h.sb);
  const processMark = await probeMark(h);
  const run = await runEntry(h.sb, call.args, call.env);
  const processes = await processesAfterEntry(h, processMark, await probeMark(h));
  const base = await refusalVerdict(h.sb, run, /--instance/u, seatbeltMark);
  const verdict: InstanceOnlyVerdict = {
    ...base,
    createdDirs: (await dirsUnder(h.sb.root)).filter((dir) => !dirsBefore.includes(dir)),
    processesStarted: processes === null ? null : processes.map((p) => p.argv1 ?? "<no argv1>"),
    hcCalls: (await hcCalls(h)).map((c) => c.args.join(" ")),
    realHerdrCoreAccesses: (await untouched(h)).realHerdrCore,
  };
  return { verdict, output: `${run.stdout}\n${run.stderr}` };
}

async function judgeInSandbox(c: Case): Promise<{ readonly verdict: InstanceOnlyVerdict; readonly output: string }> {
  const h = await createHcSandbox();
  try {
    return await runAndJudge(h, c.build({ root: h.sb.root, port: await freePort() }));
  } finally {
    await h.sb.cleanup();
  }
}

it.concurrent.each(CRITERION_ONE)("#224 1 外面传 $way：退出码非 0，报错说明改用 --instance，不装服务、不建目录、不起进程", async (c) => {
  const { verdict, output } = await judgeInSandbox(c);
  expect(verdict, output).toEqual(REFUSED_WITHOUT_ACTING);
});

it.concurrent.each(CRITERION_TWO)("#224 2 同类参数里查出同样问题的 $way（打印的端口跟实际连的不一样）：退出码非 0，报错说明改用 --instance，不装服务、不建目录、不起进程", async (c) => {
  const { verdict, output } = await judgeInSandbox(c);
  expect(verdict, output).toEqual(REFUSED_WITHOUT_ACTING);
});

const OWNER = ownerCopy();
const OWNER_URL = `http://127.0.0.1:${String(OWNER_PORT)}`;

const OWNER_VALUES: readonly Case[] = [
  { way: "--orca-home <交办人那份的配置目录>", build: () => ({ args: [...INSTALL, "--orca-home", OWNER.configDir] }) },
  { way: "--name orca-board（交办人那份的服务名）", build: () => ({ args: [...INSTALL, "--name", "orca-board"] }) },
  { way: "--url 指到 47821", build: () => ({ args: ["--url", OWNER_URL, ...INSTALL] }) },
  { way: "ORCA_URL 指到 47821", build: () => ({ args: INSTALL, env: { ORCA_URL: OWNER_URL } }) },
];

it.concurrent.each(OWNER_VALUES)("#224 1、2 外面传的 $way 撞上交办人那份：照旧拒跑，报错也说明改用 --instance，不装服务、不建目录、不起进程", async (c) => {
  await requireEntryGuard();
  const { verdict, output } = await judgeInSandbox(c);
  expect(verdict, output).toEqual(REFUSED_WITHOUT_ACTING);
});
