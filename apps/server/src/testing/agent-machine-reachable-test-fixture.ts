import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { API_PREFIX, type RunningServer } from "../index.ts";
import type { CoreTerminalSpec, FakeOtherGroupCore } from "./project-other-group-core-test-fixture.ts";
import { makeRepo, ownerHeaders } from "./project-other-group-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

// Shared setup for the #415 tests ("an AI on an unreachable machine carries the unreachable mark"): one remote
// machine `box2` (machine code m2) holding a live AI, a crashed AI and a plain terminal, plus a live AI on this
// computer (m1). Everything sits in one repository, so the board shows one project. Reachability and status are
// read from what clients see: `GET /api/agents`, or the board event stream folded the way the board applies it.

export const REMOTE_MACHINE = "box2";
const REPO_ORIGIN = "https://example.com/example-org/reach-repo.git";

/** Ids the backend gives the terminals of `remoteLayout`. */
export const IDS = {
  localAi: "m1:t1",
  remoteAi: "m2:t1",
  remoteCrashedAi: "m2:t2",
  remoteShell: "m2:t3",
} as const;

export const REMOTE_AI_NAME = "remote-claude";
export const REMOTE_SHELL_NAME = "remote-shell";
export const LOCAL_AI_NAME = "local-lead";

/**
 * The terminals herdr-core holds: m1 has a live AI; box2 has a live AI that is working, an AI that crashed a minute
 * ago (kept on the board as an error) and a plain terminal. box2's disk is a folder under the temporary root.
 */
export function remoteLayout(root: string): readonly CoreTerminalSpec[] {
  const local = makeRepo(join(root, "work", "reach-repo"), REPO_ORIGIN);
  const remote = makeRepo(join(root, "box2-disk", "reach-repo"), REPO_ORIGIN);
  return [
    { address: "t1", name: LOCAL_AI_NAME, kind: "claude", cwd: local, parent: null },
    { address: "box2/t1", name: REMOTE_AI_NAME, kind: "claude", cwd: remote, parent: null, reportedState: "working" },
    { address: "box2/t2", name: "crashed-claude", kind: "claude", cwd: remote, parent: null, crashedAtMs: Date.now() - 60_000 },
    { address: "box2/t3", name: REMOTE_SHELL_NAME, kind: "shell", cwd: remote, parent: null },
  ];
}

/** One AI or plain terminal as a client sees it. `machineReachable` is undefined when the field is left out. */
export interface SeenMember {
  readonly kind: "agent" | "terminal";
  readonly machineReachable: boolean | undefined;
  /** The AI's status (`working`, `error`, ...); null for a plain terminal. */
  readonly status: string | null;
}

export type SeenMembers = ReadonlyMap<string, SeenMember>;

// Loose on purpose: only id, machineReachable and status matter to these tests.
const MemberSchema = z.object({ id: z.string(), machineReachable: z.boolean().optional(), status: z.string().optional() });
const GroupSchema = z.object({ agents: z.array(MemberSchema).optional(), terminals: z.array(MemberSchema).optional() });
const AgentsListSchema = z.object({ projects: z.array(GroupSchema) });
const SnapshotSchema = z.object({ kind: z.literal("snapshot"), projects: z.array(GroupSchema) });
const UpsertSchema = z.object({ kind: z.enum(["agent_upserted", "terminal_upserted"]), agent: MemberSchema.optional(), terminal: MemberSchema.optional() });
const RemovedSchema = z.object({ kind: z.enum(["agent_removed", "terminal_removed"]), agentId: z.string().optional(), terminalId: z.string().optional() });

function seen(kind: SeenMember["kind"], m: z.infer<typeof MemberSchema>): SeenMember {
  return { kind, machineReachable: m.machineReachable, status: kind === "agent" ? (m.status ?? null) : null };
}

function putGroups(into: Map<string, SeenMember>, groups: readonly z.infer<typeof GroupSchema>[]): void {
  for (const g of groups) {
    for (const a of g.agents ?? []) into.set(a.id, seen("agent", a));
    for (const t of g.terminals ?? []) into.set(t.id, seen("terminal", t));
  }
}

/** `GET /api/agents` as the owner: the HTTP status, the body text, and (on 200) every AI and plain terminal. */
export async function readAgentsAnswer(server: RunningServer): Promise<{ readonly status: number; readonly text: string; readonly members: SeenMembers }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
  const text = await res.text();
  const members = new Map<string, SeenMember>();
  if (res.status === 200) putGroups(members, parseJson(text, AgentsListSchema).projects);
  return { status: res.status, text, members };
}

/** `GET /api/agents` as the owner; fails the check (with the body) unless it answers 200. */
export async function readMembers(server: RunningServer): Promise<SeenMembers> {
  const answer = await readAgentsAnswer(server);
  expect(answer.status, `/api/agents answered HTTP ${String(answer.status)}: ${answer.text.slice(0, 300)}`).toBe(200);
  return answer.members;
}

type Frame = BoardStream["frames"][number];

function applyFrame(members: Map<string, SeenMember>, data: NonNullable<Frame["data"]>): void {
  const snapshot = SnapshotSchema.safeParse(data);
  if (snapshot.success) {
    members.clear();
    putGroups(members, snapshot.data.projects);
    return;
  }
  const upsert = UpsertSchema.safeParse(data);
  if (upsert.success) {
    if (upsert.data.agent !== undefined) members.set(upsert.data.agent.id, seen("agent", upsert.data.agent));
    if (upsert.data.terminal !== undefined) members.set(upsert.data.terminal.id, seen("terminal", upsert.data.terminal));
    return;
  }
  const removed = RemovedSchema.safeParse(data);
  const removedId = removed.success ? (removed.data.agentId ?? removed.data.terminalId) : undefined;
  if (removedId !== undefined) members.delete(removedId);
}

/** What a board that applied every frame of `stream` in order knows about each AI and plain terminal. */
export function foldStream(stream: BoardStream): SeenMembers {
  const members = new Map<string, SeenMember>();
  for (const frame of stream.frames) if (frame.data !== null) applyFrame(members, frame.data);
  return members;
}

function describeFrame(frame: Frame): string {
  const data = frame.data ?? {};
  const kind = typeof data["kind"] === "string" ? data["kind"] : "-";
  const upsert = UpsertSchema.safeParse(data);
  const member = upsert.success ? (upsert.data.agent ?? upsert.data.terminal) : undefined;
  return `${frame.event ?? "-"}:${kind}${member !== undefined ? `(${member.id},reach=${String(member.machineReachable)})` : ""}`;
}

/** The stream's frames as one line each (event name + kind + member + reachability), for failure messages. */
export function describeFrames(stream: BoardStream): string {
  return stream.frames.map(describeFrame).join(" ");
}

/** `members` as `id=kind/status/reach` strings, for failure messages. */
export function describeMembers(members: SeenMembers): string {
  return [...members.entries()].map(([id, m]) => `${id}=${m.kind}/${m.status ?? "-"}/reach=${String(m.machineReachable)}`).sort().join(" ");
}

/** True when the member is shown as reachable: the field is left out or `true`. */
export function isShownReachable(member: SeenMember | undefined): boolean {
  return member !== undefined && member.machineReachable !== false;
}

/** How long a check waits for the backend to settle; short enough that a failing check reports inside the 5 s limit. */
export const SETTLE = { timeout: 2_000, interval: 25 } as const;

async function setRemoteState(core: FakeOtherGroupCore, state: "connected" | "unreachable"): Promise<void> {
  core.setMachineState(REMOTE_MACHINE, state);
  const served = core.machineStatesServed;
  await vi.waitFor(() => {
    expect(core.machineStatesServed, `backend polled machine states twice more (knows ${REMOTE_MACHINE} is ${state})`).toBeGreaterThan(served + 1);
  }, SETTLE);
}

/**
 * box2 drops off: herdr-core reports it unreachable; once the backend has polled that state, herdr-core drops its
 * clients, so the backend subscribes again and gets every terminal anew (the way the #434 tests disconnect a machine,
 * which is how the HTTP 500 of #415 was first seen). The backend only recomputes terminals on such a full list.
 */
export async function disconnectRemote(core: FakeOtherGroupCore): Promise<void> {
  await setRemoteState(core, "unreachable");
  core.dropClients();
}

/** box2 is back: herdr-core reports it connected, and the backend has polled that state. */
export async function reconnectRemote(core: FakeOtherGroupCore): Promise<void> {
  await setRemoteState(core, "connected");
}

/** Waits until all four terminals of `remoteLayout` are on `/api/agents`, everything reachable; returns that view. */
export async function waitForAllReachable(server: RunningServer): Promise<SeenMembers> {
  return vi.waitFor(async () => {
    const members = await readMembers(server);
    const where = describeMembers(members);
    for (const id of Object.values(IDS)) {
      expect(isShownReachable(members.get(id)), `while connected ${id} is listed and not machineReachable: false: ${where}`).toBe(true);
    }
    return members;
  }, SETTLE);
}

/**
 * Opens a new event stream as the owner, waits (up to 400 ms) for its snapshot or for the stream to end, closes it,
 * and returns what a board that just connected would know, plus the frames for failure messages. Throws when the
 * stream neither sent a snapshot nor ended in time.
 */
export async function readFreshStream(server: RunningServer): Promise<{ readonly members: SeenMembers; readonly frames: string }> {
  const stream = await BoardStream.open(server, null);
  try {
    const settled = (): boolean => stream.frames.some((f) => f.event === "stream-ended" || f.event === "stream-broken" || f.data?.["kind"] === "snapshot");
    await vi.waitFor(() => {
      if (!settled()) throw new Error(`new event stream sent no snapshot and did not end: ${describeFrames(stream)}`);
    }, { timeout: 400, interval: 20 });
    return { members: foldStream(stream), frames: describeFrames(stream) };
  } finally {
    stream.close();
  }
}
