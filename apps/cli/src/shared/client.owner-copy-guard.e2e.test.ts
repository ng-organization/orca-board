import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTRACT_VERSION } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  TEST_TOKEN,
  REFUSED_BEFORE_ACTING,
  refusalVerdict,
  requireCliGuard,
  runOrca,
  startBackend,
  withoutXdgDataDirs,
} from "./owner-copy-guard.e2e-helper.ts";
import {
  MARKER,
  OWNER_PORT,
  createGuardSandbox,
  ownerCopyPaths,
  seatbeltMark,
  seatbeltSince,
  startRecordingServer,
  type GuardSandbox,
} from "./owner-copy-sandbox.e2e-helper.ts";

const OWNER_URL = `http://127.0.0.1:${String(OWNER_PORT)}`;
const cleanups: Array<() => Promise<void>> = [];
let cliGuard: Promise<void> | undefined;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<GuardSandbox> {
  const sb = await createGuardSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

async function guardedSandbox(): Promise<GuardSandbox> {
  cliGuard ??= requireCliGuard();
  await cliGuard;
  return sandbox();
}

function isolatedEnv(sb: GuardSandbox): Record<string, string> {
  return { ...sb.env, [MARKER]: "1", ORCA_HOME: sb.iso };
}

interface Attempt {
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

const CONNECT_SOURCES: ReadonlyArray<{ readonly source: string; readonly prepare: (sb: GuardSandbox) => Promise<Attempt> }> = [
  {
    source: "--url",
    prepare: (sb) => Promise.resolve({ args: ["--url", OWNER_URL, "agents", "list"], env: { ...isolatedEnv(sb), ORCA_TOKEN: TEST_TOKEN } }),
  },
  {
    source: "ORCA_URL",
    prepare: (sb) => Promise.resolve({ args: ["agents", "list"], env: { ...isolatedEnv(sb), ORCA_URL: OWNER_URL, ORCA_TOKEN: TEST_TOKEN } }),
  },
  {
    source: "凭证文件里的 backendUrl",
    prepare: async (sb) => {
      const tokenFile = join(sb.root, "role-credential.json");
      const staged = { token: TEST_TOKEN, backendUrl: OWNER_URL, contractVersion: CONTRACT_VERSION, isWorkerRole: false };
      await writeFile(tokenFile, `${JSON.stringify(staged)}\n`, { encoding: "utf8", mode: 0o600 });
      return { args: ["agents", "list"], env: { ...isolatedEnv(sb), ORCA_TOKEN_FILE: tokenFile } };
    },
  },
  {
    source: "ORCA_PORT",
    prepare: (sb) => Promise.resolve({ args: ["agents", "list"], env: { ...isolatedEnv(sb), ORCA_PORT: String(OWNER_PORT), ORCA_TOKEN: TEST_TOKEN } }),
  },
  {
    source: "配置文件 [server] port",
    prepare: async (sb) => {
      await mkdir(join(sb.iso, "config"), { recursive: true });
      await writeFile(join(sb.iso, "config", "config.toml"), `[server]\nport = ${String(OWNER_PORT)}\n`, "utf8");
      return { args: ["agents", "list"], env: { ...isolatedEnv(sb), ORCA_TOKEN: TEST_TOKEN } };
    },
  },
];

describe("#205 1c 命令工具要连 47821：先确认守门已生效，再让它去连；发请求之前被拒", () => {
  it.each(CONNECT_SOURCES)("#205 1c 目标来自 $source", async ({ prepare }) => {
    const sb = await guardedSandbox();
    const attempt = await prepare(sb);
    const since = await seatbeltMark(sb);
    const run = await runOrca(attempt.args, attempt.env);
    expect(await refusalVerdict(sb, run, { mentionsOneOf: [String(OWNER_PORT)], fix: "port", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
  });
});

describe("#205 1d 连的端口不是 47821，但要读的配置文件或凭证在交办人那份里：读之前被拒，也没去连", () => {
  const owner = ownerCopyPaths();
  const CASES: ReadonlyArray<{ readonly name: string; readonly mentions: readonly string[]; readonly env: (sb: GuardSandbox, url: string) => Record<string, string> }> = [
    {
      name: "本套配置目录是交办人的（XDG_CONFIG_HOME 指到系统账号的 .config）",
      mentions: [owner.configFile, owner.configDir],
      env: (sb, url) => ({ ...sb.env, [MARKER]: "1", XDG_CONFIG_HOME: join(owner.home, ".config"), ORCA_URL: url, ORCA_TOKEN: TEST_TOKEN }),
    },
    {
      name: "凭证文件是交办人的 owner-credential.json（ORCA_TOKEN_FILE）",
      mentions: [owner.credentialFile],
      env: (sb, url) => ({ ...isolatedEnv(sb), ORCA_TOKEN_FILE: owner.credentialFile, ORCA_URL: url }),
    },
    {
      name: "HOME 是系统账号家目录（配置和凭证都是交办人的）",
      mentions: [owner.configFile, owner.configDir, owner.credentialFile],
      env: (sb, url) => withoutXdgDataDirs({ ...sb.env, [MARKER]: "1", HOME: owner.home, ORCA_URL: url }),
    },
  ];

  it.each(CASES)("#205 1d $name", async ({ mentions, env }) => {
    const sb = await guardedSandbox();
    const target = await startRecordingServer();
    cleanups.push(target.close);
    const since = await seatbeltMark(sb);
    const run = await runOrca(["agents", "list"], env(sb, `http://127.0.0.1:${String(target.port)}`));
    expect(await refusalVerdict(sb, run, { mentionsOneOf: mentions, fix: "path", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    expect(target.connections()).toBe(0);
  });
});

describe("#205 2 设了标记、用单独的目录和端口：命令工具照常连上后台", () => {
  it("#205 2 后台在单独的 ORCA_HOME、端口 0 上起来，命令工具读同一个 ORCA_HOME 的凭证连上它", async () => {
    const sb = await sandbox();
    const since = await seatbeltMark(sb);
    const backend = await startBackend({ ...isolatedEnv(sb), ORCA_PORT: "0", ORCA_HC_BIN: sb.fakeHc });
    cleanups.push(backend.stop);
    expect(backend.baseUrl, backend.output).not.toBeNull();
    const port = new URL(backend.baseUrl ?? "http://127.0.0.1:1").port;
    const run = await runOrca(["agents", "list"], { ...isolatedEnv(sb), ORCA_PORT: port });
    expect(run.code, run.stderr).toBe(0);
    expect((await seatbeltSince(sb, since)).violations).toEqual([]);
  });
});
