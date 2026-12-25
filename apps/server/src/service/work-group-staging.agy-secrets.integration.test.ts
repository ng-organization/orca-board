// 验收打回的测试（#1458）：agy 角色的密钥禁止项要按角色实际所在的那台电脑算；不知道工作目录时不放开写。
// 「别的电脑」= 角色目录沙盒：它的主目录和仓库只在远端命令执行的那一瞬间存在，服务器进程自己读不到。只用假密钥。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, RemoteExecParams } from "../adapters/herdr-types.ts";
import { RoleDirSandbox, resetSandboxes } from "../testing/work-group-role-dir-sandbox-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { ROLES, makeDeps } from "./work-group-side-test-fixture.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { stageWorkGroupRoleAssets } from "./work-group-staging.ts";

const REMOTE = "box2";
const BOX2: HerdrMachineView = { name: REMOTE, target: "ssh://box2", id: "box2-id", host: REMOTE, version: "1", state: "connected" };
const REMOTE_SECRETS = [".ssh/id_ed25519", ".aws/credentials", ".npmrc", "repo/.env", "repo/apps/web/.envrc"] as const;
const HUB_ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CLAUDE_CONFIG_DIR", "ORCA_HOME"] as const;
const SettingsSchema = z.looseObject({ permissions: z.object({ allow: z.array(z.string()), deny: z.array(z.string()) }) });

let hubRoot = "";
let savedEnv: ReadonlyMap<string, string | undefined> = new Map();

beforeEach(() => {
  hubRoot = realpathSync(mkdtempSync(join(tmpdir(), "orca-1458-hub-")));
  savedEnv = new Map(HUB_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of HUB_ENV_KEYS) Reflect.deleteProperty(process.env, key);
  process.env["HOME"] = hubRoot;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(hubRoot, { recursive: true, force: true });
  resetSandboxes();
});

/** 远端文件平时收在别处，只在发给远端的命令跑着的时候摆回它的主目录。 */
class RemoteBox extends RoleDirSandbox {
  private readonly stash = join(hubRoot, "remote-stash");
  private readonly entries = [".ssh", ".aws", ".npmrc", "repo"];

  constructor() {
    super({ os: "Linux" });
    symlinkSync(process.execPath, join(this.root, "bin/node"));
    for (const rel of REMOTE_SECRETS) {
      const path = join(this.stash, rel);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, "fake-secret-for-1458-only\n", { mode: 0o600 });
    }
  }

  override async exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    this.move(this.stash, this.root);
    try {
      return await super.exec(params);
    } finally {
      this.move(this.root, this.stash);
    }
  }

  private move(from: string, to: string): void {
    for (const name of this.entries) {
      try {
        renameSync(join(from, name), join(to, name));
      } catch (err: unknown) {
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      }
    }
  }

  uncovered(settingsJson: string): readonly string[] {
    const { deny } = parseJson(settingsJson, SettingsSchema).permissions;
    const targets = deny.flatMap((rule) => /^read_file\((?<target>.+)\)$/u.exec(rule)?.groups?.["target"] ?? []);
    const homes = [this.root, realpathSync(this.root)];
    const covered = (path: string): boolean => targets.some((target) => path === target || path.startsWith(`${target}/`));
    return REMOTE_SECRETS.filter((rel) => !homes.some((home) => covered(join(home, rel))));
  }
}

function agyProgram() {
  const program = makeDeps().deps.aiPrograms.find(({ id }) => id === "agy");
  if (program === undefined) throw new Error("fixture has no agy program");
  return program;
}

function agyRole(id: "worker" | "verifier") {
  const role = ROLES.find((item) => item.id === id);
  if (role === undefined) throw new Error(`fixture has no ${id} role`);
  return role;
}

async function stage(box: RoleDirSandbox, role: "worker" | "verifier", machine: "m1" | typeof REMOTE, cwd?: string) {
  const core = new FakeWorkGroupCore(box.root);
  await stageWorkGroupRoleAssets({
    herdrClient: { ...core.client, execOnMachine: (params) => box.exec(params) },
    herdrDispatch: { ...core.dispatch, writeFile: (params) => box.writeFile(params) },
    hcMachineName: machine, isLocal: machine === "m1", role: agyRole(role), program: agyProgram(),
    token: "fake-token", backendUrl: "https://hub.example.com/api", prompt: "Do the task.",
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return readFileSync(join(box.roleDir, "role-settings.json"), "utf8");
}

it("起在别的电脑上的工人：对面主目录和仓库里的密钥都在禁止项里", async () => {
  const box = new RemoteBox();
  const settings = await stage(box, "worker", REMOTE, join(box.root, "repo"));
  expect(box.uncovered(settings)).toEqual([]);
});

it("起在别的电脑上的旁活：同样按对面那台算", async () => {
  const box = new RemoteBox();
  const written = new Map<string, string>();
  const { deps } = makeDeps({ machines: [BOX2] });
  const res = await startSideTaskOp({
    ...deps,
    herdrClient: {
      ...deps.herdrClient,
      execOnMachine: (params) => {
        const [bin] = params.argv;
        if (bin === "agy") return Promise.resolve(fakeHcExecResult({ stdout: "gemini-4-neon-high\n" }));
        // 旁活的角色目录固定在 /tmp 下，沙盒不让碰：建目录这几步只回成功。
        if (params.argv.some((arg) => arg.startsWith("/tmp/orca-side-"))) {
          const made = bin === "mktemp" ? `${(params.argv.at(-1) ?? "").replace(/X+$/u, "AbCdEf0123")}\n` : "";
          return Promise.resolve(fakeHcExecResult({ stdout: made }));
        }
        return box.exec(params);
      },
    },
    herdrDispatch: {
      ...deps.herdrDispatch,
      writeFile: (params) => {
        written.set(params.path.split("/").at(-1) ?? "", Buffer.from(params.dataBase64, "base64").toString("utf8"));
        return Promise.resolve({ path: params.path, bytes: 0 });
      },
    },
  }, { role: "side_reviewer", purpose: "p", prompt: "x", machine: REMOTE, cwd: join(box.root, "repo"), outputFile: "/o/report.md" });
  expect(res).toMatchObject({ ok: true });
  expect(box.uncovered(written.get("role-settings.json") ?? "{}")).toEqual([]);
});

it("没带工作目录的验收角色：不许拿 /tmp 顶上、放开整个 /tmp 的写", async () => {
  const box = new RoleDirSandbox({ os: "Linux" });
  const { permissions } = parseJson(await stage(box, "verifier", "m1"), SettingsSchema);
  const wide = ["write_file(*)", "write_file(/)", "write_file(/tmp)", "write_file(/private/tmp)"];
  expect(permissions.allow.filter((rule) => wide.includes(rule))).toEqual([]);
});
