import { createHash } from "node:crypto";
import {
  AgentIdSchema, LIAISON_ROLE_ID, RemoteRepoProjectIdSchema, WORK_GROUPS_INDEX_DOC_NAME, WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  WorkGroupIndexDocSchema, WorkGroupRosterDocSchema, isObservedApprovalReadOnlyReason, workGroupRosterDocName,
  type AgentSummary, type PendingQuestion, type ProjectGroup, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { parseGithubRemote } from "../adapters/github-cli-rules.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import { readAllInboxes } from "./work-group-asks-read.ts";
import { describeAsk, isReportedByLead } from "./work-group-asks.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { buildMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { listByTime, listOpen } from "./work-journal-read.ts";
import { gapsOf } from "./work-overview-gaps.ts";
import { ProjectIssues, type ProjectIssuesResult } from "./work-overview-github.ts";
import type { OverviewGap, OverviewSource, ProjectId, WorkOverviewInput } from "./work-overview-types.ts";

const HOUR_MS = 60 * 60 * 1_000;
const NOTHING_FOUND: ProjectIssuesResult = { infos: [], infoFailures: [], reviews: [], reviewFailures: [] };

export interface WorkOverviewSourcesDeps
  extends Pick<ServicePartDeps, "store" | "boardService" | "herdrClient" | "projectResolver" | "questionService" | "logger" | "now"> {
  readonly githubCli: NonNullable<ServicePartDeps["githubCli"]>;
  readonly githubRefreshSeconds: number;
  readonly mergedHours: number;
}

export interface WorkOverviewSources {
  /** Never throws: whatever could not be read is named in the `gaps` of its source. */
  load(): Promise<WorkOverviewInput>;
}

type Board = OverviewSource<readonly ProjectGroup[]>;
type Rosters = OverviewSource<readonly WorkGroupRosterDoc[]>;
type QuestionsResult = { readonly ok: true; readonly questions: readonly PendingQuestion[] } | { readonly ok: false; readonly reason: "question_service_failed" };
type JournalSources = Pick<WorkOverviewInput, "openIssues" | "mergedEntries">;

const gapIn = (source: "terminals" | "journal" | "inbox"): OverviewGap => ({ source, projectId: null, githubReason: null });
const down = (gap: OverviewGap) => ({ ok: false as const, gaps: [gap] });

class SourceLoader {
  private readonly deps: WorkOverviewSourcesDeps;
  private readonly projectIssues = new Map<ProjectId, ProjectIssues>();
  private readonly pendingGithub = new Map<ProjectId, Promise<ProjectIssuesResult>>();

  constructor(deps: WorkOverviewSourcesDeps) {
    this.deps = deps;
  }

  async load(): Promise<WorkOverviewInput> {
    const now = this.deps.now();
    const board = this.readBoard();
    const rosters = await this.readRosters();
    const journal = this.readJournal(now);
    const groupQueues: WorkOverviewInput["groupQueues"] = rosters.ok
      ? {
        ...rosters,
        value: rosters.value.map(({ projectId, issueNumber, issueQueue, completedIssues }) => ({
          projectId,
          // With the queue empty, the roster keeps naming the last issue after it was completed.
          currentIssue: completedIssues.includes(issueNumber) && !issueQueue.includes(issueNumber) ? null : issueNumber,
          queuedIssues: issueQueue.filter((issue) => issue !== issueNumber),
        })),
      }
      : rosters;
    const machines = buildMachineLookupFromViews({ boardService: this.deps.boardService, store: this.deps.store, machines: [], nowIso: now.toISOString() });
    const [waitingAgents, openReports] = await Promise.all([
      this.readWaitingAgents(board, rosters, machines),
      this.readOpenReports(board, machines),
    ]);
    const github = await this.readGithub(board, { ...journal, groupQueues, openReports }, now);
    return {
      now: now.toISOString(), waitingAgents, openReports, ...github, ...journal, groupQueues, projects: this.readProjects(board),
    };
  }

  /** Error messages may carry paths and machine names, so only the kind of error is logged. */
  private logFailure(source: string, err: unknown, fields: Readonly<Record<string, unknown>> = {}): void {
    this.deps.logger.warn("work_overview_source_failed", { source, errorName: err instanceof Error ? err.name : typeof err, ...fields });
  }

  private readBoard(): Board {
    try {
      const { projects } = this.deps.boardService.listAgents({ kind: "owner" });
      // Without a connection the board still shows how things were.
      return { ok: true, value: projects, gaps: this.deps.herdrClient.isConnected() ? [] : [gapIn("terminals")] };
    } catch (err: unknown) {
      this.logFailure("board", err);
      return down(gapIn("terminals"));
    }
  }

  private async readRosters(): Promise<Rosters> {
    const { herdrClient } = this.deps;
    try {
      const index = await readDocOrNull(herdrClient, WORK_GROUPS_INDEX_DOC_NAME, (raw) => WorkGroupIndexDocSchema.parse(raw));
      const results = await Promise.all((index.value?.groups ?? []).map(async (groupId): Promise<Rosters> => {
        try {
          const roster = await readDocOrNull(herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
          return { ok: true, value: roster.value === null ? [] : [roster.value], gaps: [] };
        } catch (err: unknown) {
          this.logFailure("roster", err, { groupId });
          return down(gapIn("terminals"));
        }
      }));
      return { ok: true, value: results.flatMap((result) => result.ok ? result.value : []), gaps: gapsOf(...results) };
    } catch (err: unknown) {
      this.logFailure("roster_index", err);
      return down(gapIn("terminals"));
    }
  }

  private readJournal(now: Date): JournalSources {
    const { store, mergedHours } = this.deps;
    const read = <Value>(name: string, query: () => Value): OverviewSource<Value> => {
      try {
        return { ok: true, value: query(), gaps: [] };
      } catch (err: unknown) {
        this.logFailure(name, err);
        return down(gapIn("journal"));
      }
    };
    const period = { from: new Date(now.getTime() - mergedHours * HOUR_MS).toISOString(), to: now.toISOString() };
    return {
      openIssues: read("journal_open", () => listOpen(store, {})),
      mergedEntries: read("journal_merged", () => listByTime(store, { ...period, kinds: ["merged"] })),
    };
  }

  private async readOpenReports(board: Board, machines: MachineLookupContext): Promise<WorkOverviewInput["openReports"]> {
    const { inboxes, unreadable } = await readAllInboxes({ herdrClient: this.deps.herdrClient });
    if (unreadable.length > 0) {
      this.deps.logger.warn("work_overview_source_failed", { source: "inbox", errorName: "unreadable_inbox", count: unreadable.length });
    }
    if (inboxes.length === 0 && unreadable.length > 0) return down(gapIn("inbox"));
    const agents = board.ok ? board.value.flatMap((project) => project.agents) : [];
    const value = inboxes.flatMap((inbox) => {
      const isDispatch = inbox.groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID;
      return inbox.entries.flatMap((entry) => {
        if (!isDispatch && !isReportedByLead(entry)) return [];
        const state = describeAsk(entry, inbox.roster);
        if (state !== "waiting" && state !== "unrecorded") return [];
        const isLegacy = state === "unrecorded" && entry.ask === undefined && entry.recoveredFromLabel !== true;
        const resolved = resolveTerminalRef(entry.from, machines);
        const matchedAgent = agents.find((agent) => agent.id === resolved.terminalId || sameTerminalRef(entry.from, agent.terminalId, machines));
        const parsedAgentId = AgentIdSchema.safeParse(resolved.terminalId);
        const agentId = matchedAgent?.id ?? (parsedAgentId.success ? parsedAgentId.data : null);
        const agentName = matchedAgent === undefined ? null : scrubHomePaths(matchedAgent.name);
        return [{
          id: opaqueReportId(inbox.groupId, entry.id),
          agentId,
          agentName,
          question: scrubHomePaths(entry.ask?.question ?? entry.summary),
          reportedAt: entry.ask?.since ?? entry.time,
          projectId: isDispatch ? (entry.ask?.projectId ?? null) : inbox.projectId,
          issueNumber: entry.ask === undefined ? null : entry.ask.issueNumber,
          kind: entry.ask?.needs === "act" ? "act" as const : "answer" as const,
          unrecorded: state === "unrecorded" && !isLegacy,
          ...(isLegacy ? { legacy: true } : {}),
        }];
      });
    });
    return { ok: true, value, gaps: unreadable.length > 0 ? [gapIn("inbox")] : [] };
  }

  private async readWaitingAgents(board: Board, rosters: Rosters, machines: MachineLookupContext): Promise<WorkOverviewInput["waitingAgents"]> {
    if (!board.ok) return board;
    const { boardService } = this.deps;
    const waiting = board.value.flatMap(({ agents }) => agents).flatMap((agent) => agent.status === "waiting" ? [agent] : []);
    const asked: QuestionsResult = waiting.length === 0 ? { ok: true, questions: [] } : await this.readQuestions();
    const rosterOf = (agent: AgentSummary): WorkGroupRosterDoc | undefined => {
      const all = rosters.ok ? rosters.value : [];
      return all.find(({ groupId }) => groupId === agent.groupLabel)
        ?? all.find(({ leadTerminalId, members }) =>
          [leadTerminalId, ...members.map(({ terminalId }) => terminalId)].some((ref) => sameTerminalRef(ref, agent.terminalId, machines)));
    };
    const value = waiting.map((agent) => {
      const roster = rosterOf(agent);
      // The agent is still waiting when its question cannot be read, so it is listed without one.
      const question = asked.ok ? findQuestion(asked.questions, agent.id, agent.waitingKind) : null;
      return {
        agentId: agent.id, agentName: scrubHomePaths(agent.name), waitingKind: agent.waitingKind,
        question: question === null ? null : scrubHomePaths(question), since: agent.statusSince,
        projectId: roster?.projectId ?? agent.projectId, issueNumber: roster?.issueNumber ?? null,
      };
    });
    const isCutOff = boardService.listMachineStates().some(({ state }) => state !== "connected");
    return { ok: true, value, gaps: gapsOf(board, { gaps: isCutOff ? [gapIn("terminals")] : [] }) };
  }

  private async readQuestions(): Promise<QuestionsResult> {
    try {
      return { ok: true, questions: (await this.deps.questionService.listQuestions()).questions };
    } catch (err: unknown) {
      this.logFailure("questions", err);
      return { ok: false, reason: "question_service_failed" };
    }
  }

  private readProjects(board: Board): WorkOverviewInput["projects"] {
    if (!board.ok) return board;
    return {
      ...board,
      value: board.value.map(({ id, name, agents }) => ({ projectId: id, projectName: scrubHomePaths(name), liaisonAgentId: this.findLiaison(agents) })),
    };
  }

  /** The liaison that was started last, among those whose terminal is still open. */
  private findLiaison(agents: readonly AgentSummary[]): string | null {
    const open = agents.flatMap(({ id, roleLabel }) => {
      const terminal = roleLabel === LIAISON_ROLE_ID ? this.deps.boardService.getAgentRuntime(id)?.terminal : undefined;
      return terminal?.state === "live" ? [{ id, createdMs: terminal.created_ms }] : [];
    });
    return open.toSorted((left, right) => right.createdMs - left.createdMs)[0]?.id ?? null;
  }

  private async readGithub(
    board: Board, named: JournalSources & Pick<WorkOverviewInput, "groupQueues" | "openReports">, now: Date,
  ): Promise<Pick<WorkOverviewInput, "issueInfo" | "reviewIssues">> {
    const mentions = collectMentions(named);
    const titleOnly = collectReportMentions(named.openReports);
    const merges = named.mergedEntries.ok ? named.mergedEntries.value.entries : [];
    const workProjectIds = new Set([...(board.ok ? board.value.map(({ id }) => id) : []), ...mentions.map(({ projectId }) => projectId)]);
    const projectIds = new Set([...workProjectIds, ...titleOnly.map(({ projectId }) => projectId)]);
    const results = await Promise.all([...projectIds].map(async (projectId) => {
      const isWorkProject = workProjectIds.has(projectId);
      return {
        isWorkProject,
        projectId,
        result: await this.readProjectIssues(projectId, {
          nowMs: now.getTime(),
          mentioned: mentions.filter((mention) => mention.projectId === projectId).map(({ number }) => number),
          titleOnly: titleOnly.filter((mention) => mention.projectId === projectId).map(({ number }) => number),
          includeReviews: isWorkProject,
          // Oldest first, so that the latest merge of an issue is the one that stays.
          mergedAtMs: new Map(merges.flatMap(({ projectId: mergedIn, issue, occurredAt }) =>
            mergedIn === projectId && issue !== null && occurredAt !== null ? [[issue, Date.parse(occurredAt)] as const] : [])
            .toSorted(([, left], [, right]) => left - right)),
        }),
      };
    }));
    const gapsFor = (pick: (result: ProjectIssuesResult) => ProjectIssuesResult["infoFailures"]): OverviewGap[] => gapsOf(
      // Without the board nobody knows which projects are missing here.
      { gaps: board.ok ? [] : board.gaps },
      {
        gaps: results.flatMap(({ isWorkProject, projectId, result }) =>
          isWorkProject ? pick(result).map((githubReason) => ({ source: "github" as const, projectId, githubReason })) : []),
      },
    );
    return {
      issueInfo: { ok: true, value: results.flatMap(({ result }) => result.infos), gaps: gapsFor((result) => result.infoFailures) },
      reviewIssues: { ok: true, value: results.flatMap(({ result }) => result.reviews), gaps: gapsFor((result) => result.reviewFailures) },
    };
  }

  private readProjectIssues(projectId: ProjectId, request: Omit<Parameters<ProjectIssues["load"]>[0], "remote">): Promise<ProjectIssuesResult> {
    const pending = this.pendingGithub.get(projectId);
    if (pending !== undefined) return pending;
    const next = this.fetchProjectIssues(projectId, request).finally(() => {
      this.pendingGithub.delete(projectId);
    });
    this.pendingGithub.set(projectId, next);
    return next;
  }

  private async fetchProjectIssues(projectId: ProjectId, request: Omit<Parameters<ProjectIssues["load"]>[0], "remote">): Promise<ProjectIssuesResult> {
    try {
      const remote = await this.lookupRemote(projectId);
      // Not on GitHub is not a failure: there is nothing to be asked for.
      if (remote.found && (remote.value === null || parseGithubRemote(remote.value) === null)) return NOTHING_FOUND;
      return await this.issuesOf(projectId).load({ ...request, remote: remote.found ? remote.value : null });
    } catch (err: unknown) {
      this.logFailure("github", err, { projectId });
      return { ...NOTHING_FOUND, infoFailures: ["failed"], reviewFailures: ["failed"] };
    }
  }

  private async lookupRemote(projectId: ProjectId): Promise<{ readonly found: true; readonly value: string | null } | { readonly found: false }> {
    try {
      const value = await this.deps.projectResolver.lookupRemoteRepo(projectId);
      // The id says that there is a repository, so this only means that its address is not known right now.
      if (value === null && RemoteRepoProjectIdSchema.safeParse(projectId).success) {
        this.deps.logger.warn("work_overview_github_failed", { projectId, reason: "failed" });
        return { found: false };
      }
      return { found: true, value };
    } catch (err: unknown) {
      this.logFailure("repository", err, { projectId });
      return { found: false };
    }
  }

  private issuesOf(projectId: ProjectId): ProjectIssues {
    const { githubCli, githubRefreshSeconds, mergedHours, logger } = this.deps;
    const issues = this.projectIssues.get(projectId) ?? new ProjectIssues(projectId, {
      githubCli, mergedHours, refreshSeconds: githubRefreshSeconds,
      onFailure: (failedProjectId, reason) => { logger.warn("work_overview_github_failed", { projectId: failedProjectId, reason }); },
    });
    this.projectIssues.set(projectId, issues);
    return issues;
  }
}

/** Issues that need their GitHub data, with those still being worked on first. */
function collectMentions({ openIssues, groupQueues, mergedEntries }: JournalSources & Pick<WorkOverviewInput, "groupQueues">): readonly { readonly projectId: ProjectId; readonly number: number }[] {
  return [
    ...(openIssues.ok ? openIssues.value.issues : []).map(({ projectId, issue }) => ({ projectId, number: issue })),
    ...(groupQueues.ok ? groupQueues.value : []).flatMap(({ projectId, currentIssue, queuedIssues }) =>
      [...(currentIssue === null ? [] : [currentIssue]), ...queuedIssues].map((number) => ({ projectId, number }))),
    ...(mergedEntries.ok ? mergedEntries.value.entries : []).flatMap(({ projectId, issue }) => issue === null ? [] : [{ projectId, number: issue }]),
  ];
}

function collectReportMentions(openReports: WorkOverviewInput["openReports"]): readonly { readonly projectId: ProjectId; readonly number: number }[] {
  if (!openReports.ok) return [];
  return openReports.value.flatMap(({ projectId, issueNumber }) =>
    projectId !== null && issueNumber !== null ? [{ projectId, number: issueNumber }] : []);
}

function isObservedReadOnlyApprovalReasonCard(question: PendingQuestion | undefined): boolean {
  return (
    question !== undefined &&
    question.source === "observed" &&
    !question.answerableOnBoard &&
    question.kind === "approval" &&
    isObservedApprovalReadOnlyReason(question.approval?.summary?.trim())
  );
}

/** The sentence shown on the board's card for what the agent is waiting for now; the card takes the oldest, which comes first. */
function findQuestion(questions: readonly PendingQuestion[], agentId: string, waitingKind: "answer" | "approval" | "login"): string | null {
  const kind = waitingKind === "answer" ? "ask_user" : waitingKind;
  // A choice whose screen was not read is listed as a read-only approval card.
  const oldest = questions.find((question) => question.agentId === agentId
    && (question.kind === kind || (waitingKind === "answer" && isObservedReadOnlyApprovalReasonCard(question))));
  // On a read-only reason card the summary is a code; what the AI said, when the card has it, is in the preview.
  const approvalText = isObservedReadOnlyApprovalReasonCard(oldest) ? oldest?.approval?.inputPreview : oldest?.approval?.summary;
  const text = oldest?.askUser?.items[0]?.question ?? approvalText ?? oldest?.login?.reason ?? "";
  return text.trim().length === 0 ? null : text;
}

function opaqueReportId(groupId: string, entryId: string): string {
  return createHash("sha256").update(`${groupId}\0${entryId}`).digest("hex").slice(0, 24);
}

export function createWorkOverviewSources(deps: WorkOverviewSourcesDeps): WorkOverviewSources {
  const loader = new SourceLoader(deps);
  return {
    /** Local sources are always read fresh; only in-flight GitHub queries per project are shared. */
    load(): Promise<WorkOverviewInput> {
      return loader.load();
    },
  };
}
