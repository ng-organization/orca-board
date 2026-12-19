import { parseArgs } from "node:util";

export interface ParsedUpgradeCliFlags {
  readonly archive?: string;
  readonly manifest?: string;
  readonly signature?: string;
  readonly fromCheckout?: string;
  readonly rollback: boolean;
  readonly resume: boolean;
  readonly yes: boolean;
  readonly json: boolean;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly timeoutMs?: number;
}

export type ParseUpgradeFlagsOutcome =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly data: ParsedUpgradeCliFlags }
  | { readonly ok: false; readonly field: "args" | "timeout-ms"; readonly detail: string };

export function parseUpgradeCliFlags(args: readonly string[]): ParseUpgradeFlagsOutcome {
  try {
    const p = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" },
        archive: { type: "string" },
        manifest: { type: "string" },
        signature: { type: "string" },
        "from-checkout": { type: "string" },
        rollback: { type: "boolean" },
        resume: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        json: { type: "boolean" },
        "orca-home": { type: "string" },
        port: { type: "string" },
        "timeout-ms": { type: "string" },
      },
    });
    if (p.values.help === true) {
      return { ok: true, help: true };
    }
    const rawTimeout = p.values["timeout-ms"];
    const timeoutMs = rawTimeout !== undefined ? Number.parseInt(rawTimeout.trim(), 10) : undefined;
    if (
      rawTimeout !== undefined &&
      (!/^\d+$/u.test(rawTimeout.trim()) || (timeoutMs ?? 0) < 500 || (timeoutMs ?? 0) > 120_000)
    ) {
      return { ok: false, field: "timeout-ms", detail: "invalid_timeout" };
    }
    return {
      ok: true,
      help: false,
      data: {
        rollback: p.values.rollback === true,
        resume: p.values.resume === true,
        yes: p.values.yes === true,
        json: p.values.json === true,
        ...(p.values.archive !== undefined ? { archive: p.values.archive } : {}),
        ...(p.values.manifest !== undefined ? { manifest: p.values.manifest } : {}),
        ...(p.values.signature !== undefined ? { signature: p.values.signature } : {}),
        ...(p.values["from-checkout"] !== undefined
          ? { fromCheckout: p.values["from-checkout"] }
          : {}),
        ...(p.values["orca-home"] !== undefined ? { orcaHomeOverride: p.values["orca-home"] } : {}),
        ...(p.values.port !== undefined ? { portOverride: p.values.port } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    };
  } catch (err: unknown) {
    return { ok: false, field: "args", detail: err instanceof Error ? err.message : "parse_error" };
  }
}

export function validateUpgradeModeSelection(
  args: ParsedUpgradeCliFlags,
): "ok" | "missing_source" | "conflicting_or_incomplete" {
  const hasRelease =
    args.archive !== undefined || args.manifest !== undefined || args.signature !== undefined;
  const modeCount = [args.rollback, args.resume, args.fromCheckout !== undefined, hasRelease].filter(
    Boolean,
  ).length;
  if (
    modeCount > 1 ||
    (hasRelease &&
      (args.archive === undefined || args.manifest === undefined || args.signature === undefined))
  ) {
    return "conflicting_or_incomplete";
  }
  return modeCount === 0 ? "missing_source" : "ok";
}

export type ResolvedUpgradeInvocation =
  | { readonly kind: "help" }
  | { readonly kind: "invalid_option"; readonly field: "args" | "timeout-ms"; readonly detail: string }
  | { readonly kind: "missing_source" }
  | {
      readonly kind: "ok";
      readonly args: ParsedUpgradeCliFlags;
      readonly portNum: number | undefined;
      readonly optHome: { readonly orcaHomeOverride?: string };
    };

export function resolveUpgradeInvocation(
  rawArgs: readonly string[],
  globalHelp: boolean,
  globalOrcaHome?: string,
): ResolvedUpgradeInvocation {
  const parsed = parseUpgradeCliFlags(rawArgs);
  if (!parsed.ok) return { kind: "invalid_option", field: parsed.field, detail: parsed.detail };
  if (parsed.help || globalHelp) return { kind: "help" };
  const orcaHomeOverride = parsed.data.orcaHomeOverride ?? globalOrcaHome;
  const args: ParsedUpgradeCliFlags = {
    ...parsed.data,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
  const modeState = validateUpgradeModeSelection(args);
  if (modeState === "conflicting_or_incomplete") {
    return { kind: "invalid_option", field: "args", detail: "conflicting_or_incomplete_upgrade_source" };
  }
  if (modeState === "missing_source") return { kind: "missing_source" };
  const portNum =
    args.portOverride !== undefined && /^\d+$/u.test(args.portOverride)
      ? Number.parseInt(args.portOverride, 10)
      : undefined;
  const optHome = orcaHomeOverride !== undefined ? { orcaHomeOverride } : {};
  return { kind: "ok", args, portNum, optHome };
}

export interface ParsedUninstallCliFlags {
  readonly purge: boolean;
  readonly yes: boolean;
  readonly json: boolean;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
}

export type ParseUninstallFlagsOutcome =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly data: ParsedUninstallCliFlags }
  | { readonly ok: false; readonly field: "args"; readonly detail: string };

export function parseUninstallCliFlags(args: readonly string[]): ParseUninstallFlagsOutcome {
  try {
    const p = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" },
        purge: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        json: { type: "boolean" },
        "orca-home": { type: "string" },
        port: { type: "string" },
      },
    });
    if (p.values.help === true) {
      return { ok: true, help: true };
    }
    return {
      ok: true,
      help: false,
      data: {
        purge: p.values.purge === true,
        yes: p.values.yes === true,
        json: p.values.json === true,
        ...(p.values["orca-home"] !== undefined ? { orcaHomeOverride: p.values["orca-home"] } : {}),
        ...(p.values.port !== undefined ? { portOverride: p.values.port } : {}),
      },
    };
  } catch (err: unknown) {
    return { ok: false, field: "args", detail: err instanceof Error ? err.message : "parse_error" };
  }
}
