import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { readConfirmedResumeState, switchAndVerifyResumeTarget } from "./upgrade-flow.ts";
import type { PostStopUpgradeProgress } from "./upgrade-state-machine.ts";

export interface SharedUpgradeRuntimeHooks<TFailure, TService> {
  readonly openService: (
    fallbackPort?: number,
  ) => Promise<
    | { readonly ok: true; readonly service: TService; readonly port: number }
    | { readonly ok: false; readonly failure: TFailure }
  >;
  readonly stopOldService: (
    service: TService,
  ) => Promise<
    | { readonly ok: true; readonly previousPid: number | null }
    | { readonly ok: false; readonly failure: TFailure }
  >;
  readonly startService: (
    service: TService,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
  readonly readMeta: (
    versionDir: string,
  ) => Promise<{ readonly releaseSeq: number | null; readonly buildId?: string | undefined } | null>;
  readonly deriveBuildId: (versionDir: string) => string | null;
  readonly verifyThreePoint: (
    service: TService,
    args: {
      readonly versionDir: string;
      readonly expectedVersion: string;
      readonly expectedBuildId: string;
      readonly expectedReleaseSeq: number | null;
      readonly previousPid: number | null;
    },
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  readonly refreshShims: (
    versionDir: string,
  ) => Promise<{ readonly changed: boolean; readonly warnings: readonly string[] }>;
  readonly confirmPrompt: (fromLabel: string, toVersion: string) => Promise<boolean>;
  readonly autoRollback: (args: {
    readonly service: TService;
    readonly fromVersion: string;
    readonly backupPath: string | null;
    readonly previousReceipt: InstallReceipt | null;
    readonly restoreOldShims: boolean;
    readonly missingTarget: boolean;
    readonly reason: string;
  }) => Promise<TFailure>;
  readonly recoverPostStopException: (args: {
    readonly err: unknown;
    readonly service: TService;
    readonly fromVersion: string;
    readonly progress: PostStopUpgradeProgress;
  }) => Promise<TFailure>;
}

export type ResumeCoordinatorOutcome<TFailure> =
  | {
      readonly ok: true;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly toSeq: number | null;
      readonly toBuildId: string;
      readonly method: InstallMethod;
      readonly backupPath: string | null;
      readonly previousReceipt: InstallReceipt | null;
      readonly port: number;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly kind: "missing_state" | "declined" }
  | { readonly ok: false; readonly kind: "failure"; readonly failure: TFailure };

export async function executeUpgradeResumeCoordinator<TFailure, TService>(params: {
  readonly stateDir: string;
  readonly installRoot: string;
  readonly yes: boolean;
  readonly fallbackReceipt: InstallReceipt | null;
  readonly hooks: SharedUpgradeRuntimeHooks<TFailure, TService>;
}): Promise<ResumeCoordinatorOutcome<TFailure>> {
  const { hooks } = params;
  const confirmed = await readConfirmedResumeState({
    stateDir: params.stateDir,
    yes: params.yes,
    confirmResume: hooks.confirmPrompt,
  });
  if (!confirmed.ok) return confirmed;
  const st = confirmed.state;
  const svc = await hooks.openService();
  if (!svc.ok) return { ok: false, kind: "failure", failure: svc.failure };
  const prevReceipt = st.previousReceipt ?? params.fallbackReceipt;
  const resumed = await switchAndVerifyResumeTarget({
    state: st,
    installRoot: params.installRoot,
    readTargetMeta: hooks.readMeta,
    deriveBuildId: hooks.deriveBuildId,
    verifyThreePoint: (v) =>
      hooks.verifyThreePoint(svc.service, {
        versionDir: v.versionDir,
        expectedVersion: st.toVersion,
        expectedBuildId: v.toBuildId,
        expectedReleaseSeq: v.toSeq,
        previousPid: st.previousPid ?? null,
      }),
    startService: () => hooks.startService(svc.service),
  });
  if (!resumed.ok) {
    const failure = await hooks.autoRollback({
      service: svc.service,
      fromVersion: st.fromVersion,
      backupPath: st.backupPath ?? null,
      previousReceipt: prevReceipt,
      restoreOldShims: false,
      missingTarget: resumed.missingTarget,
      reason: resumed.reason,
    });
    return { ok: false, kind: "failure", failure };
  }
  const shimRes = await hooks.refreshShims(resumed.targetDir);
  return {
    ok: true,
    fromVersion: st.fromVersion,
    toVersion: st.toVersion,
    toSeq: resumed.toSeq,
    toBuildId: resumed.toBuildId,
    method: resumed.method,
    backupPath: st.backupPath ?? null,
    previousReceipt: prevReceipt,
    port: svc.port,
    warnings: shimRes.warnings,
  };
}
