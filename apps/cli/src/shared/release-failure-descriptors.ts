import type { ErrorParams } from "@orca-board/contract";
import type {
  CombinedPreflightOutcome,
  LockedRollbackSequenceOutcome,
  PreLockRollbackCheckOutcome,
  PreviousReleaseRecoveryOutcome,
  RollbackPlanErrorReason,
  UpgradePreconditionCheckOutcome,
} from "@orca-board/host-runtime";
import { RELEASE_I18N_KEYS, type ReleaseI18nDetailKey } from "./release-i18n-keys.ts";

export interface ReleaseFailureDescriptor {
  readonly detailKey: ReleaseI18nDetailKey;
  readonly params: ErrorParams;
  readonly code?: "INVALID_INPUT" | "BACKEND_UNAVAILABLE" | "INTERNAL_ERROR";
}

export const CHECKOUT_VALIDATION_REASON_KEYS = {
  not_git: RELEASE_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_GIT,
  dirty: RELEASE_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_DIRTY,
  not_ancestor: RELEASE_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_ANCESTOR,
  sha_failed: RELEASE_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_SHA_FAILED,
} as const;

type TranslateReleaseFn = (key: ReleaseI18nDetailKey, params?: ErrorParams) => string;

export function describeUpgradePreconditionFailure(
  check: Exclude<UpgradePreconditionCheckOutcome, { readonly ok: true }>,
): ReleaseFailureDescriptor {
  if (check.kind === "external_pm") {
    return {
      detailKey: RELEASE_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED,
      params: { command: "upgrade", reason: check.reason },
    };
  }
  if (check.kind === "confirm_required") {
    return { detailKey: RELEASE_I18N_KEYS.UPGRADE_CONFIRM_REQUIRED, params: {} };
  }
  return {
    detailKey: RELEASE_I18N_KEYS.UPGRADE_CHECKOUT_UNMANAGED_SERVICE,
    params: { path: check.checkoutPath },
  };
}

export function describePreflightFailure<TFailure>(
  pre: Exclude<
    CombinedPreflightOutcome<TFailure>,
    { readonly ok: true } | { readonly kind: "in_proc_config" }
  >,
): ReleaseFailureDescriptor {
  if (pre.kind === "config") {
    return {
      detailKey: RELEASE_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED,
      params: { code: "CONFIG_INVALID", detail: pre.detail },
    };
  }
  const keyMap = {
    node: RELEASE_I18N_KEYS.UPGRADE_PREFLIGHT_NODE_FAILED,
    orch: RELEASE_I18N_KEYS.UPGRADE_PREFLIGHT_ORCH_FAILED,
    db: RELEASE_I18N_KEYS.UPGRADE_PREFLIGHT_DB_FAILED,
  } as const;
  return { detailKey: keyMap[pre.kind], params: { detail: pre.detail } };
}

export function describeRecoveryFailure(
  outcome: Exclude<PreviousReleaseRecoveryOutcome, { readonly ok: true }>,
  reason: string,
  fromVersion: string,
  logDir: string,
  tr: TranslateReleaseFn,
): ReleaseFailureDescriptor {
  if (outcome.step === "stop_failed") {
    return {
      detailKey: RELEASE_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_STOP_FAILED,
      params: { reason, stopDetail: outcome.stopDetail, logDir },
      code: "INTERNAL_ERROR",
    };
  }
  const restartDetail = outcome.hasRestartDetail
    ? outcome.restartDetail
    : tr(RELEASE_I18N_KEYS.UPGRADE_REASON_HEALTH_CHECK_FAILED);
  return {
    detailKey: RELEASE_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_RESTART_FAILED,
    params: { reason, fromVersion, restartDetail, logDir },
    code: "BACKEND_UNAVAILABLE",
  };
}

function translateRollbackPlanReason(
  reason: RollbackPlanErrorReason,
  tr: TranslateReleaseFn,
): string {
  switch (reason.code) {
    case "no_previous_recorded":
      return tr(RELEASE_I18N_KEYS.ROLLBACK_REASON_NO_PREVIOUS_RECORDED);
    case "target_dir_missing":
      return tr(RELEASE_I18N_KEYS.ROLLBACK_REASON_TARGET_DIR_MISSING, { target: reason.target });
    case "service_backup_missing":
      return tr(RELEASE_I18N_KEYS.ROLLBACK_REASON_SERVICE_BACKUP_MISSING, { target: reason.target });
    case "db_backup_missing":
      return tr(RELEASE_I18N_KEYS.ROLLBACK_REASON_DB_BACKUP_MISSING, { target: reason.target });
    case "invalid_upgrade_state":
    case "receipt_invalid":
      return reason.detail;
  }
}

export function describePreLockRollbackFailure(
  check: Exclude<PreLockRollbackCheckOutcome, { readonly ok: true }>,
  tr: TranslateReleaseFn,
): ReleaseFailureDescriptor {
  if (check.kind === "confirm_required") {
    return { detailKey: RELEASE_I18N_KEYS.ROLLBACK_CONFIRM_REQUIRED, params: {} };
  }
  if (check.kind === "declined") {
    return { detailKey: RELEASE_I18N_KEYS.ROLLBACK_CONFIRM_DECLINED, params: {} };
  }
  if (check.kind === "external_pm") {
    return {
      detailKey: RELEASE_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED,
      params: { command: "upgrade --rollback", reason: check.reason },
    };
  }
  return {
    detailKey: RELEASE_I18N_KEYS.ROLLBACK_TARGET_MISSING,
    params: { detail: translateRollbackPlanReason(check.reason, tr) },
  };
}

export function describeLockedRollbackFailure(
  res: Exclude<LockedRollbackSequenceOutcome, { readonly ok: true }>,
  logDir: string,
  tr: TranslateReleaseFn,
): ReleaseFailureDescriptor {
  if (res.step === "plan_invalid") {
    return {
      detailKey: RELEASE_I18N_KEYS.ROLLBACK_TARGET_MISSING,
      params: { detail: translateRollbackPlanReason(res.reason, tr) },
    };
  }
  if (res.step === "stop_failed") {
    return {
      detailKey: RELEASE_I18N_KEYS.ROLLBACK_STOP_FAILED,
      params: { detail: res.detail },
      code: "INTERNAL_ERROR",
    };
  }
  if (res.step === "pre_backup_failed") {
    return {
      detailKey: RELEASE_I18N_KEYS.ROLLBACK_PRE_BACKUP_FAILED,
      params: { detail: res.detail },
      code: "INTERNAL_ERROR",
    };
  }
  if (res.step === "restart_failed") {
    return {
      detailKey: RELEASE_I18N_KEYS.ROLLBACK_RESTART_FAILED,
      params: { detail: res.detail, logDir },
      code: "BACKEND_UNAVAILABLE",
    };
  }
  const detail = !res.healthy
    ? tr(RELEASE_I18N_KEYS.UPGRADE_REASON_HEALTH_CHECK_FAILED)
    : tr(RELEASE_I18N_KEYS.UPGRADE_VERIFY_REASON_HEALTH_MISMATCH, {
        expectedVersion: res.expectedVersion ?? "any",
        expectedBuildId: res.expectedBuildId ?? "any",
        actualVersion: res.actualVersion ?? "none",
        actualBuildId: res.actualBuildId ?? "none",
      });
  return {
    detailKey: RELEASE_I18N_KEYS.ROLLBACK_HEALTH_VERIFY_FAILED,
    params: { detail, logDir },
    code: "BACKEND_UNAVAILABLE",
  };
}
