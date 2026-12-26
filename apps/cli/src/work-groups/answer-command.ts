import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { contractParts, type ContractOutputs } from "@orca-board/contract";
import { invalidOptionFailure, type GlobalCliFlags } from "../api-definition/arg-router.ts";
import { runAuthenticatedCliAction, type CliRuntimeDeps } from "../runtime-deps.ts";
import { callContractProcedure } from "../shared/client.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import type { CliFailure, CliTranslator } from "../shared/messages.ts";

const { AnswerWorkGroupOutputSchema } = contractParts["work-groups/answer"].values;

type AnswerOutput = ContractOutputs["workGroups"]["answer"];

/** Only tells values from positionals; the generated parser checks the flags themselves. */
const ANSWER_FLAGS: ParseArgsOptionsConfig = {
  "entry-id": { type: "string" }, text: { type: "string" }, group: { type: "string" }, "group-id": { type: "string" },
  version: { type: "string" }, received: { type: "boolean" }, "not-found": { type: "boolean" },
  undoable: { type: "boolean" }, "to-liaison": { type: "boolean" }, "input-json": { type: "string" },
  url: { type: "string" }, "orca-home": { type: "string" }, help: { type: "boolean", short: "h" },
};

/** `answer <entry id> "<text>" --group <id>` as the flags the generated command takes. */
export function toAnswerFlags(
  args: readonly string[], translator?: CliTranslator,
): { readonly ok: true; readonly args: readonly string[] } | { readonly ok: false; readonly failure: CliFailure } {
  const { tokens } = parseArgs({ args: [...args], options: ANSWER_FLAGS, allowPositionals: true, strict: false, tokens: true });
  const flags: string[] = [];
  const positionals: string[] = [];
  for (const token of tokens) {
    if (token.kind === "positional") positionals.push(token.value);
    if (token.kind !== "option") continue;
    const name = token.name === "group" ? "--group-id" : token.rawName;
    flags.push(token.value === undefined ? name : `${name}=${token.value}`);
  }
  const [entryId, text, extra] = positionals;
  if (extra !== undefined) return { ok: false, failure: invalidOptionFailure("args", "unexpected_argument", translator) };
  return {
    ok: true,
    args: [...flags, ...(entryId !== undefined ? [`--entry-id=${entryId}`] : []), ...(text !== undefined ? [`--text=${text}`] : [])],
  };
}

/** The thin `orca` staged for group roles says the same (`work-group-thin-cli-answer.ts` in the server). */
function describeOutcome({ status, entry }: AnswerOutput, translator: CliTranslator): string {
  const { id: entryId, answer, ask } = entry;
  if (status === "pending") return translator("work_group_answer.pending", { entryId, sendAt: entry.pending?.sendAt ?? "" });
  if (status === "not_found") return translator("work_group_answer.not_found", { entryId });
  if (status === "superseded" || answer === undefined) {
    return translator("work_group_answer.superseded", {
      entryId, version: ask?.version ?? 1, question: ask?.question ?? entry.summary,
      options: (ask?.options ?? []).map((option, index) => `${String(index + 1)}. ${option}`).join("\n"), recommendation: ask?.recommendation ?? "-",
    });
  }
  if (status === "already_answered") return translator("work_group_answer.already_answered", { entryId, at: answer.at, text: answer.text });
  return answer.deliveredTo === null
    ? translator("work_group_answer.recorded", { entryId })
    : translator("work_group_answer.answered", { entryId, terminal: answer.deliveredTo });
}

export async function handleWorkGroupAnswerCommand(params: {
  readonly deps: CliRuntimeDeps;
  readonly globals: GlobalCliFlags;
  readonly overrides: { readonly urlOverride?: string; readonly orcaHomeOverride?: string };
  readonly contractVersion: string;
  readonly input: unknown;
}): Promise<CliExitCode> {
  const { deps, globals, overrides, contractVersion, input } = params;
  const statuses: AnswerOutput["status"][] = [];
  const code = await runAuthenticatedCliAction(deps, globals, overrides, contractVersion, async (opts) => {
    const result = await callContractProcedure(opts, ["workGroups", "answer"], input);
    if (!result.ok) return result;
    const output = AnswerWorkGroupOutputSchema.parse(result.data);
    statuses.push(output.status);
    deps.writeStderr(`${describeOutcome(output, deps.translator)}\n`);
    return result;
  });
  return code === CLI_EXIT_CODES.OK && statuses.includes("superseded") ? CLI_EXIT_CODES.ERROR : code;
}
