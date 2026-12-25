import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
  LOCAL_MACHINE_CODE,
  LaunchAgentOutputSchema,
  ListAgentsOutputSchema,
  RestrictedCredentialFileSchema,
  parseJson,
} from "@orca-board/contract";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrFactEvent,
  HerdrRunParams,
  HerdrStatus,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { api } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { inboxEntries } from "./work-group-api-test-fixture.ts";
import {
  FakeWorkGroupCore,
  LOCAL_CORE_ID,
  REMOTE,
  REMOTE_ID,
  toAddress,
} from "./work-group-core-test-fixture.ts";
import { absolutePath } from "./work-group-device-fs-test-fixture.ts";
import {
  AGY_MODELS,
  SETTLE,
  binding,
  createIsolatedHome,
  okJson,
  onCleanup,
  startIsolatedServer,
  type Harness,
} from "./work-group-server-test-fixture.ts";
import { SpawnCore, machineOf, type RunRecord } from "./work-group-spawn-core-test-fixture.ts";
import { spawn, spawnOk, workerBody } from "./work-group-spawn-test-fixture.ts";
import {
  ACCOUNT,
  directOk,
  dispatchOk,
  startDirect,
  startDispatch,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

export type RecoverableRoleKind = "dispatcher" | "lead" | "worker";
export type LiveHerdrState = HerdrStatus["state"];

interface TerminalPatch {
  readonly name?: string | undefined;
  readonly parent?: string | undefined;
  readonly argv?: readonly string[];
  readonly status?: HerdrStatus | null;
  readonly turn?: number;
  readonly exitCode?: number;
  readonly finishedMs?: number;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class RecoveryCore {
  readonly spawn: SpawnCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  private readonly base: FakeWorkGroupCore;
  private readonly patches = new Map<string, TerminalPatch>();
  private pendingMeta: TerminalPatch | null = null;
  private handlers: HerdrClientHandlers | null = null;
  private eventSeq = 10_000;

  constructor(base: FakeWorkGroupCore) {
    this.base = base;
    this.spawn = new SpawnCore(base);
    this.client = {
      ...this.spawn.client,
      start: (handlers) => {
        const wrapped = this.wrapHandlers(handlers);
        this.handlers = wrapped;
        return this.spawn.client.start(wrapped);
      },
      listTerminals: async (all) => {
        const listed = await this.spawn.client.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => this.applyPatch(t)) };
      },
    };
    this.dispatch = {
      ...this.spawn.dispatch,
      runTerminal: (params) => this.runWithMeta(params),
    };
  }

  detach(): void {
    this.handlers = null;
    this.base.detach();
  }

  async transitionStatus(idOrAddress: string, state: LiveHerdrState): Promise<void> {
    const address = toAddress(idOrAddress);
    const prev = this.patches.get(address);
    const prevTurn = prev?.turn ?? 1;
    const nextTurn = state === "working" || state === "done" ? prevTurn + 1 : prevTurn;
    const status: HerdrStatus = {
      state,
      app: "claude-code",
      ...(state === "error" ? { msg: "transient upstream error" } : {}),
    };
    this.patches.set(address, { ...prev, status, turn: nextTurn });
    await this.pushEvent("status", address, {
      status,
      reported: true,
      status_ms: Date.now(),
    });
  }

  async finishNormally(idOrAddress: string): Promise<void> {
    await this.base.finish(toAddress(idOrAddress));
  }

  async crashWithExitCode(idOrAddress: string, exitCode = 1): Promise<void> {
    const address = toAddress(idOrAddress);
    const finishedMs = Date.now();
    await this.base.dispatch.killTerminal?.({ terminal: address });
    const prev = this.patches.get(address);
    this.patches.set(address, { ...prev, status: null, exitCode, finishedMs });
    await this.pushEvent("finished", address, {
      reason: "exited",
      exit_code: exitCode,
      finished_ms: finishedMs,
    });
  }

  async removeTerminal(idOrAddress: string): Promise<void> {
    const address = toAddress(idOrAddress);
    this.patches.delete(address);
    await this.base.remove(address);
  }

  private async runWithMeta(params: HerdrRunParams): Promise<HerdrTerminal> {
    const meta: TerminalPatch = {
      name: params.name,
      parent: params.parent,
      argv: [...params.argv],
    };
    this.pendingMeta = meta;
    try {
      const created = await this.spawn.dispatch.runTerminal(params);
      this.patches.set(created.address, { ...this.patches.get(created.address), ...meta });
      return this.applyPatch(created);
    } finally {
      this.pendingMeta = null;
    }
  }

  private applyPatch(terminal: HerdrTerminal): HerdrTerminal {
    const patch = this.patches.get(terminal.address);
    if (patch === undefined) return terminal;
    const isFinished = terminal.state === "finished";
    return {
      ...terminal,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.parent !== undefined ? { parent: patch.parent } : {}),
      ...(patch.argv !== undefined ? { argv: [...patch.argv] } : {}),
      ...(!isFinished && patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.turn !== undefined ? { turn: patch.turn } : {}),
      ...(isFinished && patch.exitCode !== undefined ? { exit_code: patch.exitCode, reason: "exited" } : {}),
      ...(isFinished && patch.finishedMs !== undefined ? { finished_ms: patch.finishedMs } : {}),
    };
  }

  private applyPatchToRecord(data: unknown): unknown {
    if (!isRecord(data)) return data;
    const address = data["address"];
    if (typeof address !== "string") return data;
    const patch = this.patches.get(address);
    if (patch === undefined) return data;
    return {
      ...data,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.parent !== undefined ? { parent: patch.parent } : {}),
      ...(patch.argv !== undefined ? { argv: [...patch.argv] } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.turn !== undefined ? { turn: patch.turn } : {}),
    };
  }

  private patchEvent(event: HerdrFactEvent): HerdrFactEvent {
    if (event.terminal === null) return event;
    if (event.type === "created" && this.pendingMeta !== null && !this.patches.has(event.terminal)) {
      this.patches.set(event.terminal, this.pendingMeta);
    }
    if (event.type === "created") {
      return { ...event, data: this.applyPatchToRecord(event.data) };
    }
    if (event.type === "labels" && isRecord(event.data)) {
      return { ...event, data: { ...event.data, record: this.applyPatchToRecord(event.data["record"]) } };
    }
    return event;
  }

  private wrapHandlers(handlers: HerdrClientHandlers): HerdrClientHandlers {
    return {
      ...handlers,
      onSnapshot: (snapshot) =>
        handlers.onSnapshot({
          ...snapshot,
          terminals: snapshot.terminals.map((t) => this.applyPatch(t)),
        }),
      onEvent: (event) => handlers.onEvent(this.patchEvent(event)),
    };
  }

  private async pushEvent(type: string, address: string, data: unknown): Promise<void> {
    if (this.handlers === null) return;
    this.eventSeq += 1;
    const machineField = address.startsWith(`${REMOTE}/`) ? { machine: REMOTE } : {};
    await this.handlers.onEvent({
      seq: this.eventSeq,
      type,
      terminal: address,
      ...machineField,
      data,
    });
  }
}

export interface RecoveryRig {
  readonly h: Harness;
  readonly recovery: RecoveryCore;
  server: RunningServer;
  readonly restartBackend: () => Promise<RunningServer>;
}

const RECOVERY_TOML = [
  AGY_MODELS,
  "[roles.dispatcher]",
  `account_alias = "${ACCOUNT}"`,
  "[roles.lead]",
  `account_alias = "${ACCOUNT}"`,
  "[roles.worker]",
  `account_alias = "${ACCOUNT}"`,
  binding(LOCAL_CORE_ID, ACCOUNT, "agy_swap", "1"),
  binding(REMOTE_ID, ACCOUNT, "agy_swap", "1"),
  "",
].join("\n");

export async function createRecoveryRig(): Promise<RecoveryRig> {
  const root = mkdtempSync(join(tmpdir(), "orca-cred-rec-"));
  onCleanup(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const core = new FakeWorkGroupCore(work);
  const h: Harness = { core, root };
  const recovery = new RecoveryCore(core);
  const isolated = createIsolatedHome(h, RECOVERY_TOML);
  updateOwnerQuoteCache({ cacheDir: join(isolated.cacheHome, "orca-board", "owner-quote"), roots: [] });
  const firstServer = await startIsolatedServer(isolated.home, recovery);
  const rig: RecoveryRig = {
    h,
    recovery,
    server: firstServer,
    restartBackend: async () => {
      await rig.server.stop();
      recovery.detach();
      const next = await startIsolatedServer(isolated.home, recovery);
      rig.server = next;
      return next;
    },
  };
  return rig;
}

export interface LaunchedRoleHandle {
  readonly role: RecoverableRoleKind;
  readonly agentId: string;
  readonly address: string;
  readonly machine: string;
  readonly inboxGroupId: string;
  readonly dirPath: string;
  readonly stagedFiles: readonly string[];
  readonly token: string;
  readonly run: RunRecord & { readonly address: string };
}

function scopedAgentIdForAddress(address: string): string {
  if (address.startsWith(`${REMOTE}/`)) {
    return `m2:${address.slice(REMOTE.length + 1)}`;
  }
  return `${LOCAL_MACHINE_CODE}:${address}`;
}

function extractRoleHandle(
  rig: RecoveryRig,
  role: RecoverableRoleKind,
  inboxGroupId: string,
  run: RunRecord & { readonly address: string },
): LaunchedRoleHandle {
  const env = run.params.env ?? {};
  const machine = machineOf(run.params.on);
  const dirPath = absolutePath((env["PATH"] ?? "").split(":")[0] ?? "");
  const credentialFilePath = absolutePath(env["ORCA_TOKEN_FILE"] ?? "");
  const orcaScriptPath = posix.join(dirPath, "orca");
  const settingsIdx = run.params.argv.indexOf("--settings");
  const settingsFilePath =
    settingsIdx >= 0 && run.params.argv[settingsIdx + 1] !== undefined
      ? absolutePath(run.params.argv[settingsIdx + 1] ?? "")
      : posix.join(dirPath, "role-settings.json");

  const credNode = rig.recovery.spawn.devices.fs.get(machine, credentialFilePath);
  if (credNode?.kind !== "file") {
    throw new Error(`Expected staged credential file at ${machine}:${credentialFilePath}`);
  }
  const parsedCred = parseJson(credNode.data.toString("utf8"), RestrictedCredentialFileSchema);
  return {
    role,
    agentId: scopedAgentIdForAddress(run.address),
    address: run.address,
    machine,
    inboxGroupId,
    dirPath,
    stagedFiles: [orcaScriptPath, credentialFilePath, settingsFilePath],
    token: parsedCred.token,
    run,
  };
}

function latestStartedForRole(
  rig: RecoveryRig,
  roleId: string,
  fromIndex: number,
): RunRecord & { readonly address: string } {
  const match = rig.recovery.spawn
    .started()
    .slice(fromIndex)
    .find((entry) => entry.params.labels?.["orca.role"] === roleId);
  if (match === undefined) {
    throw new Error(`Expected launched terminal for role ${roleId}`);
  }
  return match;
}

export async function launchRoleForTest(
  rig: RecoveryRig,
  role: RecoverableRoleKind,
  existingGroupId?: string,
): Promise<LaunchedRoleHandle> {
  const fromIdx = rig.recovery.spawn.started().length;
  if (role === "dispatcher") {
    dispatchOk(await startDispatch(rig.server, { name: `disp-${String(fromIdx)}` }), "workGroups.dispatch");
    return extractRoleHandle(rig, "dispatcher", "dispatch", latestStartedForRole(rig, "dispatcher", fromIdx));
  }
  if (role === "lead") {
    const started = directOk(await startDirect(rig.server, { name: `lead-${String(fromIdx)}` }), "workGroups.start");
    return extractRoleHandle(rig, "lead", started.groupId, latestStartedForRole(rig, "lead", fromIdx));
  }
  const groupId =
    existingGroupId ??
    directOk(await startDirect(rig.server, { name: `lead-for-wk-${String(fromIdx)}` }), "workGroups.start").groupId;
  const workerFromIdx = rig.recovery.spawn.started().length;
  spawnOk(
    await spawn(rig.server, groupId, workerBody({ name: `wk-${String(workerFromIdx)}` })),
    "workGroups.spawn",
  );
  return extractRoleHandle(rig, "worker", groupId, latestStartedForRole(rig, "worker", workerFromIdx));
}

export interface LaunchedHookHandle {
  readonly agentId: string;
  readonly address: string;
  readonly dirPath: string;
  readonly hookFiles: readonly string[];
  readonly token: string;
}

export async function launchHookClaudeAgent(
  rig: RecoveryRig,
  isWorkerRole = false,
): Promise<LaunchedHookHandle> {
  const fromIdx = rig.recovery.spawn.started().length;
  const res = await api(rig.server, "POST", "/agents/launch", {
    token: rig.server.ownerToken,
    body: {
      provider: "claude_code",
      args: ["--permission-mode", "default"],
      cwd: "/tmp",
      isWorkerRole,
    },
  });
  const output = LaunchAgentOutputSchema.parse(okJson(res, "agents.launch"));
  const run = rig.recovery.spawn.started().slice(fromIdx).at(-1);
  if (run === undefined) {
    throw new Error("Expected terminal.run call for agents.launch");
  }
  const credentialFilePath = run.params.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  const settingsIdx = run.params.argv.indexOf("--settings");
  const settingsFilePath = settingsIdx >= 0 ? (run.params.argv[settingsIdx + 1] ?? "") : "";
  const dirPath = dirname(credentialFilePath);
  const hookScriptPath = join(dirPath, "permission-hook.mts");
  const parsedCred = parseJson(readFileSync(credentialFilePath, "utf8"), RestrictedCredentialFileSchema);
  return {
    agentId: output.agentId,
    address: output.hcAddress,
    dirPath,
    hookFiles: [credentialFilePath, settingsFilePath, hookScriptPath],
    token: parsedCred.token,
  };
}

export async function boardAgentStatus(server: RunningServer, agentId: string): Promise<string | null> {
  const res = await api(server, "GET", "/agents", { token: server.ownerToken });
  const listed = ListAgentsOutputSchema.parse(okJson(res, "agents.list"));
  for (const project of listed.projects) {
    const hit = project.agents.find((agent) => agent.id === agentId);
    if (hit !== undefined) return hit.status;
  }
  return null;
}

export async function credentialHttpStatus(server: RunningServer, token: string): Promise<number> {
  return (await api(server, "GET", "/agents", { token })).status;
}

export async function hookQuestionHttpStatus(server: RunningServer, token: string): Promise<number> {
  const res = await api(server, "POST", "/questions", {
    token,
    body: {
      source: "hook",
      kind: "approval",
      approval: {
        toolName: "Bash",
        summary: "Verify hook credential",
        command: "echo ready",
        inputPreview: null,
        suggestions: [],
      },
    },
  });
  return res.status;
}

export function roleStagedFilesState(
  rig: RecoveryRig,
  handle: LaunchedRoleHandle,
): { readonly missingFiles: readonly string[]; readonly remainingUnderDir: readonly string[] } {
  const missingFiles = handle.stagedFiles.filter(
    (filePath) => rig.recovery.spawn.devices.fs.get(handle.machine, filePath)?.kind !== "file",
  );
  const remainingUnderDir = rig.recovery.spawn.leftovers(handle.machine, handle.dirPath);
  return { missingFiles, remainingUnderDir };
}

export function hookStagedFilesState(
  handle: LaunchedHookHandle,
): { readonly missingFiles: readonly string[]; readonly dirExists: boolean } {
  const missingFiles = handle.hookFiles.filter((filePath) => !existsSync(filePath));
  return { missingFiles, dirExists: existsSync(handle.dirPath) };
}

function rebaseUrl(rawUrl: string, baseOrigin: string): string {
  return `${baseOrigin}${new URL(rawUrl).pathname.replace(/\/$/u, "")}`;
}

export interface RoleOrcaReportOutcome {
  readonly code: number;
  readonly output: string;
  readonly link: string;
  readonly inboxHasLink: boolean;
}

export async function execRoleOrcaReport(
  rig: RecoveryRig,
  handle: LaunchedRoleHandle,
  tag: string,
): Promise<RoleOrcaReportOutcome> {
  const givenEnv = handle.run.params.env ?? {};
  const hostDir = mkdtempSync(join(rig.h.root, `role-cli-${handle.role}-`));
  const fakeBin = join(hostDir, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeHc = join(fakeBin, "hc");
  const fakeHcTmp = `${fakeHc}.${String(process.pid)}.tmp`;
  writeFileSync(
    fakeHcTmp,
    '#!/bin/sh\nif [ "$1" = get ]; then printf \'{"labels":{}}\\n\'; fi\nexit 0\n',
    { mode: 0o755 },
  );
  renameSync(fakeHcTmp, fakeHc);

  const orcaNode = rig.recovery.spawn.devices.fs.get(handle.machine, posix.join(handle.dirPath, "orca"));
  const credPathOnDevice = givenEnv["ORCA_TOKEN_FILE"] ?? "";
  const credNode = rig.recovery.spawn.devices.fs.get(handle.machine, credPathOnDevice);
  const hostScript = join(hostDir, "orca");
  if (orcaNode?.kind === "file") {
    const hostScriptTmp = `${hostScript}.${String(process.pid)}.tmp`;
    writeFileSync(hostScriptTmp, orcaNode.data, { mode: 0o700 });
    renameSync(hostScriptTmp, hostScript);
  }
  const localTerminalId = handle.address.includes("/")
    ? handle.address.slice(handle.address.indexOf("/") + 1)
    : handle.address;
  const env: Record<string, string> = {
    ...givenEnv,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    HOME: hostDir,
    HC_TERMINAL_ID: localTerminalId,
  };
  if (givenEnv["ORCA_API_URL"] !== undefined) {
    env["ORCA_API_URL"] = rebaseUrl(givenEnv["ORCA_API_URL"], rig.server.baseUrl);
  }
  if (credNode?.kind === "file") {
    const parsed = parseJson(credNode.data.toString("utf8"), RestrictedCredentialFileSchema);
    const localCredFile = join(hostDir, "role-credential.json");
    writeFileSync(
      localCredFile,
      JSON.stringify({
        ...parsed,
        ...(parsed.backendUrl !== undefined
          ? { backendUrl: rebaseUrl(parsed.backendUrl, rig.server.baseUrl) }
          : {}),
      }),
      { mode: 0o600 },
    );
    env["ORCA_TOKEN_FILE"] = localCredFile;
  } else {
    env["ORCA_TOKEN_FILE"] = join(hostDir, "missing-credential.json");
  }

  const link = `${rig.server.baseUrl}/evidence/${tag}`;
  const args = [
    "work-group",
    "report",
    "done",
    "--summary",
    `Recovered report ${tag}`,
    "--link",
    link,
    "--evidence",
    "verification green",
  ];
  const runResult = await new Promise<{ readonly code: number; readonly output: string }>((done) => {
    execFile(process.execPath, [hostScript, ...args], { env, timeout: 5_000 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
      done({ code, output: `${stdout}\n${stderr}` });
    });
  });
  const entries = inboxEntries(rig.h, handle.inboxGroupId);
  const inboxHasLink = entries.some(
    (entry) => Array.isArray(entry["links"]) && entry["links"].includes(link),
  );
  return { ...runResult, link, inboxHasLink };
}

export async function waitForRoleCleanedUp(
  rig: RecoveryRig,
  handle: LaunchedRoleHandle,
): Promise<void> {
  await vi.waitFor(async () => {
    expect(await credentialHttpStatus(rig.server, handle.token)).toBe(401);
    expect(roleStagedFilesState(rig, handle).remainingUnderDir).toEqual([]);
  }, SETTLE);
}

export async function waitForHookCleanedUp(
  rig: RecoveryRig,
  handle: LaunchedHookHandle,
): Promise<void> {
  await vi.waitFor(async () => {
    expect(await credentialHttpStatus(rig.server, handle.token)).toBe(401);
    expect(hookStagedFilesState(handle).dirExists).toBe(false);
  }, SETTLE);
}
