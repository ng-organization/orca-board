import type { ContractOutputs } from "@orca-board/contract";

export type WorkOverview = ContractOutputs["workGroups"]["overview"];
type OkBlock<Name extends "waiting" | "inProgress" | "queued" | "justMerged"> = Extract<WorkOverview[Name], { status: "ok" }>;

export type OverviewGap = WorkOverview["waiting"]["gaps"][number];
export type WaitingItem = OkBlock<"waiting">["items"][number];
export type BeforeUpdateItem = OkBlock<"waiting">["beforeUpdate"][number];
export type InProgressItem = OkBlock<"inProgress">["items"][number];
export type InProgressChild = InProgressItem["children"][number];
export type QueuedItem = OkBlock<"queued">["items"][number];
export type JustMergedItem = OkBlock<"justMerged">["items"][number];
export type OverviewIssueRef = QueuedItem["issue"];
export type OverviewProgress = NonNullable<InProgressItem["progress"]>;
export type WaitingFor = QueuedItem["waitingFor"];
export type ProjectId = OverviewIssueRef["projectId"];

/** `gaps`: the parts missing from a source that was read, or the reasons why it could not be read at all. */
export type OverviewSource<Value> =
  | { readonly ok: true; readonly value: Value; readonly gaps: readonly OverviewGap[] }
  | { readonly ok: false; readonly gaps: readonly OverviewGap[] };

interface WaitingAgent {
  readonly agentId: string;
  readonly agentName: string | null;
  readonly waitingKind: Exclude<WaitingItem["kind"], "review" | "act">;
  readonly question: string | null;
  readonly since: string | null;
  readonly projectId: ProjectId;
  readonly issueNumber: number | null;
}

/** A report that needs the owner's decision and has no answer yet. */
interface OpenReport {
  readonly id: string;
  /** Who reported it. */
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly question: string;
  readonly reportedAt: string;
  readonly projectId: ProjectId | null;
  readonly issueNumber: number | null;
  readonly kind?: "answer" | "act";
  readonly unrecorded?: boolean;
  /** Left over from before answers could be recorded; folded into `beforeUpdate`. */
  readonly legacy?: boolean;
}

/** An open issue labelled for the owner to check. */
interface ReviewIssue {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly labeledAt: string | null;
}

export interface GroupQueue {
  readonly projectId: ProjectId;
  readonly currentIssue: number | null;
  /** In the order they will be worked on. */
  readonly queuedIssues: readonly number[];
}

export interface IssueInfo {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly title: string;
  readonly parentNumber: number | null;
  readonly childNumbers: readonly number[];
  readonly closed: boolean;
}

interface OverviewProject {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly liaisonAgentId: string | null;
}

export interface WorkOverviewInput {
  readonly now: string;
  readonly githubRefreshSeconds?: number;
  readonly waitingAgents: OverviewSource<readonly WaitingAgent[]>;
  readonly openReports: OverviewSource<readonly OpenReport[]>;
  readonly reviewIssues: OverviewSource<readonly ReviewIssue[]>;
  readonly openIssues: OverviewSource<ContractOutputs["journal"]["listOpen"]>;
  /** `merged` entries only, already limited to the period to show. */
  readonly mergedEntries: OverviewSource<ContractOutputs["journal"]["listByTime"]>;
  readonly groupQueues: OverviewSource<readonly GroupQueue[]>;
  /** Needs a gap whenever an issue is missing that is in progress, lined up, or named by another issue. */
  readonly issueInfo: OverviewSource<readonly IssueInfo[]>;
  readonly projects: OverviewSource<readonly OverviewProject[]>;
}
