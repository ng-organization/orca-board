import { expect, vi } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import type { CoreTerminalSpec, FakeOtherGroupCore } from "./project-other-group-core-test-fixture.ts";
import { OTHER_KIND } from "./project-other-group-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";
import { PROJECT_IDS, SETTLE, terminal } from "./project-work-group-test-fixture.ts";

// Shared setup for "the project comes from the terminal's labels". Builds on the work-group fixture (fake
// herdr-core, temporary git repositories A, C and D). Where a terminal is shown is read from the board's event
// stream, one entry per change, so a short stay in "other" is seen even when the last answer is right.

/** Names the board gives repositories A and C (last part of their remote); `project` labels carry these. */
export const NAME_A = "alpha-repo";
export const NAME_C = "gamma-repo";

/** One place a terminal was shown at: "A" / "C" / "D", "other", "resolving" or `kind:name`; and its name then. */
export interface Stop {
  readonly place: string;
  readonly name: string;
}

const ProjectSchema = z.object({ kind: z.string(), id: z.string().optional(), name: z.string().nullable().optional() });
const MemberSchema = z.object({ id: z.string(), name: z.string() });
const GroupSchema = ProjectSchema.extend({
  agents: z.array(MemberSchema).optional(),
  terminals: z.array(MemberSchema).optional(),
});
const SnapshotSchema = z.object({ kind: z.literal("snapshot"), projects: z.array(GroupSchema) });
const UpsertSchema = z.object({
  kind: z.enum(["agent_upserted", "terminal_upserted"]),
  project: ProjectSchema,
  agent: MemberSchema.optional(),
  terminal: MemberSchema.optional(),
});

function placeName(project: z.infer<typeof ProjectSchema>): string {
  if (project.kind === OTHER_KIND || project.kind === "resolving") return project.kind;
  const known = Object.entries(PROJECT_IDS).find(([, id]) => id === project.id);
  return known?.[0] ?? `${project.kind}:${project.name ?? "-"}`;
}

function stopsIn(data: Readonly<Record<string, unknown>>, id: string): readonly Stop[] {
  const snapshot = SnapshotSchema.safeParse(data);
  if (snapshot.success) {
    return snapshot.data.projects.flatMap((group) =>
      [...(group.agents ?? []), ...(group.terminals ?? [])]
        .filter((member) => member.id === id)
        .map((member) => ({ place: placeName(group), name: member.name })));
  }
  const upsert = UpsertSchema.safeParse(data);
  const member = upsert.success ? (upsert.data.agent ?? upsert.data.terminal) : undefined;
  return upsert.success && member?.id === id ? [{ place: placeName(upsert.data.project), name: member.name }] : [];
}

/** Every place and name `id` was pushed with, in order; a push that changes neither adds nothing. */
export function trailOf(stream: BoardStream, id: string): readonly Stop[] {
  const out: Stop[] = [];
  for (const stop of stream.frames.flatMap((frame) => (frame.data === null ? [] : stopsIn(frame.data, id)))) {
    const last = out.at(-1);
    if (last?.place !== stop.place || last.name !== stop.name) out.push(stop);
  }
  return out;
}

/** The places of `trailOf`, in order, without repeats next to each other. */
export function placesOf(stream: BoardStream, id: string): readonly string[] {
  const places = trailOf(stream, id).map((stop) => stop.place);
  return places.filter((place, index) => place !== places[index - 1]);
}

/** Waits until the stream has shown `id`. */
export async function waitShown(stream: BoardStream, id: string): Promise<void> {
  await vi.waitFor(() => {
    expect(trailOf(stream, id), `${id} was pushed to the board`).not.toEqual([]);
  }, SETTLE);
}

/** Opens the board's stream, runs `body`, and closes the stream. `lastEventId` replays what came after it. */
export async function withStream(
  server: RunningServer, lastEventId: number | null, body: (stream: BoardStream) => Promise<void>,
): Promise<void> {
  const stream = await BoardStream.open(server, lastEventId);
  try {
    await body(stream);
  } finally {
    stream.close();
  }
}

/**
 * Adds terminals, then an unrelated plain terminal `marker` in `markerCwd`, and waits until the marker is shown.
 * Events are handled in order, so everything the added terminals cause at once has been pushed by then. What follows
 * from the folder they are in comes later, once it has been identified: poll for that.
 */
export async function addAndSettle(params: {
  readonly core: FakeOtherGroupCore;
  readonly stream: BoardStream;
  readonly specs: readonly CoreTerminalSpec[];
  readonly marker: string;
  readonly markerCwd: string;
}): Promise<void> {
  for (const spec of params.specs) params.core.add(spec);
  params.core.add(terminal(params.marker, "shell", params.markerCwd, null));
  await waitShown(params.stream, `m1:${params.marker}`);
}

/** Labels a hand-started crew member carries from its first moment. */
export function crewLabels(group: string, project: string, title: string): Record<string, string> {
  return { project, group, where: `${project} / ${title}` };
}
