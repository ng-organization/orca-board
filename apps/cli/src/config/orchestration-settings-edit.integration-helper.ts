// Child process for config.orchestration-settings-edit.integration.test.ts: makes one edit and stops where the parent asks.
// It prints one word per line ("paused", "waiting") and then its result; every "go" line on stdin lets it continue.
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { editOrchestrationSettings } from "@orca-board/host-runtime";
import { z } from "zod";

export const EDIT_CHILD_ENTRY = fileURLToPath(import.meta.url);

const EditChildInputSchema = z.strictObject({
  configDir: z.string(),
  stateDir: z.string(),
  path: z.array(z.string()),
  value: z.unknown(),
  /** Stop halfway through writing the temporary file next to the override file. */
  pauseWhileWriting: z.boolean(),
});
export type EditChildInput = z.infer<typeof EditChildInputSchema>;

async function runEditChild(input: EditChildInput): Promise<void> {
  const stdin = createInterface({ input: process.stdin });
  const lines = stdin[Symbol.asyncIterator]();
  const stopAt = async (word: string): Promise<void> => {
    process.stdout.write(`${word}\n`);
    await lines.next();
  };
  const result = await editOrchestrationSettings({
    configDir: input.configDir,
    stateDir: input.stateDir,
    actor: "liaison",
    changes: [{ path: input.path, action: "set", value: input.value }],
    waitForLock: () => stopAt("waiting"),
    ...(input.pauseWhileWriting
      ? {
          fileActions: {
            writeFile: async (path: string, text: string): Promise<void> => {
              if (dirname(path) === input.configDir) {
                await writeFile(path, text.slice(0, text.length / 2));
                await stopAt("paused");
              }
              await writeFile(path, text);
            },
          },
        }
      : {}),
  });
  process.stdout.write(`${result.ok ? "ok" : result.code}\n`);
  stdin.close();
}

const rawInput = process.argv[2];
if (process.argv[1] === EDIT_CHILD_ENTRY && rawInput !== undefined) {
  await runEditChild(parseJson(rawInput, EditChildInputSchema));
}
