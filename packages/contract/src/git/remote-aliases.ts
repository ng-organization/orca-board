import {
  RemoteRepoProjectIdSchema,
  type ProjectId,
  type RemoteRepoProjectId,
} from "../shared/identifiers.ts";
import {
  deriveRemoteProjectIdFromNormalized,
  normalizeGitRemoteUrl,
} from "../agents/remote-url.ts";

/**
 * Normalized, cycle-free, chain-flattened mapping from old remote URLs
 * (`<host[:port]>/<lowercase-path>`) to canonical target remote URLs.
 */
export type RemoteAliases = Readonly<Record<string, string>>;

export interface RemoteAliasIssue {
  readonly source: string;
  readonly key: string;
  readonly message: string;
  readonly hint: string;
}

export interface RemoteAliasLayer {
  readonly source: string;
  readonly entries: Readonly<Record<string, string>>;
}

export interface RemoteProjectAliasTarget {
  readonly id: RemoteRepoProjectId;
  readonly name: string;
}

export type ResolveRemoteAliasesResult =
  | {
      readonly ok: true;
      readonly aliases: RemoteAliases;
      readonly mergedRaw: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly issues: readonly RemoteAliasIssue[];
    };

interface AliasEdge {
  readonly source: string;
  readonly rawKey: string;
  readonly rawValue: string;
  readonly to: string;
}

const URL_HINT =
  "Use a valid git remote URL (HTTPS, HTTP, SSH, SCP-style, or git://) for both key and value.";
const CYCLE_HINT =
  "Remove or update entries in [projects.remote_aliases] so aliases do not form a self-loop or cycle.";

function validateLayerEntries(
  layer: RemoteAliasLayer,
  edges: Map<string, AliasEdge>,
  issues: RemoteAliasIssue[],
): void {
  const seenInLayer = new Map<string, AliasEdge>();
  for (const [rawKey, rawValue] of Object.entries(layer.entries)) {
    const normalizedFrom = normalizeGitRemoteUrl(rawKey);
    if (normalizedFrom === null) {
      issues.push({
        source: layer.source,
        key: rawKey,
        message: `Invalid source remote URL "${rawKey}"`,
        hint: URL_HINT,
      });
      continue;
    }
    const normalizedTo = normalizeGitRemoteUrl(rawValue);
    if (normalizedTo === null) {
      issues.push({
        source: layer.source,
        key: rawKey,
        message: `Invalid target remote URL "${rawValue}"`,
        hint: URL_HINT,
      });
      continue;
    }
    const prevInLayer = seenInLayer.get(normalizedFrom);
    if (prevInLayer !== undefined && prevInLayer.to !== normalizedTo) {
      issues.push({
        source: layer.source,
        key: rawKey,
        message: `Conflicting aliases for "${normalizedFrom}" ("${prevInLayer.to}" vs "${normalizedTo}")`,
        hint: "Keep only one target URL for each normalized source remote in the same config file.",
      });
      continue;
    }
    const edge: AliasEdge = {
      source: layer.source,
      rawKey,
      rawValue,
      to: normalizedTo,
    };
    seenInLayer.set(normalizedFrom, edge);
    edges.set(normalizedFrom, edge);
  }
}

export interface RemoteOriginIdentity {
  readonly id: RemoteRepoProjectId;
  readonly canonicalRemote: string;
  readonly aliasName: string | null;
}

function recordCycleIssue(params: {
  readonly path: readonly string[];
  readonly cycleStart: number;
  readonly current: string;
  readonly culpritEdge: AliasEdge;
  readonly reportedCycles: Set<string>;
  readonly issues: RemoteAliasIssue[];
}): void {
  const cycleNodes = params.path.slice(params.cycleStart);
  const signature = [...cycleNodes].sort().join("|");
  if (params.reportedCycles.has(signature)) return;
  params.reportedCycles.add(signature);
  const display = [...cycleNodes, params.current].join(" -> ");
  params.issues.push({
    source: params.culpritEdge.source,
    key: params.culpritEdge.rawKey,
    message: `Circular remote alias mapping detected: ${display}`,
    hint: CYCLE_HINT,
  });
}

function walkAliasChain(
  start: string,
  startEdge: AliasEdge,
  edges: ReadonlyMap<string, AliasEdge>,
  reportedCycles: Set<string>,
  issues: RemoteAliasIssue[],
): string | null {
  const path: string[] = [start];
  const pathIndex = new Map<string, number>([[start, 0]]);
  let current = startEdge.to;
  let culpritEdge = startEdge;

  for (;;) {
    const cycleStart = pathIndex.get(current);
    if (cycleStart !== undefined) {
      recordCycleIssue({ path, cycleStart, current, culpritEdge, reportedCycles, issues });
      return null;
    }
    const nextEdge = edges.get(current);
    if (nextEdge === undefined) {
      return current;
    }
    pathIndex.set(current, path.length);
    path.push(current);
    culpritEdge = nextEdge;
    current = nextEdge.to;
  }
}

function flattenAndDetectCycles(
  edges: ReadonlyMap<string, AliasEdge>,
  issues: RemoteAliasIssue[],
): Record<string, string> {
  const resolved: Record<string, string> = {};
  const reportedCycles = new Set<string>();

  for (const [start, startEdge] of edges.entries()) {
    const target = walkAliasChain(start, startEdge, edges, reportedCycles, issues);
    if (target !== null) {
      resolved[start] = target;
    }
  }
  return resolved;
}

/**
 * Merges ordered `[projects.remote_aliases]` layers (later layers override
 * earlier entries with the same normalized source URL), validates URL syntax,
 * rejects self-loops and multi-step cycles, and flattens acyclic chains
 * (`A -> B -> C` becomes `A -> C`, `B -> C`).
 */
export function mergeAndResolveRemoteAliases(
  layers: readonly RemoteAliasLayer[],
): ResolveRemoteAliasesResult {
  const edges = new Map<string, AliasEdge>();
  const issues: RemoteAliasIssue[] = [];

  for (const layer of layers) {
    validateLayerEntries(layer, edges, issues);
  }
  const aliases = flattenAndDetectCycles(edges, issues);
  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const mergedRaw: Record<string, string> = {};
  for (const edge of edges.values()) {
    mergedRaw[edge.rawKey] = edge.rawValue;
  }
  return { ok: true, aliases, mergedRaw };
}

/**
 * Validates and flattens a single `[projects.remote_aliases]` mapping table.
 */
export function resolveRemoteAliases(
  entries: Readonly<Record<string, string>>,
  source = "config",
): ResolveRemoteAliasesResult {
  return mergeAndResolveRemoteAliases([{ source, entries }]);
}

/**
 * Resolves a normalized remote URL through a flattened `RemoteAliases` table,
 * returning the canonical normalized remote URL.
 */
export function resolveCanonicalNormalizedRemote(
  normalizedRemote: string,
  aliases: RemoteAliases | undefined,
): string {
  return aliases?.[normalizedRemote] ?? normalizedRemote;
}

/**
 * Extracts the last path segment (repository name) from a normalized remote URL.
 */
export function extractNormalizedRemoteName(normalizedRemote: string): string {
  const slashIdx = normalizedRemote.lastIndexOf("/");
  return (slashIdx === -1 ? normalizedRemote : normalizedRemote.slice(slashIdx + 1)).slice(0, 200);
}

/**
 * Resolves a raw git `origin` URL through optional `RemoteAliases`.
 * Returns `null` when the URL is not a valid remote URL. `aliasName` is set
 * only when an alias redirected the URL; otherwise callers may keep the raw
 * URL's display casing.
 */
export function resolveRemoteOriginIdentity(
  rawOriginUrl: string,
  aliases: RemoteAliases | undefined,
): RemoteOriginIdentity | null {
  const normalized = normalizeGitRemoteUrl(rawOriginUrl);
  if (normalized === null) {
    return null;
  }
  const canonicalRemote = resolveCanonicalNormalizedRemote(normalized, aliases);
  return {
    id: deriveRemoteProjectIdFromNormalized(canonicalRemote),
    canonicalRemote,
    aliasName:
      canonicalRemote === normalized
        ? null
        : extractNormalizedRemoteName(canonicalRemote),
  };
}

/**
 * Builds a lookup from old `RemoteRepoProjectId` to canonical target project
 * ID and repository name, used when restoring persisted records from SQLite.
 */
export function buildRemoteProjectAliasTargets(
  aliases: RemoteAliases | undefined,
): ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget> {
  const targets = new Map<RemoteRepoProjectId, RemoteProjectAliasTarget>();
  if (aliases === undefined) {
    return targets;
  }
  for (const [fromNormalized, toNormalized] of Object.entries(aliases)) {
    const fromId = deriveRemoteProjectIdFromNormalized(fromNormalized);
    const toId = deriveRemoteProjectIdFromNormalized(toNormalized);
    targets.set(fromId, {
      id: toId,
      name: extractNormalizedRemoteName(toNormalized),
    });
  }
  return targets;
}

/**
 * Resolves a persisted `repo:...` project ID (and optional display name)
 * through `remoteProjectAliases`. Non-remote IDs, null IDs, and unaliased IDs
 * pass through unchanged.
 */
export function resolveRemoteProjectAlias(
  projectId: ProjectId | null,
  projectName: string | null,
  remoteProjectAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>,
): { readonly projectId: ProjectId | null; readonly projectName: string | null } {
  if (projectId === null || !projectId.startsWith("repo:")) {
    return { projectId, projectName };
  }
  const parsed = RemoteRepoProjectIdSchema.safeParse(projectId);
  const target = parsed.success ? remoteProjectAliases?.get(parsed.data) : undefined;
  if (target === undefined) {
    return { projectId, projectName };
  }
  return { projectId: target.id, projectName: target.name };
}
