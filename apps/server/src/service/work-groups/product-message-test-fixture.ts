// 夹具：真的工作组服务 + 真的 createHerdrDispatch + 假连接（herdr-wire-test-fixture），背后是 #805 的假 herdr-core。
// 产品的话一律从真的服务函数发出，落到假连接上，看到的就是真正交给 hc 的文字。不起后台、不起子进程、不联网。
import { ProjectIdSchema, type Identity, type RoleEntry } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { z } from "zod";
import type { GithubMergeAdapter } from "../../adapters/github-merge.ts";
import { createHerdrWire, type HerdrWire } from "../../adapters/herdr/herdr-wire-test-fixture.ts";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrTerminal, RemoteExecParams } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import type { ProjectResolverPort } from "../../adapters/project-resolver.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../../testing/work-groups-805-core-test-fixture.ts";
import { createAuthService } from "../auth-service.ts";
import { createBoardService } from "../board-service.ts";
import { createBoardEventBus } from "../event-bus.ts";
import { createWorkGroupService, type WorkGroupService } from "../work-group-service.ts";

export const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
export const OWNER: Identity = { kind: "owner" };
export const PULL_REQUEST_URL = "https://github.com/acme/widgets/pull/42";
const REMOTE = "github.com/acme/widgets";
const HEAD_COMMIT = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
const CWD = "/tmp/orca-product-message";
const FIRST_RUN_TERMINAL = 100;

const TerminalParams = z.looseObject({ terminal: z.string() });
const SendParams = z.looseObject({ terminal: z.string(), text: z.string() });
const RunParams = z.looseObject({ labels: z.record(z.string(), z.string()).optional() });
const DocSetParams = z.looseObject({ name: z.string(), value: z.unknown(), version: z.number() });
const FileWriteParams = z.looseObject({ path: z.string() });

async function terminalAt(core: FakeWorkGroupCore, address: string): Promise<HerdrTerminal> {
  const found = (await core.client.listTerminals(true)).terminals.find((t) => t.address === address);
  if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
  return found;
}

/** 假连接收到的调用照样落到假 herdr-core 上：共享文档、终端列表都是真的在变。 */
export function wireToCore(core: FakeWorkGroupCore): HerdrWire {
  let runs = 0;
  return createHerdrWire(async (method, params) => {
    switch (method) {
      case "terminal.send":
        return core.dispatch.sendToTerminal(SendParams.parse(params));
      case "terminal.run": {
        runs += 1;
        const address = `t${String(FIRST_RUN_TERMINAL + runs)}`;
        await core.addTerminal(address, RunParams.parse(params).labels ?? {});
        return terminalAt(core, address);
      }
      case "terminal.kill":
        return core.dispatch.killTerminal?.(TerminalParams.parse(params));
      case "terminal.rm":
        return core.dispatch.removeTerminal?.(TerminalParams.parse(params));
      case "doc.set": {
        const { name, value, version } = DocSetParams.parse(params);
        return core.dispatch.setDoc?.({ name, value, version });
      }
      case "file.write":
        return { path: FileWriteParams.parse(params).path, bytes: 0 };
      default:
        throw new Error(`unexpected hc call ${method}`);
    }
  });
}

function answerExec(params: RemoteExecParams) {
  const [program = ""] = params.argv;
  if (program === "printenv") return fakeHcExecResult({ stdout: "/usr/bin:/bin\n" });
  if (program === "mktemp") return fakeHcExecResult({ stdout: "/tmp/orca-role.demo000001\n" });
  return fakeHcExecResult();
}

function clientOf(core: FakeWorkGroupCore): HerdrClientPort {
  return {
    ...core.client,
    execOnMachine: (params) => Promise.resolve(answerExec(params)),
    setTerminalLabels: async ({ terminal, labels }) => {
      await core.setLabels(terminal, labels);
      return terminalAt(core, terminal);
    },
  };
}

const MERGED_PULL_REQUEST: GithubMergeAdapter = {
  inspectPullRequestMergeState: () => Promise.resolve({
    ok: true, remote: REMOTE, repoSlug: "acme/widgets", prNumber: 42, url: PULL_REQUEST_URL, state: "MERGED",
    headRefOid: HEAD_COMMIT, baseRefName: "main", requiresMergeQueue: true, isInMergeQueue: false, mergeQueueEntry: null,
    autoMergeRequest: null, repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true },
    autoMergeAllowed: true, rollupState: "SUCCESS", rollupMissing: false, failedChecks: [],
    mergeable: "MERGEABLE", checkResults: [], checksTruncated: false, queueMergeMethod: null, hasMergeCommit: false,
  }),
  executePullRequestMerge: () => Promise.reject(new Error("an already merged pull request must not be merged again")),
};

const PROJECT_RESOLVER: ProjectResolverPort = {
  resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
  lookupRemoteRepo: () => Promise.resolve(REMOTE),
  clearCache: () => undefined,
};

export interface ProductRig {
  readonly core: FakeWorkGroupCore;
  readonly wire: HerdrWire;
  readonly service: WorkGroupService;
}

const tearDowns: (() => Promise<void>)[] = [];

export async function closeProductRigs(): Promise<void> {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
}

export async function createProductRig(): Promise<ProductRig> {
  const loaded = await loadOrchestrationConfig();
  const core = new FakeWorkGroupCore(CWD);
  const wire = wireToCore(core);
  const herdrClient = clientOf(core);
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = createBoardService({
    herdrClient, projectResolver: PROJECT_RESOLVER, store, logger,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }),
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient, herdrDispatch: wire.dispatch, boardService, store, logger, projectResolver: PROJECT_RESOLVER,
    configVersion: loaded.version, roles: loaded.roles, aiPrograms: loaded.aiPrograms, githubMergeAdapter: MERGED_PULL_REQUEST,
    authService: createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null }),
    getApiBaseUrl: () => "http://127.0.0.1:9",
  });
  tearDowns.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  return { core, wire, service };
}

const LEAD = "m1:t1";
export const WORKER = "m1:t2";

/** 已有负责人和一个工人的组；`issueQueue` 让「做完了」顺带推进队列。 */
export async function startStaffedGroup(rig: ProductRig, issueQueue: readonly number[] = []): Promise<string> {
  await rig.core.addTerminal(LEAD, { "orca.role": "lead", "orca.name": "lead #501" });
  const started = await rig.service.startWorkGroup(OWNER, {
    projectId: PROJECT_ID, issueNumber: 501, leadTerminalId: LEAD, ...(issueQueue.length > 0 ? { issueQueue: [...issueQueue] } : {}),
  });
  if (!started.ok) throw new Error(`startWorkGroup failed: ${JSON.stringify(started)}`);
  const { groupId } = started.output;
  await rig.core.addTerminal(WORKER, { group: groupId, "orca.role": "worker" });
  return groupId;
}

export async function sendWorkerReport(rig: ProductRig, groupId: string, summary: string, issueNumber?: number): Promise<void> {
  const res = await rig.service.reportWorkGroup(OWNER, {
    groupId, from: WORKER, seq: 1,
    report: { kind: "done", summary, links: [PULL_REQUEST_URL], evidence: "checks green", ...(issueNumber !== undefined ? { issueNumber } : {}) },
  });
  if (!res.ok) throw new Error(`reportWorkGroup failed: ${JSON.stringify(res)}`);
}

export const RELAUNCH_LEAD_ROLE: RoleEntry = {
  id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "claude_code", model: "claude-opus-demo",
  accountAlias: ["acct-alpha", "acct-bravo"], canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};
