import { execFile } from "node:child_process";
import {
  ReportWorkGroupInputSchema,
  type ReportWorkGroupInput,
} from "@orca-board/contract";
import { validateProcedureInput } from "../api-definition/arg-input.ts";
import { invalidOptionFailure } from "../api-definition/arg-router.ts";
import {
  callContractProcedure,
  type OrcaClientOptions,
  type RpcCallResult,
} from "../shared/client.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

const HC_LABEL_TIMEOUT_MS = 10_000;
const HC_LABEL_MAX_BUFFER_BYTES = 1024 * 1024;
const WHITESPACE_PATTERN = /\s/u;

interface LabelCommandOutcome {
  readonly ok: boolean;
  readonly notFound?: boolean;
  readonly detail?: string;
}

export type LocalReportLabelRunner = (params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}) => Promise<LabelCommandOutcome>;

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  for (const [key, value] of Object.entries(err)) {
    if (key === "code" && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function defaultLocalReportLabelRunner(params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<LabelCommandOutcome> {
  return new Promise((resolvePromise) => {
    execFile(
      params.bin,
      [...params.args],
      {
        env: { ...params.env },
        timeout: HC_LABEL_TIMEOUT_MS,
        maxBuffer: HC_LABEL_MAX_BUFFER_BYTES,
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolvePromise({ ok: true });
          return;
        }
        if (extractErrorCode(err) === "ENOENT") {
          resolvePromise({ ok: false, notFound: true });
          return;
        }
        const trimmedStderr = stderr.trim();
        const trimmedStdout = stdout.trim();
        const detail =
          trimmedStderr.length > 0
            ? trimmedStderr
            : trimmedStdout.length > 0
              ? trimmedStdout
              : err.message;
        resolvePromise({ ok: false, detail });
      },
    );
  });
}

export function isValidHttpExternalLink(raw: string): boolean {
  if (raw.length === 0 || WHITESPACE_PATTERN.test(raw)) {
    return false;
  }
  const parsed = URL.parse(raw);
  if (parsed === null) {
    return false;
  }
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.hostname.length > 0
  );
}

function checkNonBlankFields(
  fields: readonly (readonly [string, string])[],
  translator?: CliTranslator,
): CliFailure | null {
  for (const [field, value] of fields) {
    if (value.trim().length === 0) {
      return invalidOptionFailure(field, "must_not_be_blank", translator);
    }
  }
  return null;
}

function validateReportPayload(
  report: ReportWorkGroupInput["report"],
  translator?: CliTranslator,
): CliFailure | null {
  if (report.kind === "done") {
    const textError = checkNonBlankFields(
      [
        ["report.summary", report.summary],
        ["report.evidence", report.evidence],
      ],
      translator,
    );
    if (textError !== null) return textError;
    for (let i = 0; i < report.links.length; i += 1) {
      if (!isValidHttpExternalLink(report.links[i] ?? "")) {
        return invalidOptionFailure(
          `report.links.${String(i)}`,
          "invalid_http_url",
          translator,
        );
      }
    }
    return null;
  }
  if (report.kind === "decide") {
    return checkNonBlankFields(
      [
        ["report.question", report.question],
        ["report.recommendation", report.recommendation],
        ["report.reason", report.reason],
        ...report.options.map(
          (opt, i) => [`report.options.${String(i)}`, opt] as const,
        ),
      ],
      translator,
    );
  }
  return checkNonBlankFields(
    [
      ["report.where", report.where],
      ["report.tried", report.tried],
      ["report.needs", report.needs],
    ],
    translator,
  );
}

export function validateWorkGroupReportInput(
  rawInput: unknown,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly data: ReportWorkGroupInput }
  | { readonly ok: false; readonly failure: CliFailure } {
  const parsed = validateProcedureInput(
    ReportWorkGroupInputSchema,
    rawInput,
    translator,
  );
  if (!parsed.ok) {
    return parsed;
  }
  const payloadFailure = validateReportPayload(parsed.data.report, translator);
  return payloadFailure !== null
    ? { ok: false, failure: payloadFailure }
    : { ok: true, data: parsed.data };
}

export function buildLocalReportLabelArgs(
  terminalId: string,
  input: ReportWorkGroupInput,
): readonly string[] {
  const args = [
    "label",
    terminalId,
    `orca.report=${input.report.kind}`,
    `orca.report.seq=${String(input.seq)}`,
  ];
  if (input.report.kind === "done" && input.report.links.length > 0) {
    const firstLink = input.report.links[0];
    if (firstLink !== undefined) {
      args.push(`orca.report.ref=${firstLink}`);
    }
  }
  return args;
}

export async function applyLocalReportLabels(params: {
  readonly input: ReportWorkGroupInput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly labelRunner?: LocalReportLabelRunner;
  readonly translator?: CliTranslator;
}): Promise<
  | { readonly ok: true; readonly labeled: boolean }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const terminalId = params.env["HC_TERMINAL_ID"]?.trim() ?? "";
  if (terminalId.length === 0) {
    return { ok: true, labeled: false };
  }
  const rawBin = params.env["ORCA_HC_BIN"]?.trim() ?? "";
  const hcBin = rawBin.length > 0 ? rawBin : "hc";
  const runner = params.labelRunner ?? defaultLocalReportLabelRunner;
  const outcome = await runner({
    bin: hcBin,
    args: buildLocalReportLabelArgs(terminalId, params.input),
    env: params.env,
  });
  if (outcome.ok) {
    return { ok: true, labeled: true };
  }
  if (outcome.notFound === true) {
    return { ok: true, labeled: false };
  }
  return {
    ok: false,
    failure: buildCliFailure({
      code: "BACKEND_UNAVAILABLE",
      params: { detail: outcome.detail ?? "hc_label_failed" },
      retryable: true,
      aiHint: "retry_with_backoff",
      detailKey: CLI_DETAIL_I18N_KEYS.REPORT_LABEL_FAILED,
      ...(params.translator !== undefined ? { translator: params.translator } : {}),
    }),
  };
}

function attachLabelPreservedFailure(
  failure: CliFailure,
  input: ReportWorkGroupInput,
  endpoint: string,
  translator?: CliTranslator,
): CliFailure {
  const orig = failure.envelope.error;
  return buildCliFailure({
    code: orig.code,
    params: {
      ...orig.params,
      kind: input.report.kind,
      seq: input.seq,
      endpoint,
    },
    retryable: orig.retryable,
    aiHint: orig.aiHint,
    detailKey: CLI_DETAIL_I18N_KEYS.REPORT_LABEL_PRESERVED,
    ...(translator !== undefined ? { translator } : {}),
  });
}

export interface ExecuteWorkGroupReportOptions extends OrcaClientOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly rawInput: unknown;
  readonly labelRunner?: LocalReportLabelRunner;
}

export async function executeWorkGroupReportCommand(
  options: ExecuteWorkGroupReportOptions,
): Promise<RpcCallResult<unknown>> {
  const validated = validateWorkGroupReportInput(
    options.rawInput,
    options.translator,
  );
  if (!validated.ok) {
    return validated;
  }
  const labelResult = await applyLocalReportLabels({
    input: validated.data,
    env: options.env,
    ...(options.labelRunner !== undefined
      ? { labelRunner: options.labelRunner }
      : {}),
    ...(options.translator !== undefined
      ? { translator: options.translator }
      : {}),
  });
  if (!labelResult.ok) {
    return labelResult;
  }
  const rpcResult = await callContractProcedure(
    options,
    ["workGroups", "report"],
    validated.data,
  );
  if (!rpcResult.ok && labelResult.labeled) {
    const endpoint = `${options.apiBaseUrl}/work-groups/${encodeURIComponent(validated.data.groupId)}/report`;
    return {
      ok: false,
      failure: attachLabelPreservedFailure(
        rpcResult.failure,
        validated.data,
        endpoint,
        options.translator,
      ),
    };
  }
  return rpcResult;
}
