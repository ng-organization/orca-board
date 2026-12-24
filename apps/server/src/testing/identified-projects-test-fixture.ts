import { parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";

const KindsSchema = z.object({ projects: z.array(z.object({ kind: z.string() })) });

/**
 * The backend answers before it has worked out which project each folder belongs to. Reads `GET /api/agents` with
 * `read` until no terminal is still being identified, and returns that answer.
 */
export function readIdentified(read: () => Promise<string>): Promise<string> {
  return vi.waitFor(async () => {
    const text = await read();
    expect(parseJson(text, KindsSchema).projects.map((project) => project.kind)).not.toContain("resolving");
    return text;
  }, { timeout: 5_000, interval: 50 });
}
