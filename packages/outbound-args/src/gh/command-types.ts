import type { EnvRecord } from "../git/argv.ts";
import type { ParsedGhRepoRef } from "./repo.ts";
import type { GhFileRefItem, GhInlineTextItem } from "./rules.ts";

export type GhDenyCode =
  | "unrecognized_global_flag"
  | "unrecognized_flag"
  | "unrecognized_subcommand"
  | "invalid_target_repo"
  | "conflicting_target_repo"
  | "repo_mismatch"
  | "action_not_allowed";

export interface GhOutboundPlan {
  readonly group: string;
  readonly action: string;
  readonly restArgs: readonly string[];
  readonly summary: string;
  readonly inlineTexts: readonly GhInlineTextItem[];
  readonly fileRefs: readonly GhFileRefItem[];
  readonly readsStdin: boolean;
  readonly fillsFromGit?: boolean;
  readonly baseBranch?: string;
  readonly targetRepo?: ParsedGhRepoRef;
  readonly targetRepoRaw?: string;
  readonly usesCwdRepo?: boolean;
}

export type GhCommandDecision =
  | {
      readonly kind: "passthrough";
      readonly group?: string;
      readonly action?: string;
      readonly restArgs?: readonly string[];
      readonly targetRepo?: ParsedGhRepoRef;
      readonly targetRepoRaw?: string;
      readonly usesCwdRepo?: boolean;
    }
  | ({ readonly kind: "outbound" } & GhOutboundPlan)
  | {
      readonly kind: "deny";
      readonly code: GhDenyCode;
      readonly detail: string;
      readonly summary?: string;
      readonly expectedRepo?: string;
      readonly actualRepo?: string;
    };

export interface AnalyzeGhOptions {
  readonly stdinIsTTY?: boolean;
  readonly env?: EnvRecord;
  readonly boundRepo?: string;
  readonly mode?: "guard";
}
