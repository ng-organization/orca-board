import { spawn } from "node:child_process";
import {
  CreatePairingOutputSchema,
  type AnyContractRouter,
  type BearerToken,
} from "@orca-board/contract";
import {
  formatBuiltinCommandHelp,
  parseStrictStringFlags,
} from "../api-definition/arg-router.ts";
import { callParsedContractProcedure, type CliFetchFn } from "../shared/client.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { ORCA_NO_BROWSER_ENV } from "@orca-board/host-runtime";
import { readNonEmptyEnv } from "../shared/paths.ts";

export interface BrowserOpenOutcome {
  readonly opened: boolean;
  readonly reason?: string;
}

const BROWSER_DISABLED_REASON = "browser_disabled";

const TRUTHY_ENV_VALUES: ReadonlySet<string> = new Set(["1", "true"]);

/** Whether `ORCA_NO_BROWSER` asks `orca open` to print the link without launching a desktop browser. */
function isBrowserDisabled(env: Readonly<Record<string, string | undefined>> | undefined): boolean {
  const raw = env?.[ORCA_NO_BROWSER_ENV];
  return raw !== undefined && TRUTHY_ENV_VALUES.has(raw.trim().toLowerCase());
}

export type BrowserOpener = (url: string) => Promise<BrowserOpenOutcome>;

export interface OpenCommandOutput {
  readonly url: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly opened: boolean;
  readonly warningKey?: typeof CLI_DETAIL_I18N_KEYS.BROWSER_OPEN_FAILED;
  readonly noticeKey?: typeof CLI_DETAIL_I18N_KEYS.OPEN_TAILSCALE_FALLBACK_NOTICE;
  readonly notice?: string;
}

export type OpenCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export function parseOpenCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): OpenCommandArgsResult {
  const parsed = parseStrictStringFlags(args, ["url", "orca-home"], translator);
  if (!parsed.ok || parsed.help) {
    return parsed;
  }
  const urlOverride = parsed.values["url"];
  const orcaHomeOverride = parsed.values["orca-home"];
  return {
    ok: true,
    help: false,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function formatOpenHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "open",
    CLI_DETAIL_I18N_KEYS.COMMAND_OPEN_SUMMARY,
    [
      `  --url <url>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export function buildBoardOpenUrl(baseUrl: string, oneTimeCode: string): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${normalizedBase}/#code=${encodeURIComponent(oneTimeCode)}`;
}

export function resolveBrowserCommand(
  platform: NodeJS.Platform,
  url: string,
): { readonly command: string; readonly args: readonly string[] } {
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }
  return { command: "xdg-open", args: [url] };
}

export function createDefaultBrowserOpener(
  platform: NodeJS.Platform = process.platform,
): BrowserOpener {
  return (url: string) =>
    new Promise<BrowserOpenOutcome>((resolvePromise) => {
      const spec = resolveBrowserCommand(platform, url);
      const child = spawn(spec.command, [...spec.args], {
        stdio: "ignore",
        detached: true,
      });
      child.once("error", (err: Error) => {
        resolvePromise({ opened: false, reason: err.message });
      });
      child.once("spawn", () => {
        child.unref();
        resolvePromise({ opened: true });
      });
    });
}

export interface ExecuteOpenCommandOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly router: AnyContractRouter;
  readonly baseUrl: string;
  readonly explicitUrl?: boolean;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion?: string;
  readonly fetchImpl?: CliFetchFn;
  readonly openBrowser: BrowserOpener;
  readonly translator?: CliTranslator;
}

function resolveOpenTargetBase(
  options: ExecuteOpenCommandOptions,
  boardUrl: string | null,
): {
  readonly targetBaseUrl: string;
  readonly noticeFields: Pick<OpenCommandOutput, "noticeKey" | "notice">;
} {
  const hasExplicitUrl =
    options.explicitUrl ??
    (options.env !== undefined && readNonEmptyEnv(options.env, "ORCA_URL") !== undefined);
  if (hasExplicitUrl) {
    return { targetBaseUrl: options.baseUrl, noticeFields: {} };
  }
  if (boardUrl !== null) {
    return { targetBaseUrl: boardUrl, noticeFields: {} };
  }
  const translate = options.translator ?? defaultCliTranslator;
  const noticeKey = CLI_DETAIL_I18N_KEYS.OPEN_TAILSCALE_FALLBACK_NOTICE;
  return {
    targetBaseUrl: options.baseUrl,
    noticeFields: { noticeKey, notice: translate(noticeKey) },
  };
}

export async function executeOpenCommand(
  options: ExecuteOpenCommandOptions,
): Promise<
  | { readonly ok: true; readonly output: OpenCommandOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const rpcOptions = {
    router: options.router,
    apiBaseUrl: options.apiBaseUrl,
    token: options.token,
    ...(options.contractVersion !== undefined
      ? { contractVersion: options.contractVersion }
      : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.translator !== undefined ? { translator: options.translator } : {}),
  };
  const rpcResult = await callParsedContractProcedure(
    rpcOptions,
    ["pairing", "create"],
    {},
    CreatePairingOutputSchema,
  );
  if (!rpcResult.ok) {
    return rpcResult;
  }

  const { targetBaseUrl, noticeFields } = resolveOpenTargetBase(options, rpcResult.data.boardUrl);
  const url = buildBoardOpenUrl(targetBaseUrl, rpcResult.data.code);
  const browserOutcome: BrowserOpenOutcome = isBrowserDisabled(options.env)
    ? { opened: false, reason: BROWSER_DISABLED_REASON }
    : await options.openBrowser(url);
  return {
    ok: true,
    output: {
      url,
      expiresAt: rpcResult.data.expiresAt,
      ttlSeconds: rpcResult.data.ttlSeconds,
      opened: browserOutcome.opened,
      ...(!browserOutcome.opened && browserOutcome.reason !== BROWSER_DISABLED_REASON
        ? { warningKey: CLI_DETAIL_I18N_KEYS.BROWSER_OPEN_FAILED }
        : {}),
      ...noticeFields,
    },
  };
}
