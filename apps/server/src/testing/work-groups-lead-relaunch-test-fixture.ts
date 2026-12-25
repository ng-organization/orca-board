// 验收夹具：负责人额度用完、后台换号重起。真后台（startServer）+ 假 herdr-core，只经 HTTP 与投放给终端的轻量 orca 调用。
//
// 在 #855 的假核心（terminal.run / file.write / machine.exec 都有应答）外面再包一层，只补换号重起要碰的几样：
// - `exhaust(id)`：这个终端停在额度提示框（状态 blocked，屏幕尾部是额度提示）；
// - 终端被 kill / rm 时推 finished / removed 事件，跟真的 herdr-core 一样，后台靠它收回旧凭证；
// - `failSendsToNew`：给重起出来的终端发消息一律失败，用来造「起来以后才失败」。
// 新负责人能不能用 orca，看 `runAsLead`：拿那次 terminal.run 给的环境，跑它在 PATH 第一段里能找到的 orca。
// 变量名与目录规矩（ORCA_TOKEN_FILE、PATH 第一段是投放目录）跟第一次起负责人时一样。凭证都是后台现发的假值，不进报错。
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { RestrictedCredentialFileSchema, deriveLocalProjectId, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { MERGE_REMOTE } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer, StartServerOptions } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, SETTLE, boot } from "./work-groups-805-test-fixture.ts";
import type { RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { createSpawnHarness, startedRun, tokenStatus, type SpawnHarness } from "./work-groups-855-test-fixture.ts";
import { adapterFor, createFakeGithub, PR, type FakeGithub } from "./work-groups-merge-1056-test-fixture.ts";
import { directOk, startDirect } from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { LEAD_ACCOUNT, QUOTA_PROMPT, noticesOf, supervisorToml, waitAll, type Notice } from "./work-groups-supervisor-test-fixture.ts";

const LEAD_NAME = "lead-relaunch";
const MAX_WAIT_ROUNDS = 6;
export type LeadRun = RunRecord & { readonly address: string };

class RelaunchCore {
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  failSendsToNew = false;
  /** kill / rm 推出去的事件：跟真的一样不等后台处理完就返回，由测试在重起之后统一等。 */
  private readonly pushed: Promise<void>[] = [];
  private readonly h: SpawnHarness;
  private readonly exhausted = new Set<string>();

  constructor(h: SpawnHarness) {
    this.h = h;
    const { client, dispatch } = h.spawn;
    this.client = {
      ...client,
      listTerminals: async (all) => {
        const listed = await client.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => this.patch(t)) };
      },
      readTerminalScreen: (params) => Promise.resolve({
        text: this.exhausted.has(toAddress(params.terminal)) ? QUOTA_PROMPT : "", complete: true, how: "fake-tail", why: null,
      }),
    };
    this.dispatch = {
      ...dispatch,
      sendToTerminal: (params) => (this.failSendsToNew && !this.exhausted.has(toAddress(params.terminal))
        ? Promise.reject(new Error("fake core refused terminal.send"))
        : dispatch.sendToTerminal(params)),
      killTerminal: async (params) => {
        const killed = await h.core.dispatch.killTerminal?.(params);
        if (killed === undefined) throw new Error("fake core has no terminal.kill");
        this.pushed.push(h.core.finish(params.terminal));
        return killed;
      },
      removeTerminal: (params) => {
        h.core.removes.push(toAddress(params.terminal));
        this.pushed.push(h.core.remove(params.terminal));
        return Promise.resolve({ removed: toAddress(params.terminal) });
      },
    };
  }

  async settleEvents(): Promise<void> {
    await Promise.all(this.pushed);
  }

  exhaust(id: string): void {
    this.exhausted.add(toAddress(id));
  }

  /** 从现在起投放到主控机的凭证文件（按写入先后）；调用返回的函数取。 */
  watchCredentials(): () => readonly { readonly dir: string; readonly token: string }[] {
    const from = this.h.spawn.writes.length;
    return () => this.h.spawn.writes.slice(from).flatMap((write) => {
      if (!write.path.endsWith(".json")) return [];
      const parsed = RestrictedCredentialFileSchema.safeParse(parseJson(write.data.toString("utf8"), z.unknown()));
      return parsed.success ? [{ dir: posix.dirname(write.path), token: parsed.data.token }] : [];
    });
  }

  private patch(terminal: HerdrTerminal): HerdrTerminal {
    if (!this.exhausted.has(terminal.address) || terminal.state !== "live") return terminal;
    return { ...terminal, status: { state: "blocked", app: "agy" }, status_ms: terminal.created_ms };
  }
}

export interface RelaunchRig {
  readonly h: SpawnHarness;
  readonly core: RelaunchCore;
  readonly github: FakeGithub;
  readonly server: RunningServer;
}

const PROJECT_ON_GITHUB: NonNullable<StartServerOptions["projectResolver"]> = {
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? MERGE_REMOTE : null),
  resolveProject: ({ machineCode, cwd }) =>
    Promise.resolve({ kind: "local", name: "work", machineCode, id: deriveLocalProjectId(machineCode, cwd) }),
  clearCache: () => undefined,
};

type RelaunchPorts = Pick<RelaunchCore, "client" | "dispatch">;

export interface RelaunchOptions {
  /** 在假核心的端口外面再包一层。 */
  readonly wrap?: (ports: RelaunchPorts, h: SpawnHarness) => RelaunchPorts;
  /** 改编排配置的覆盖层。 */
  readonly toml?: (base: string) => string;
  /** 后台的时钟；不给就用真的。 */
  readonly now?: () => Date;
}

/** 真后台：负责人用原账号，本机另绑两个备选账号；项目在（假）GitHub 上，那个 PR 送进合并队列后停在等待。 */
export async function bootRelaunch(options: RelaunchOptions = {}): Promise<RelaunchRig> {
  const h = await createSpawnHarness();
  const core = new RelaunchCore(h);
  const github = createFakeGithub({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
  // 后台直接起负责人时按主控机 herdr-core 的编号找账号绑定，不认 "m1"。
  const limitsAndAccounts = supervisorToml().replaceAll('machine_id = "m1"', 'machine_id = "hub-core-id"');
  const toml = [
    limitsAndAccounts, "[ai_programs.agy]", 'model_check_command = ["agy", "models", "--plain"]',
    "[roles.lead]", `account_alias = "${LEAD_ACCOUNT}"`, "",
  ].join("\n");
  const extra = { projectResolver: PROJECT_ON_GITHUB, githubMergeAdapter: adapterFor(github), mergePollIntervalMs: 25 };
  const { server } = await boot(
    h, options.toml?.(toml) ?? toml, options.wrap?.(core, h) ?? core, options.now === undefined ? extra : { ...extra, now: options.now },
  );
  return { h, core, github, server };
}

/** 后台直接起组：底座 + 第一任负责人（后台给它发过凭证）。 */
export async function startLaunchedLead(rig: RelaunchRig): Promise<{ readonly groupId: string; readonly lead: LeadRun }> {
  const { groupId } = directOk(await startDirect(rig.server, { name: LEAD_NAME }), "workGroups.start");
  const lead = rig.h.spawn.started().find((run) => run.params.labels?.["orca.name"] === LEAD_NAME);
  if (lead === undefined) throw new Error("the first lead was never launched");
  return { groupId, lead };
}

/** 反复调 wait-all，直到收到 `kind` 这类提醒。 */
async function waitForNotice(server: RunningServer, kind: string): Promise<Notice> {
  const seen: string[] = [];
  for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
    const output = await waitAll(server);
    const [hit] = noticesOf(output, kind);
    if (hit !== undefined) return hit;
    seen.push(...output.notices.map((n) => `${n.kind}: ${n.summary}`));
  }
  throw new Error(`no ${kind} notice after ${String(MAX_WAIT_ROUNDS)} rounds; seen: ${JSON.stringify(seen)}`);
}

/** 负责人 `leadId` 停在额度提示框，等后台换号重起完，返回新负责人那次 terminal.run。 */
export async function relaunchLead(rig: RelaunchRig, leadId: string): Promise<LeadRun> {
  const before = rig.h.spawn.started().length;
  rig.core.exhaust(leadId);
  await waitForNotice(rig.server, "quota_relaunched");
  await rig.core.settleEvents();
  expect(rig.h.spawn.started(), "one quota stop must relaunch the lead exactly once").toHaveLength(before + 1);
  return startedRun(rig.h, before);
}

/** 负责人 `leadId` 停在额度提示框，等后台报「换号重起失败」。 */
export async function failToRelaunch(rig: RelaunchRig, leadId: string): Promise<void> {
  rig.core.exhaust(leadId);
  const notice = await waitForNotice(rig.server, "quota_relaunch_failed");
  await rig.core.settleEvents();
  expect(notice.meta?.["code"], "the relaunch must fail while launching the new lead").toBe("launch_failed");
}

/** 等 `token` 用不了（401）。 */
export async function expectRevoked(server: RunningServer, token: string, what: string): Promise<void> {
  await vi.waitFor(async () => { expect(await tokenStatus(server, token), `${what}: expected the credential to be revoked`).toBe(401); }, SETTLE);
}

export async function expectRemoved(rig: RelaunchRig, dir: string, what: string): Promise<void> {
  await vi.waitFor(() => { expect(rig.h.spawn.leftovers("m1", dir), `${what}: expected the directory to be removed`).toEqual([]); }, SETTLE);
}

export interface OrcaRun {
  readonly code: number;
  readonly output: string;
}

/** 假设备上的文件还原到本机：`path` 不在时返回 null。 */
function readStaged(rig: RelaunchRig, path: string | undefined): string | null {
  const node = path === undefined ? undefined : rig.h.spawn.devices.fs.get("m1", path);
  return node?.kind === "file" ? node.data.toString("utf8") : null;
}

/**
 * 在负责人终端里敲一条 `orca <args>`：环境就是那次 terminal.run 给的环境，orca 与凭证从投放目录还原到本机临时目录。
 * 没给投放目录时用同一份轻量 orca 的原样脚本，好看出「没有凭证」时它报什么。后台地址只把主机部分换成测试后台。
 */
export function runAsLead(rig: RelaunchRig, run: LeadRun, args: readonly string[]): Promise<OrcaRun> {
  const given = run.params.env ?? {};
  const dir = mkdtempSync(join(rig.h.root, "lead-terminal-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const hcTarget = join(bin, "hc");
  const hcTmp = `${hcTarget}.${String(process.pid)}.tmp`;
  writeFileSync(hcTmp, '#!/bin/sh\nif [ "$1" = get ]; then echo \'{"labels":{}}\'; fi\n', { mode: 0o755 });
  renameSync(hcTmp, hcTarget);
  const script = join(dir, "orca");
  const roleDir = given["PATH"]?.split(":")[0];
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, readStaged(rig, roleDir === undefined ? undefined : posix.join(roleDir, "orca")) ?? buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const toTestServer = (url: string): string => `${rig.server.baseUrl}${new URL(url).pathname.replace(/\/$/u, "")}`;
  const env: Record<string, string> = { ...given, PATH: `${bin}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: run.address };
  if (given["ORCA_API_URL"] !== undefined) env["ORCA_API_URL"] = toTestServer(given["ORCA_API_URL"]);
  const credentialText = readStaged(rig, given["ORCA_TOKEN_FILE"]);
  if (credentialText !== null) {
    const credential = parseJson(credentialText, RestrictedCredentialFileSchema);
    const backendUrl = credential.backendUrl === undefined ? {} : { backendUrl: toTestServer(credential.backendUrl) };
    env["ORCA_TOKEN_FILE"] = join(dir, "credential.json");
    writeFileSync(env["ORCA_TOKEN_FILE"], JSON.stringify({ ...credential, ...backendUrl }), { mode: 0o600 });
  }
  return new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  });
}
