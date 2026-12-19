export interface TailscaleServeMountTarget {
  readonly httpsPort: string;
  readonly mountPath: string;
  readonly proxyUrl: string;
  readonly offArgs: readonly string[];
}

export type ParseTailscaleServeTargetsResult =
  | { readonly ok: true; readonly targets: readonly TailscaleServeMountTarget[] }
  | { readonly ok: false; readonly reason: string };

const PORT_DIGITS_RE = /^[1-9][0-9]{0,4}$/u;

function extractHostPort(hostPort: string): string | null {
  const colonIdx = hostPort.lastIndexOf(":");
  if (colonIdx <= 0 || colonIdx === hostPort.length - 1) return null;
  const port = hostPort.slice(colonIdx + 1);
  if (!PORT_DIGITS_RE.test(port)) return null;
  const num = Number.parseInt(port, 10);
  return num >= 1 && num <= 65535 ? port : null;
}

function isExactLocalOrcaProxy(proxyRaw: string, orcaPort: number): boolean {
  const trimmed = proxyRaw.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    const allowedProto =
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "https+insecure:";
    if (!allowedProto) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") return false;
    const defaultPort = parsed.protocol === "http:" ? 80 : 443;
    const parsedPort = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : defaultPort;
    return parsedPort === orcaPort;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

export function buildTailscaleServeOffArgs(httpsPort: string, mountPath: string): readonly string[] {
  const trimmed = mountPath.trim();
  const normalizedPath = trimmed.length > 0 ? trimmed : "/";
  if (normalizedPath === "/") {
    return ["serve", `--https=${httpsPort}`, "off"];
  }
  return ["serve", `--https=${httpsPort}`, `--set-path=${normalizedPath}`, "off"];
}

function addHostPortMatchingHandlers(
  found: Map<string, TailscaleServeMountTarget>,
  httpsPort: string,
  handlers: Readonly<Record<string, { readonly Proxy?: string | undefined }>>,
  orcaPort: number,
): void {
  for (const [rawMountPath, handlerVal] of Object.entries(handlers)) {
    const proxyVal = handlerVal.Proxy;
    if (proxyVal === undefined || !isExactLocalOrcaProxy(proxyVal, orcaPort)) continue;
    const trimmedPath = rawMountPath.trim();
    const mountPath = trimmedPath.length > 0 ? trimmedPath : "/";
    const key = `${httpsPort}\0${mountPath}`;
    if (!found.has(key)) {
      found.set(key, {
        httpsPort,
        mountPath,
        proxyUrl: proxyVal.trim(),
        offArgs: buildTailscaleServeOffArgs(httpsPort, mountPath),
      });
    }
  }
}

function compareMountTargets(a: TailscaleServeMountTarget, b: TailscaleServeMountTarget): number {
  const portDiff = Number.parseInt(a.httpsPort, 10) - Number.parseInt(b.httpsPort, 10);
  if (portDiff !== 0) return portDiff;
  if (a.mountPath === b.mountPath) return 0;
  return a.mountPath < b.mountPath ? -1 : 1;
}

function collectServeMountTargets(
  web: Readonly<Record<string, { readonly Handlers?: Readonly<Record<string, { readonly Proxy?: string | undefined }>> | null | undefined }>>,
  orcaPort: number,
): readonly TailscaleServeMountTarget[] {
  const found = new Map<string, TailscaleServeMountTarget>();
  for (const [hostPort, webConfig] of Object.entries(web)) {
    const httpsPort = extractHostPort(hostPort);
    if (httpsPort === null) continue;
    addHostPortMatchingHandlers(found, httpsPort, webConfig.Handlers ?? {}, orcaPort);
  }
  return [...found.values()].sort(compareMountTargets);
}

/**
 * Parses `tailscale serve status --json` and selects ONLY Web handlers
 * forwarding to `127.0.0.1:<orcaPort>` or `localhost:<orcaPort>`.
 * Never generates `tailscale serve reset`.
 */
export async function parseTailscaleServeTargetsForPort(
  serveStatusJson: string,
  orcaPort: number,
): Promise<ParseTailscaleServeTargetsResult> {
  if (!Number.isInteger(orcaPort) || orcaPort < 1 || orcaPort > 65535) {
    return { ok: false, reason: `Invalid backend port: ${String(orcaPort)}` };
  }
  const { TailscaleServeStatusSchema, parseJson } = await import("@orca-board/contract");
  try {
    const doc = parseJson(serveStatusJson, TailscaleServeStatusSchema);
    const targets = doc.Web !== undefined && doc.Web !== null ? collectServeMountTargets(doc.Web, orcaPort) : [];
    return { ok: true, targets };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Invalid tailscale serve JSON: ${detail}` };
  }
}

export async function teardownMatchingTailscaleServeTargets(params: {
  readonly serveStatusJson: string;
  readonly orcaPort: number;
  readonly tailscaleBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runOffCommand: (
    bin: string,
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<boolean>;
}): Promise<
  | { readonly ok: true; readonly failedCommands: readonly string[] }
  | { readonly ok: false; readonly reason: string }
> {
  const parsed = await parseTailscaleServeTargetsForPort(params.serveStatusJson, params.orcaPort);
  if (!parsed.ok) return parsed;
  if (parsed.targets.length === 0) return { ok: true, failedCommands: [] };
  const { resolveTailscaleCommand } = await import("../paths/tailscale-bin.ts");
  const resolvedTs = resolveTailscaleCommand({ bin: params.tailscaleBin, env: params.env });
  const failedCommands: string[] = [];
  for (const target of parsed.targets) {
    const succeeded = await params.runOffCommand(resolvedTs.bin, target.offArgs, resolvedTs.env);
    if (!succeeded) {
      failedCommands.push(`tailscale ${target.offArgs.join(" ")}`);
    }
  }
  return { ok: true, failedCommands };
}
