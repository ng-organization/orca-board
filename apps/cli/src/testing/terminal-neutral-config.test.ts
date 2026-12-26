import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { afterEach, expect, it } from "vitest";
import { createDefaultCliDeps, resolveCliConfig, runOrcaCli } from "../index.ts";

const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";

const TERMINAL_VARIANTS = [
  { name: "HC_TERMINAL_ID", value: "t-acceptance-fake" },
  { name: "HC_TERMINAL_SOCKET", value: "/nonexistent/orca-acceptance/fake-herdr.sock" },
  { name: "HC_SCOPE", value: "fake-acceptance-scope" },
] as const;

const BLOCKED_OWNER_FILE_TEXTS = [
  "已拦截对交办人凭证文件的访问",
  "Blocked access to the owner credential file",
  "restricted_terminal_owner_file_blocked",
] as const;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

type ConfigLayout = "orca_home" | "home_config";
type LinkKind = "symlink" | "hardlink";

interface ConfigWorkspace {
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string>>;
}

async function createLinkedConfigWorkspace(layout: ConfigLayout, kind: LinkKind): Promise<ConfigWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "orca-176-cfg-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const ownerConfigDir = join(homeDir, ".config", "orca-board");
  await mkdir(ownerConfigDir, { recursive: true });
  const ownerCred = join(ownerConfigDir, "owner-credential.json");
  await writeFile(ownerCred, `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { encoding: "utf8", mode: 0o600 });
  const makeLink = kind === "symlink" ? symlink : link;
  const sessionEnv = { HOME: homeDir, HC_SESSION: "orca-acceptance-176-fake" };
  if (layout === "orca_home") {
    const orcaHome = join(root, "orca-home");
    await mkdir(join(orcaHome, "config"), { recursive: true });
    await makeLink(ownerCred, join(orcaHome, "config", "config.toml"));
    return { homeDir, env: { ...sessionEnv, ORCA_HOME: orcaHome } };
  }
  await makeLink(ownerCred, join(ownerConfigDir, "config.toml"));
  return { homeDir, env: sessionEnv };
}

function readConfigWithEnv(cws: ConfigWorkspace, extraEnv: Readonly<Record<string, string>>) {
  const options = {
    env: { ...cws.env, ...extraEnv },
    homeDir: cws.homeDir,
    realHomeDir: cws.homeDir,
  };
  return resolveCliConfig(options);
}

async function runLsWithEnv(cws: ConfigWorkspace, extraEnv: Readonly<Record<string, string>>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let backendRequests = 0;
  const exitCode = await runOrcaCli(
    ["ls"],
    createDefaultCliDeps({
      env: { ...cws.env, ORCA_LANG: "zh-CN", ...extraEnv },
      homeDir: cws.homeDir,
      writeStdout: (t) => stdout.push(t),
      writeStderr: (t) => stderr.push(t),
      fetchImpl: () => {
        backendRequests += 1;
        return Promise.reject(new Error("fake backend is not reachable"));
      },
    }),
  );
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join(""), backendRequests };
}

for (const layout of ["orca_home", "home_config"] as const) {
  for (const kind of ["symlink", "hardlink"] as const) {
    for (const variant of TERMINAL_VARIANTS) {
      it(`AC4 config.toml ${kind} to the owner credential file (${layout}) reads the same inside a terminal (${variant.name})`, async () => {
        const cws = await createLinkedConfigWorkspace(layout, kind);
        const terminalEnv = { [variant.name]: variant.value };

        const baseline = await readConfigWithEnv(cws, {});
        const inTerminal = await readConfigWithEnv(cws, terminalEnv);
        expect(inTerminal).toEqual(baseline);
        const serialized = JSON.stringify(inTerminal);
        expect(BLOCKED_OWNER_FILE_TEXTS.filter((text) => serialized.includes(text))).toEqual([]);

        const lsBaseline = await runLsWithEnv(cws, {});
        const lsInTerminal = await runLsWithEnv(cws, terminalEnv);
        expect(lsInTerminal).toEqual(lsBaseline);
        expect(BLOCKED_OWNER_FILE_TEXTS.filter((text) => lsInTerminal.stderr.includes(text))).toEqual([]);
      });
    }
  }
}

const REMOVED_MESSAGE_KEYS = [
  "cli.error.open_disallowed_in_terminal",
  "cli.error.serve_disallowed_in_terminal",
  "cli.error.service_disallowed_in_terminal",
  "cli.error.pair_disallowed_in_terminal",
  "cli.error.device_disallowed_in_terminal",
  "cli.error.tailscale_disallowed_in_terminal",
  "cli.error.run_disallowed_in_terminal",
  "cli.error.setup_disallowed_in_terminal",
  "cli.error.restricted_terminal_credential_required",
  "cli.error.restricted_terminal_owner_file_blocked",
  "cli.error.restricted_terminal_owner_format_blocked",
] as const;

it("AC6 old terminal-only messages are gone from the zh-CN and en dictionaries (11 keys)", () => {
  const zhKeys = new Set(Object.keys(zhCnMessages));
  const enKeys = new Set(Object.keys(enMessages));
  expect(REMOVED_MESSAGE_KEYS.filter((key) => zhKeys.has(key))).toEqual([]);
  expect(REMOVED_MESSAGE_KEYS.filter((key) => enKeys.has(key))).toEqual([]);
});
