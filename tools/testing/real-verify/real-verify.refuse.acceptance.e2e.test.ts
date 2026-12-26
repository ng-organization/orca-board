import { userInfo } from "node:os";
import { sep } from "node:path";
import { expect, it } from "vitest";
import {
  REFUSED_BEFORE_ACTING,
  refusalVerdict,
  requireEntryGuard,
} from "./real-verify.checks.acceptance.e2e-helper.ts";
import {
  OWNER_PORT,
  createSandbox,
  ownerCopy,
  recordMark,
  runEntry,
  type Sandbox,
} from "./real-verify.acceptance.e2e-helper.ts";

async function inSandbox(fn: (sb: Sandbox) => Promise<void>): Promise<void> {
  const sb = await createSandbox();
  try {
    await fn(sb);
  } finally {
    await sb.cleanup();
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function mentions(...needles: string[]): RegExp {
  const home = userInfo().homedir;
  const forms = needles.flatMap((n) => (n.startsWith(`${home}${sep}`) ? [n, `~${n.slice(home.length)}`] : [n]));
  return new RegExp(forms.map(escapeRegExp).join("|"), "u");
}

const OWNER = ownerCopy();
const PORT = String(OWNER_PORT);
const TIMEOUT = ["--timeout-ms", "500"];
const INSTALL = ["service", "install", ...TIMEOUT];

interface RefusalCase {
  readonly way: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly why: RegExp;
}

const REFUSALS: readonly RefusalCase[] = [
  { way: "外面传的 --orca-home 撞上交办人那份（配置目录）", args: ["service", "install", "--orca-home", OWNER.configDir, ...TIMEOUT], env: {}, why: mentions("--orca-home", OWNER.configDir) },
  { way: "外面传的 ORCA_HOME 撞上交办人那份（数据目录）", args: INSTALL, env: { ORCA_HOME: OWNER.dataDir }, why: mentions("ORCA_HOME", OWNER.dataDir) },
  { way: "外面传的 ORCA_DATA_DIR 撞上交办人那份", args: INSTALL, env: { ORCA_DATA_DIR: OWNER.dataDir }, why: mentions("ORCA_DATA_DIR", OWNER.dataDir) },
  { way: "外面传的 ORCA_STATE_DIR 撞上交办人那份", args: INSTALL, env: { ORCA_STATE_DIR: OWNER.stateDir }, why: mentions("ORCA_STATE_DIR", OWNER.stateDir) },
  { way: "外面传的 ORCA_LOG_DIR 撞上交办人那份", args: INSTALL, env: { ORCA_LOG_DIR: OWNER.logDir }, why: mentions("ORCA_LOG_DIR", OWNER.logDir) },
  { way: "--port 47821", args: ["service", "install", "--port", PORT, ...TIMEOUT], env: {}, why: mentions(PORT) },
  { way: "ORCA_PORT=47821", args: INSTALL, env: { ORCA_PORT: PORT }, why: mentions(PORT) },
  { way: "--url 指到 47821", args: ["--url", `http://127.0.0.1:${PORT}`, ...INSTALL], env: {}, why: mentions(PORT) },
  { way: "ORCA_URL 指到 47821", args: INSTALL, env: { ORCA_URL: `http://localhost:${PORT}` }, why: mentions(PORT) },
  { way: "--name orca-board", args: ["service", "install", "--name", "orca-board", ...TIMEOUT], env: {}, why: /--name|\borca-board\b(?![-/])/u },
  { way: "ORCA_HOME 设成空串", args: INSTALL, env: { ORCA_HOME: "" }, why: mentions("ORCA_HOME") },
  { way: "ORCA_HOME 设成空白", args: INSTALL, env: { ORCA_HOME: "   " }, why: mentions("ORCA_HOME") },
];

it.concurrent.each(REFUSALS)("#215 2 $way：动手前退出、说明原因，不调假 systemctl、不建目录", async ({ args, env, why }) => {
  await requireEntryGuard();
  await inSandbox(async (sb) => {
    const mark = await recordMark(sb);
    const run = await runEntry(sb, args, env);
    expect(await refusalVerdict(sb, run, why, mark), `${run.stdout}\n${run.stderr}`).toEqual(REFUSED_BEFORE_ACTING);
  });
});

const BAD_NAMES = ["UPPER", "under_score", "dot.name", "../escape", "a/b"];

it.concurrent.each(BAD_NAMES)("#215 2 名字不合规（--instance %s）：动手前退出、说明原因，不调假 systemctl、不建目录", async (name) => {
  await requireEntryGuard();
  await inSandbox(async (sb) => {
    const mark = await recordMark(sb);
    const run = await runEntry(sb, ["--instance", name, ...INSTALL]);
    expect(await refusalVerdict(sb, run, mentions("--instance", name), mark), `${run.stdout}\n${run.stderr}`).toEqual(REFUSED_BEFORE_ACTING);
  });
});
