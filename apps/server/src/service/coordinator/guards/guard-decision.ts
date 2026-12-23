import type { coordinatorStanding } from "../coordinator-registry.ts";
import { readPlaces } from "./code-read-rule.ts";
import { changePlaces } from "./file-change-rule.ts";
import type { GuardEvent, ToolCallEvent, TurnEndedEvent } from "./guard-event.ts";
import { CURRENT_DIRECTORY, locateCommands, placeOf, type LocatedCommand, type Place, type ProjectLayout } from "./project-paths.ts";
import { judgeReplyLanguage, type ReplyLanguage } from "./reply-language-rule.ts";
import { parseShellCommand } from "./shell-command.ts";

/** Everything the decision depends on and cannot look up by itself. */
interface GuardSituation extends ProjectLayout {
  readonly standing: ReturnType<typeof coordinatorStanding> | "unreadable";
  readonly replyLanguage: ReplyLanguage;
  readonly rewriteAsked: boolean;
  readonly codeReadsPerTurn: number;
  readonly codeReadsThisTurn: number;
}

/** What a tool call does, the first that applies: a line that changes a file and reads another is a change. */
const FINDINGS = ["project_file_change", "code_read", "unknown", "outside_project", "document", "nothing_to_check"] as const;
type Finding = (typeof FINDINGS)[number];

type AllowReason =
  | Exclude<Finding, "project_file_change">
  | "not_coordinator" | "standing_unreadable" | "unknown_tool"
  | "language_ok" | "language_not_judged" | "still_wrong_language";

interface GuardDecision {
  readonly outcome: "allow" | "block" | "rewrite";
  readonly guard: "file_changes" | "code_reads" | "reply_language" | null;
  readonly reason: AllowReason | "project_file_change" | "too_many_code_reads" | "wrong_language";
  readonly countsAsCodeRead: boolean;
  readonly message: string | null;
}

const HARMLESS_PROGRAMS: ReadonlySet<string> = new Set(["orca", "echo", "printf", "cd"]);

const FILE_CHANGE_MESSAGE =
  "The coordinator does not change project files. If something has to change, open an issue and hand it to a worker.";
const LANGUAGE_NAMES = { off: "", zh: "Chinese", en: "English" } as const;

function codeReadMessage(limit: number): string {
  return `You have used up the code reads of this turn, the limit is ${String(limit)}. `
    + "Send someone else to look it up and take back only the conclusion.";
}

function rewriteMessage(language: ReplyLanguage): string {
  return `Your last reply was not in ${LANGUAGE_NAMES[language]}. Say the same again in ${LANGUAGE_NAMES[language]}; `
    + "names, code and paths stay as they are.";
}

function allow(reason: AllowReason): GuardDecision {
  return { outcome: "allow", guard: null, reason, countsAsCodeRead: false, message: null };
}

function changeFinding(place: Place): Finding {
  return place === "code" || place === "document" ? "project_file_change" : place;
}

function readFinding(place: Place): Finding {
  return place === "code" ? "code_read" : place;
}

function commandFindings(command: LocatedCommand, layout: ProjectLayout): readonly Finding[] {
  const word = command.words[0]?.text ?? "";
  const program = word.startsWith("/") ? word.slice(word.lastIndexOf("/") + 1) : word;
  const changes = changePlaces(program, command, layout);
  const reads = readPlaces(program, command, layout);
  const changesByItself = changes !== null && changes.length > command.writesTo.length;
  const recognized = word === "" || HARMLESS_PROGRAMS.has(program) || reads !== null || changesByItself;
  return [
    ...(changes ?? []).map(changeFinding),
    ...(reads ?? []).map(readFinding),
    recognized ? "nothing_to_check" : "unknown",
  ];
}

function toolFindings(event: ToolCallEvent, layout: ProjectLayout): readonly Finding[] {
  const paths = event.paths.map((text) => ({ text, known: true }));
  if (event.action === "change") {
    return paths.length === 0 ? ["unknown"] : paths.map((path) => changeFinding(placeOf(path, event.cwd, layout)));
  }
  if (event.action === "read") {
    return (paths.length === 0 ? [CURRENT_DIRECTORY] : paths).map((path) => readFinding(placeOf(path, event.cwd, layout)));
  }
  const nodes = event.command === null ? null : parseShellCommand(event.command);
  if (nodes === null) return ["unknown"];
  return locateCommands(nodes, event.cwd).flatMap((command) => commandFindings(command, layout));
}

function decideToolCall(event: ToolCallEvent, situation: GuardSituation): GuardDecision {
  if (event.action === "other") return allow("unknown_tool");
  const found = new Set(toolFindings(event, situation));
  const finding = FINDINGS.find((candidate) => found.has(candidate)) ?? "nothing_to_check";
  if (finding === "project_file_change") {
    return { outcome: "block", guard: "file_changes", reason: finding, countsAsCodeRead: false, message: FILE_CHANGE_MESSAGE };
  }
  if (finding !== "code_read" || event.fromSubagent) return allow(finding);
  if (situation.codeReadsThisTurn < situation.codeReadsPerTurn) return { ...allow(finding), countsAsCodeRead: true };
  return {
    outcome: "block", guard: "code_reads", reason: "too_many_code_reads", countsAsCodeRead: false,
    message: codeReadMessage(situation.codeReadsPerTurn),
  };
}

function decideReply({ ending, lastReply }: TurnEndedEvent, { replyLanguage, rewriteAsked }: GuardSituation): GuardDecision {
  const verdict = ending === "finished" && lastReply !== null ? judgeReplyLanguage(lastReply, replyLanguage) : "not_judged";
  if (verdict === "not_judged") return allow("language_not_judged");
  if (verdict === "ok") return allow("language_ok");
  if (rewriteAsked) return { ...allow("still_wrong_language"), guard: "reply_language" };
  return {
    outcome: "rewrite", guard: "reply_language", reason: "wrong_language", countsAsCodeRead: false,
    message: rewriteMessage(replyLanguage),
  };
}

/** The one answer for every program: may the coordinator do this, and does its last reply have to be written again. */
export function decideCoordinatorGuard(event: GuardEvent, situation: GuardSituation): GuardDecision {
  if (situation.standing === "unreadable") return allow("standing_unreadable");
  if (situation.standing !== "current" && situation.standing !== "candidate") return allow("not_coordinator");
  switch (event.kind) {
    case "tool_call": return decideToolCall(event, situation);
    case "turn_started": return allow("nothing_to_check");
    case "turn_ended": return decideReply(event, situation);
  }
}
