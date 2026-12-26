import type { ModelTier } from "@orca-board/contract";
import type { LoadOrchestrationConfigOptions } from "../config/orchestration-config.ts";

export type SettingPath = readonly string[];

export interface OrchestrationSettingsOptions
  extends Pick<LoadOrchestrationConfigOptions, "defaultsToml" | "defaultsSource" | "localCoreId" | "env"> {
  readonly configDir: string;
  readonly stateDir: string;
}

export interface OrchestrationSettingOrigin {
  readonly layer: "defaults" | "override" | "env";
  readonly inheritedFrom: string | null;
}

export interface OrchestrationSetting {
  readonly path: SettingPath;
  readonly value: unknown;
  readonly defaultValue: unknown;
  readonly origin: OrchestrationSettingOrigin;
  readonly hasHiddenContent?: true;
}

export interface OrchestrationRoleSettings {
  readonly id: string;
  readonly minModelTier: ModelTier | null;
  readonly settings: readonly OrchestrationSetting[];
}

export interface OrchestrationSettingChoices {
  readonly aiPrograms: readonly string[];
  readonly models: readonly string[];
  readonly accounts: readonly { readonly alias: string; readonly aiPrograms: readonly string[] }[];
}

interface SettingIssueText {
  readonly message: string;
  readonly hint: string;
}

interface OverrideFileIssue extends SettingIssueText {
  readonly path: string;
  readonly line: number | null;
}

export interface OverrideFileInvalid {
  readonly ok: false;
  readonly code: "OVERRIDE_FILE_INVALID";
  readonly issues: readonly OverrideFileIssue[];
}

export type OrchestrationSettingsReadResult =
  | {
      readonly ok: true;
      readonly version: string;
      readonly roles: readonly OrchestrationRoleSettings[];
      readonly choices: OrchestrationSettingChoices;
    }
  | OverrideFileInvalid;

export type OrchestrationSettingChange =
  | { readonly path: SettingPath; readonly action: "set"; readonly value: unknown }
  | { readonly path: SettingPath; readonly action: "reset" };

export interface OrchestrationSettingsFileActions {
  readonly writeFile: (path: string, text: string) => Promise<void>;
  readonly readFile: (path: string) => Promise<string>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly appendFile: (path: string, text: string) => Promise<void>;
}

export interface EditOrchestrationSettingsOptions extends OrchestrationSettingsOptions {
  readonly changes: readonly OrchestrationSettingChange[];
  readonly actor: string;
  readonly expectedVersion?: string;
  readonly now?: () => Date;
  readonly fileActions?: Partial<OrchestrationSettingsFileActions>;
  readonly waitForLock?: () => Promise<void>;
}

export interface AppliedSettingChange {
  readonly path: SettingPath;
  readonly from: unknown;
  readonly to: unknown;
}

export interface SettingsVersionConflict {
  readonly ok: false;
  readonly code: "VERSION_CONFLICT";
  readonly currentVersion: string;
}

export interface InvalidSettings {
  readonly ok: false;
  readonly code: "INVALID_SETTINGS";
  readonly itemIssues: readonly (SettingIssueText & { readonly path: SettingPath })[];
  readonly otherIssues: readonly (SettingIssueText & { readonly path: string })[];
}

export type SettingsWriteStep = "backup" | "write" | "verify" | "rename" | "record";

export interface SettingsWriteFailed {
  readonly ok: false;
  readonly code: "WRITE_FAILED";
  readonly step: SettingsWriteStep;
  readonly errorCode: string | null;
  readonly notRestored?: { readonly backupFile: string | null };
}

export interface SettingsEdited {
  readonly ok: true;
  readonly version: string;
  readonly changes: readonly AppliedSettingChange[];
  readonly backupFile: string | null;
  readonly backupPathLocalOnly: string | null;
}

export type OrchestrationSettingsEditResult =
  | SettingsEdited
  | OverrideFileInvalid
  | SettingsVersionConflict
  | InvalidSettings
  | SettingsWriteFailed
  | { readonly ok: false; readonly code: "LOCK_BUSY" };
