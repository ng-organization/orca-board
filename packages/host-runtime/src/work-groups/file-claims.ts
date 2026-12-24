/**
 * 两张单要改的文件撞不撞：文件清单的写法和检查、能不能占上、谁在等谁绕成圈。
 * 只算不读，不碰文件系统和进程。设计见 ADR 0040「同一个文件同一时间只许一个 AI 改」。
 */

export type RejectedPathReason = "empty" | "absolute" | "parent" | "wildcard";

export type ClaimPathsResult =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly rejected: readonly { readonly path: string; readonly reason: RejectedPathReason }[] };

export type ClaimWidthResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly fileCount: number;
      readonly maxFiles: number;
      readonly folders: readonly { readonly path: string; readonly fileCount: number }[];
    };

export interface FileClaimTicket {
  readonly issueNumber: number;
  /** 已经占着的；null 是还没占过。 */
  readonly holds: readonly string[] | null;
  readonly wants: readonly string[];
  readonly machineCodes: readonly string[];
  readonly openDependencies: readonly number[];
  /** 接在谁后面，只列还没合入的。 */
  readonly after: readonly number[];
  readonly jumpsQueue: boolean;
  /** 会改文件的请求交了没有。 */
  readonly requested: boolean;
}

export interface TicketChanges {
  readonly issueNumber: number | null;
  readonly machineCode: string;
  readonly worktreePath: string;
  readonly paths: readonly string[];
}

export interface FileClaimState {
  /** 从前到后就是排队的先后。 */
  readonly tickets: readonly FileClaimTicket[];
  readonly changes: readonly TicketChanges[];
  readonly unreachable: readonly { readonly machineCode: string; readonly reason: string }[];
  readonly generatedFiles: readonly string[];
}

export type FileClaimBlocker =
  | { readonly kind: "claimed" | "reserved"; readonly issueNumber: number; readonly path: string }
  | {
      readonly kind: "changed";
      readonly issueNumber: number | null;
      readonly machineCode: string;
      readonly worktreePath: string;
      readonly path: string;
    };

export type FileClaimVerdict =
  | { readonly state: "pass" }
  | { readonly state: "wait"; readonly blockers: readonly FileClaimBlocker[] }
  | { readonly state: "unknown"; readonly machines: readonly { readonly machineCode: string; readonly reason: string }[] };

export interface WaitEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: "file" | "dependency" | "reserved" | "after";
  readonly path: string | null;
}

/** path 是统一过写法的原样；key 抹掉大小写和 Unicode 写法的差别，只拿来比。 */
interface ClaimPath {
  readonly path: string;
  readonly key: string;
}

/** 去掉 "./"、多余的和结尾的 "/" 以后的各层名字。 */
function segmentsOf(raw: string): readonly string[] {
  return raw.split("/").filter((segment) => segment !== "" && segment !== ".");
}

function toClaimPath(raw: string): ClaimPath {
  const path = segmentsOf(raw).join("/");
  return { path, key: path.toLowerCase().normalize("NFC") };
}

/** 自己和每一层上级文件夹。 */
function selfAndParents(key: string): readonly string[] {
  const parents = [...key.matchAll(/\//gu)].map((slash) => key.slice(0, slash.index));
  return [...parents, key];
}

function isCovered(key: string, keys: ReadonlySet<string>): boolean {
  return selfAndParents(key).some((prefix) => keys.has(prefix));
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** 只认 `*`、`?` 和带逗号的 `{a,b}`：方括号是真有的文件名。 */
const WILDCARD = /[*?]|\{[^{}]*,[^{}]*\}/u;

function rejectionOf(raw: string): RejectedPathReason | null {
  if (raw.startsWith("/")) return "absolute";
  const segments = segmentsOf(raw);
  if (segments.includes("..")) return "parent";
  if (WILDCARD.test(raw)) return "wildcard";
  return segments.length === 0 ? "empty" : null;
}

export function normalizeClaimPaths(raw: readonly string[]): ClaimPathsResult {
  const rejected = raw.flatMap((path) => {
    const reason = rejectionOf(path);
    return reason === null ? [] : [{ path, reason }];
  });
  if (rejected.length > 0) return { ok: false, rejected };
  const paths = new Set(raw.map((path) => toClaimPath(path).path));
  return { ok: true, paths: [...paths].sort(compareText) };
}

export function claimPathsOverlap(a: string, b: string): boolean {
  const first = toClaimPath(a).key;
  const second = toClaimPath(b).key;
  return isCovered(first, new Set([second])) || isCovered(second, new Set([first]));
}

/** existingFiles：最新主干上的全部文件。只数文件夹里面的，几个文件夹重叠的总数只算一次。 */
export function checkClaimWidth(paths: readonly string[], existingFiles: readonly string[], maxFiles: number): ClaimWidthResult {
  const folders = new Map(paths.map(toClaimPath).map(({ path, key }) => [key, { path, fileCount: 0 }]));
  let fileCount = 0;
  for (const file of existingFiles) {
    const parents = selfAndParents(toClaimPath(file).key).slice(0, -1);
    const inside = parents.flatMap((parent) => folders.get(parent) ?? []);
    for (const folder of inside) folder.fileCount += 1;
    if (inside.length > 0) fileCount += 1;
  }
  if (fileCount <= maxFiles) return { ok: true };
  return { ok: false, fileCount, maxFiles, folders: [...folders.values()].filter((folder) => folder.fileCount > 0) };
}

export function findMissingGeneratedFiles(generatedFiles: readonly string[], existingFiles: readonly string[]): readonly string[] {
  const present = new Set(existingFiles.flatMap((file) => selfAndParents(toClaimPath(file).key)));
  return generatedFiles.filter((generated) => !present.has(toClaimPath(generated).key));
}

/** 一处别人拿着的文件；position 是它的单在队里第几个，只有预留用得到。 */
interface Occupied {
  readonly blocker: FileClaimBlocker;
  readonly key: string;
  readonly position: number;
}

/** 按路径查：exact 是正好这条，below 是它里面的。 */
interface ClaimIndex {
  readonly exact: Map<string, Occupied[]>;
  readonly below: Map<string, Occupied[]>;
  readonly generated: ReadonlySet<string>;
}

/** 去掉程序生成的文件，它们不用占、也不算撞。 */
function handWritten(paths: readonly string[], generated: ReadonlySet<string>): readonly ClaimPath[] {
  return paths.map(toClaimPath).filter(({ key }) => !isCovered(key, generated));
}

function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function addOccupied(index: ClaimIndex, key: string, occupied: Occupied): void {
  append(index.exact, key, occupied);
  for (const parent of selfAndParents(key).slice(0, -1)) append(index.below, parent, occupied);
}

function addTicket(index: ClaimIndex, ticket: FileClaimTicket, position: number): void {
  const { issueNumber, holds } = ticket;
  for (const { path, key } of handWritten(holds ?? [], index.generated)) {
    addOccupied(index, key, { blocker: { kind: "claimed", issueNumber, path }, key, position });
  }
  const reserves = holds === null && ticket.jumpsQueue && ticket.requested && ticket.openDependencies.length === 0;
  if (!reserves) return;
  for (const { path, key } of handWritten(ticket.wants, index.generated)) {
    addOccupied(index, key, { blocker: { kind: "reserved", issueNumber, path }, key, position });
  }
}

/** 同一张单占着的里面已经有的改动，只按占着报，不再报一遍「改过」。 */
function addChanges(index: ClaimIndex, change: TicketChanges, held: ReadonlySet<string>): void {
  const { issueNumber, machineCode, worktreePath } = change;
  for (const { path, key } of handWritten(change.paths, index.generated)) {
    if (isCovered(key, held)) continue;
    const blocker: FileClaimBlocker = { kind: "changed", issueNumber, machineCode, worktreePath, path };
    addOccupied(index, key, { blocker, key, position: -1 });
  }
}

function buildIndex(state: FileClaimState): ClaimIndex {
  const generated = new Set(state.generatedFiles.map((path) => toClaimPath(path).key));
  const index: ClaimIndex = { exact: new Map(), below: new Map(), generated };
  const held = new Map<number | null, ReadonlySet<string>>();
  for (const [position, ticket] of state.tickets.entries()) {
    addTicket(index, ticket, position);
    held.set(ticket.issueNumber, new Set((ticket.holds ?? []).map((path) => toClaimPath(path).key)));
  }
  for (const change of state.changes) addChanges(index, change, held.get(change.issueNumber) ?? new Set());
  return index;
}

/** 跟 want 撞的每一处。 */
function overlapping(index: ClaimIndex, key: string): readonly Occupied[] {
  const same = selfAndParents(key).flatMap((prefix) => index.exact.get(prefix) ?? []);
  return [...same, ...(index.below.get(key) ?? [])];
}

/** 一处撞车：key 是报出来那条路径的比对写法。 */
interface Hit {
  readonly blocker: FileClaimBlocker;
  readonly key: string;
}

/** 几个比法依次看，第一个分出先后的算数。 */
function firstDifference(...orders: readonly number[]): number {
  return orders.find((order) => order !== 0) ?? 0;
}

/** 没单号的排最后。 */
function compareHits(a: Hit, b: Hit): number {
  const first = a.blocker.issueNumber ?? Number.MAX_SAFE_INTEGER;
  const second = b.blocker.issueNumber ?? Number.MAX_SAFE_INTEGER;
  return firstDifference(first - second, compareText(a.blocker.path, b.blocker.path), compareText(identityOf(a), identityOf(b)));
}

function identityOf({ blocker, key }: Hit): string {
  const where = blocker.kind === "changed" ? [blocker.machineCode, blocker.worktreePath] : [];
  return JSON.stringify([blocker.kind, blocker.issueNumber, ...where, key]);
}

/** 队里第 position 张单的 wants 撞上了谁。报两条里更具体的那条；一样具体就报它自己的写法。 */
function hitsFor(index: ClaimIndex, ticket: FileClaimTicket, position: number): readonly Hit[] {
  const hits: Hit[] = [];
  for (const want of handWritten(ticket.wants, index.generated)) {
    for (const other of overlapping(index, want.key)) {
      const { blocker } = other;
      if (blocker.issueNumber === ticket.issueNumber) continue;
      if (blocker.kind === "reserved" && (ticket.holds !== null || other.position > position)) continue;
      const deeper = other.key.length > want.key.length;
      hits.push(deeper ? { blocker, key: other.key } : { blocker: { ...blocker, path: want.path }, key: want.key });
    }
  }
  const unique = new Map(hits.sort(compareHits).map((hit) => [identityOf(hit), hit]));
  return [...unique.values()];
}

/** 这张单能不能占上它的 wants。先看撞不撞，再看查不查得到。 */
export function judgeFileClaim(state: FileClaimState, issueNumber: number): FileClaimVerdict {
  const position = state.tickets.findIndex((ticket) => ticket.issueNumber === issueNumber);
  const asker = state.tickets[position];
  if (asker === undefined) throw new Error(`file claim: ticket ${String(issueNumber)} is not in the queue`);
  const blockers = hitsFor(buildIndex(state), asker, position).map((hit) => hit.blocker);
  if (blockers.length > 0) return { state: "wait", blockers };
  const used = new Set(state.tickets.flatMap((ticket) => ticket.machineCodes));
  const machines = state.unreachable.filter(({ machineCode }) => used.has(machineCode));
  return machines.length > 0 ? { state: "unknown", machines } : { state: "pass" };
}

/** 这张单在等队里的哪几张，按单号、种类、路径排好。 */
function edgesFrom(
  index: ClaimIndex,
  ticket: FileClaimTicket,
  position: number,
  queued: ReadonlySet<number>,
): readonly WaitEdge[] {
  const from = ticket.issueNumber;
  const edges = new Map<string, WaitEdge>();
  const add = (to: number | null, kind: WaitEdge["kind"], path: string | null, key: string): void => {
    if (to === null || to === from || !queued.has(to)) return;
    edges.set(JSON.stringify([to, kind, key]), { from, to, kind, path });
  };
  for (const { blocker, key } of hitsFor(index, ticket, position)) {
    add(blocker.issueNumber, blocker.kind === "reserved" ? "reserved" : "file", blocker.path, key);
  }
  for (const to of ticket.openDependencies) add(to, "dependency", null, "");
  for (const to of ticket.after) add(to, "after", null, "");
  return [...edges.values()].sort(
    (a, b) => firstDifference(a.to - b.to, compareText(a.kind, b.kind), compareText(a.path ?? "", b.path ?? "")),
  );
}

type Neighbors = (node: number) => readonly number[];

/** 深度优先走一遍；entered 按进入的先后记，left 按离开的先后记。 */
function walk(start: number, next: Neighbors, seen: Set<number>, entered: number[], left: number[]): void {
  if (seen.has(start)) return;
  seen.add(start);
  entered.push(start);
  for (const node of next(start)) walk(node, next, seen, entered, left);
  left.push(start);
}

/** 互相绕得到的单分成一组（Kosaraju 算法）。 */
function mutuallyWaiting(nodes: readonly number[], next: Neighbors): readonly (readonly number[])[] {
  const finished: number[] = [];
  const visited = new Set<number>();
  for (const node of nodes) walk(node, next, visited, [], finished);
  const waiters = new Map<number, number[]>();
  for (const node of nodes) {
    for (const to of next(node)) append(waiters, to, node);
  }
  const grouped = new Set<number>();
  return finished.toReversed().flatMap((root) => {
    const group: number[] = [];
    walk(root, (node) => waiters.get(node) ?? [], grouped, group, []);
    return group.length > 1 ? [group] : [];
  });
}

/** 每个圈从单号最小的那张写起；几个圈共用单子的合成一组只报一条。 */
export function findWaitCycles(state: FileClaimState): readonly { readonly edges: readonly WaitEdge[] }[] {
  const index = buildIndex(state);
  const queued = new Set(state.tickets.map((ticket) => ticket.issueNumber));
  const edges = new Map(
    state.tickets.map((ticket, position) => [ticket.issueNumber, edgesFrom(index, ticket, position, queued)]),
  );
  const next: Neighbors = (node) => [...new Set((edges.get(node) ?? []).map((edge) => edge.to))];
  return mutuallyWaiting([...queued], next).map((group) => {
    const members = new Set(group);
    const order: number[] = [];
    walk(Math.min(...group), (node) => next(node).filter((to) => members.has(to)), new Set(), order, []);
    return { edges: order.flatMap((node) => (edges.get(node) ?? []).filter((edge) => members.has(edge.to))) };
  });
}
