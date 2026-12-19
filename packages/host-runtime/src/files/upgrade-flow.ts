import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { detectExternalPackageManager, writeInstallReceiptAtomic } from "../release/install-receipt.ts";
import { readUpgradeState, type UpgradeStateRecord } from "../release/upgrade-lock-state.ts";
import {
  runBundledConfigAndOrchPrecheck,
  runBundledNodeSmokePrecheck,
  runBundledSqliteMigrationPrecheck,
  validateLocalOrchestrationOverrideInProcess,
  type PrecheckCommandRunner,
} from "../release/upgrade-precheck.ts";
import {
  buildAdoptRollbackReceipt,
  buildVersionRollbackReceipt,
  computeHighestOfficialReleaseSeq,
  readCurrentLinkVersionId,
  type ManualRollbackPlan,
} from "../release/upgrade-runtime.ts";
import {
  diffOrchestrationTableModels,
  type OrchestrationTableModelDiff,
} from "../release/upgrade-table-diff.ts";
import { replaceSymlinkAtomic } from "../tar/tar-gz-fs.ts";
import { safeRealpath } from "./atomic-fs.ts";

const ORCH_REL_PATH = join(
  "app",
  "packages",
  "host-runtime",
  "src",
  "config",
  "orchestration-tables.toml",
);

export type ResolveInProcessConfigFn<TFailure> = () => Promise<
  | { readonly ok: true; readonly port: number }
  | { readonly ok: false; readonly failure: TFailure }
>;

export type CombinedPreflightOutcome<TFailure> =
  | { readonly ok: true; readonly port: number; readonly modelDiff: OrchestrationTableModelDiff }
  | { readonly ok: false; readonly kind: "in_proc_config"; readonly failure: TFailure }
  | { readonly ok: false; readonly kind: "node" | "config" | "orch" | "db"; readonly detail: string };

async function resolveBundledOrInProcessConfig<TFailure>(params: {
  readonly stagingDir: string;
  readonly configDir: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly runCommand: PrecheckCommandRunner;
  readonly resolveInProcessConfig: ResolveInProcessConfigFn<TFailure>;
}): Promise<
  | { readonly ok: true; readonly port: number }
  | { readonly ok: false; readonly kind: "in_proc_config"; readonly failure: TFailure }
  | { readonly ok: false; readonly kind: "config" | "orch"; readonly detail: string }
> {
  const bundled = await runBundledConfigAndOrchPrecheck({
    stagingDir: params.stagingDir,
    configDir: params.configDir,
    homeDir: params.homeDir,
    env: params.env,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    runCommand: params.runCommand,
  });
  if (bundled.delegated) {
    if (bundled.ok) return { ok: true, port: bundled.port };
    if (bundled.kind === "config") {
      const inProc = await params.resolveInProcessConfig();
      if (!inProc.ok) return { ok: false, kind: "in_proc_config", failure: inProc.failure };
    }
    return { ok: false, kind: bundled.kind, detail: bundled.detail };
  }
  const inProc = await params.resolveInProcessConfig();
  if (!inProc.ok) return { ok: false, kind: "in_proc_config", failure: inProc.failure };
  const orchRes = await validateLocalOrchestrationOverrideInProcess(params.configDir, params.env);
  if (!orchRes.ok) return { ok: false, kind: "orch", detail: orchRes.detail };
  return { ok: true, port: inProc.port };
}

export async function runAllUpgradePreflights<TFailure>(params: {
  readonly stagingDir: string;
  readonly installRoot: string;
  readonly configDir: string;
  readonly dbFile: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly runCommand: PrecheckCommandRunner;
  readonly resolveInProcessConfig: ResolveInProcessConfigFn<TFailure>;
  readonly exportVacuumCopy: (srcDbFile: string, destFile: string) => void;
  readonly fallbackCheckCopy: (
    copyPath: string,
  ) => { readonly ok: true } | { readonly ok: false; readonly detail: string };
}): Promise<CombinedPreflightOutcome<TFailure>> {
  const nodeCheck = await runBundledNodeSmokePrecheck(params.stagingDir, params.runCommand);
  if (!nodeCheck.ok) return { ok: false, kind: "node", detail: nodeCheck.detail };
  const cfgRes = await resolveBundledOrInProcessConfig(params);
  if (!cfgRes.ok) return cfgRes;
  const dbCheck = await runBundledSqliteMigrationPrecheck({
    dbFile: params.dbFile,
    stagingDir: params.stagingDir,
    env: params.env,
    runCommand: params.runCommand,
    exportVacuumCopy: params.exportVacuumCopy,
    fallbackCheckCopy: params.fallbackCheckCopy,
  });
  if (!dbCheck.ok) return { ok: false, kind: "db", detail: dbCheck.detail };
  const oldOrch = join(params.installRoot, "current", ORCH_REL_PATH);
  const newOrch = join(params.stagingDir, ORCH_REL_PATH);
  const oldText = existsSync(oldOrch) ? readFileSync(oldOrch, "utf8") : null;
  const newText = existsSync(newOrch) ? readFileSync(newOrch, "utf8") : null;
  return { ok: true, port: cfgRes.port, modelDiff: diffOrchestrationTableModels(oldText, newText) };
}

export interface RollbackSwitchCallbacks {
  readonly plan: ManualRollbackPlan;
  readonly installRoot: string;
  readonly serviceFilePath: string;
  readonly platform: "linux" | "darwin";
  readonly readFileIfExists: (path: string) => Promise<string | null>;
  readonly writeFileAtomic: (path: string, content: string, mode: number) => Promise<void>;
  readonly parseSystemdEnvFilePath: (unitText: string) => string | null;
  readonly readTargetMeta: (
    versionDir: string,
  ) => Promise<{ readonly releaseSeq: number | null; readonly buildId?: string | undefined } | null>;
  readonly deriveBuildId: (versionDir: string) => string | null;
}

async function applyAdoptServiceRollbackSwitch(
  params: RollbackSwitchCallbacks & {
    readonly plan: Extract<ManualRollbackPlan, { readonly kind: "adopt_service" }>;
  },
): Promise<{
  readonly targetLabel: string;
  readonly expectedVersion: null;
  readonly expectedBuildId: null;
}> {
  const { plan, installRoot, platform } = params;
  const unitName = platform === "darwin" ? "service.plist" : "service.unit";
  const oldUnitText = (await params.readFileIfExists(join(plan.serviceBackupDir, unitName))) ?? "";
  await params.writeFileAtomic(params.serviceFilePath, oldUnitText, platform === "darwin" ? 0o600 : 0o644);
  if (platform === "linux") {
    const oldEnvPath = params.parseSystemdEnvFilePath(oldUnitText);
    const oldEnvText = await params.readFileIfExists(join(plan.serviceBackupDir, "service.env"));
    if (oldEnvPath !== null && oldEnvText !== null) {
      await params.writeFileAtomic(oldEnvPath, oldEnvText, 0o600);
    }
  }
  const prevVer = plan.currentReceipt.previousVersion;
  if (prevVer !== undefined && existsSync(join(installRoot, "versions", prevVer))) {
    await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", prevVer));
  }
  await writeInstallReceiptAtomic(installRoot, buildAdoptRollbackReceipt(plan.currentReceipt));
  return { targetLabel: plan.serviceBackupDir, expectedVersion: null, expectedBuildId: null };
}

export async function applyRollbackSwitchWithCallbacks(params: RollbackSwitchCallbacks): Promise<{
  readonly targetLabel: string;
  readonly expectedVersion: string | null;
  readonly expectedBuildId: string | null;
}> {
  const { plan, installRoot } = params;
  if (plan.kind === "adopt_service") {
    return applyAdoptServiceRollbackSwitch({ ...params, plan });
  }
  await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", plan.targetVersion));
  const meta = await params.readTargetMeta(plan.targetVersionDir);
  const seq = meta !== null ? meta.releaseSeq : (plan.restoredReceipt?.releaseSeq ?? null);
  const derived = meta?.buildId ?? params.deriveBuildId(plan.targetVersionDir);
  const buildId = derived ?? plan.restoredReceipt?.buildId ?? plan.currentReceipt?.buildId ?? "";
  await writeInstallReceiptAtomic(
    installRoot,
    buildVersionRollbackReceipt({
      targetVersion: plan.targetVersion,
      seq,
      buildId,
      restoredReceipt: plan.restoredReceipt,
      currentReceipt: plan.currentReceipt,
    }),
  );
  return {
    targetLabel: plan.targetVersion,
    expectedVersion: plan.targetVersion,
    expectedBuildId: buildId.length > 0 ? buildId : null,
  };
}

export async function switchAndVerifyResumeTarget(params: {
  readonly state: UpgradeStateRecord;
  readonly installRoot: string;
  readonly readTargetMeta: (
    versionDir: string,
  ) => Promise<{ readonly releaseSeq: number | null; readonly buildId?: string | undefined } | null>;
  readonly deriveBuildId: (versionDir: string) => string | null;
  readonly verifyThreePoint: (args: {
    readonly versionDir: string;
    readonly toSeq: number | null;
    readonly toBuildId: string;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  readonly startService: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly detail: string }
  >;
}): Promise<
  | {
      readonly ok: true;
      readonly targetDir: string;
      readonly toSeq: number | null;
      readonly toBuildId: string;
      readonly method: InstallMethod;
    }
  | { readonly ok: false; readonly missingTarget: boolean; readonly reason: string }
> {
  const { state, installRoot } = params;
  const targetDir = join(installRoot, "versions", state.toVersion);
  if (!existsSync(targetDir)) return { ok: false, missingTarget: true, reason: state.toVersion };
  await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", state.toVersion));
  const meta = await params.readTargetMeta(targetDir);
  const toSeq = state.toReleaseSeq === undefined ? (meta?.releaseSeq ?? null) : state.toReleaseSeq;
  const toBuildId = state.toBuildId ?? meta?.buildId ?? params.deriveBuildId(targetDir) ?? "";
  let check = await params.verifyThreePoint({ versionDir: targetDir, toSeq, toBuildId });
  if (!check.ok) {
    const started = await params.startService();
    check = started.ok
      ? await params.verifyThreePoint({ versionDir: targetDir, toSeq, toBuildId })
      : { ok: false, reason: started.detail };
  }
  if (!check.ok) return { ok: false, missingTarget: false, reason: check.reason };
  const method: InstallMethod =
    state.installMethod ?? (toSeq === null ? "checkout" : "official-script");
  return { ok: true, targetDir, toSeq, toBuildId, method };
}

export type UpgradePreconditionCheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: "external_pm"; readonly reason: string }
  | { readonly ok: false; readonly kind: "confirm_required" }
  | { readonly ok: false; readonly kind: "unmanaged_checkout_service"; readonly checkoutPath: string };

export async function evaluateUpgradePreconditions(params: {
  readonly yes: boolean;
  readonly isInteractiveTty: boolean;
  readonly fromCheckout: string | undefined;
  readonly receipt: InstallReceipt | null;
  readonly installRoot: string;
  readonly launcherFile: string;
  readonly execPath: string;
  readonly entryPath: string | undefined;
  readonly managedNodePath: string;
  readonly readInstalledServiceText?: () => Promise<string | null>;
}): Promise<UpgradePreconditionCheckOutcome> {
  const entryRealPath = safeRealpath(params.entryPath);
  const ext = detectExternalPackageManager({
    receipt: params.receipt,
    installRoot: params.installRoot,
    launcherPath: params.launcherFile,
    execPath: params.execPath,
    ...(params.entryPath !== undefined ? { entryPath: params.entryPath } : {}),
    ...(entryRealPath !== undefined ? { entryRealPath } : {}),
  });
  if (ext.external) return { ok: false, kind: "external_pm", reason: ext.reason ?? "external" };
  if (!params.yes && !params.isInteractiveTty) return { ok: false, kind: "confirm_required" };
  if (params.fromCheckout === undefined || params.readInstalledServiceText === undefined) {
    return { ok: true };
  }
  const svcText = await params.readInstalledServiceText();
  if (svcText !== null && svcText.includes(params.managedNodePath)) return { ok: true };
  return { ok: false, kind: "unmanaged_checkout_service", checkoutPath: params.fromCheckout };
}

export async function resolveInstalledUpgradeBaseline(params: {
  readonly installRoot: string;
  readonly receipt: InstallReceipt | null;
  readonly readCurrentMetaSeq: (curLink: string) => Promise<number | null>;
}): Promise<{ readonly fromVersion: string; readonly currentSeq: number }> {
  const curLink = join(params.installRoot, "current");
  const curVer = readCurrentLinkVersionId(params.installRoot);
  const fromVersion = curVer.length > 0 ? curVer : (params.receipt?.version ?? "");
  const installedMetaSeq = existsSync(curLink) ? await params.readCurrentMetaSeq(curLink) : null;
  const currentSeq = computeHighestOfficialReleaseSeq({
    installedMetaSeq,
    receipt: params.receipt,
  });
  return { fromVersion, currentSeq };
}

export async function readConfirmedResumeState(params: {
  readonly stateDir: string;
  readonly yes: boolean;
  readonly confirmResume: (fromLabel: string, toVersion: string) => Promise<boolean>;
}): Promise<
  | { readonly ok: true; readonly state: UpgradeStateRecord }
  | { readonly ok: false; readonly kind: "missing_state" | "declined" }
> {
  const stateRes = await readUpgradeState(params.stateDir);
  if (!stateRes.ok) return { ok: false, kind: "missing_state" };
  const st = stateRes.state;
  const fromLabel = st.fromVersion.length > 0 ? st.fromVersion : "none";
  if (!params.yes && !(await params.confirmResume(fromLabel, st.toVersion))) {
    return { ok: false, kind: "declined" };
  }
  return { ok: true, state: st };
}
