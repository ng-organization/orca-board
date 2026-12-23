import type { ModelTier } from "@orca-board/contract";
import type { LoadOrchestrationConfigOptions } from "../config/orchestration-config.ts";

/** TOML key path. Role and project names may contain dots and slashes, so segments are never joined. */
export type SettingPath = readonly string[];

export interface OrchestrationSettingsOptions
  extends Pick<LoadOrchestrationConfigOptions, "defaultsToml" | "defaultsSource" | "localCoreId" | "env"> {
  readonly configDir: string;
  readonly stateDir: string;
}

export interface OrchestrationSettingOrigin {
  readonly layer: "defaults" | "override" | "env";
  /** The role whose table really contains the value, or `null` when it was not inherited. */
  readonly inheritedFrom: string | null;
}

export interface OrchestrationSetting {
  readonly path: SettingPath;
  readonly value: unknown;
  readonly defaultValue: unknown;
  readonly origin: OrchestrationSettingOrigin;
  /**
   * Present when an email, local path or secret was hidden in this entry. Such a setting is for looking at only: never save the
   * value seen here back, or the placeholder ends up in the config. Resetting it or setting a whole new value is fine.
   */
  readonly hasHiddenContent?: true;
}

export interface OrchestrationRoleSettings {
  readonly id: string;
  readonly minModelTier: ModelTier | null;
  readonly settings: readonly OrchestrationSetting[];
}

/** Names that contain private content are left out: hidden, they could not be chosen anyway. */
export interface OrchestrationSettingChoices {
  readonly aiPrograms: readonly string[];
  readonly models: readonly string[];
  readonly accounts: readonly { readonly alias: string; readonly aiPrograms: readonly string[] }[];
}

interface SettingIssueText {
  readonly message: string;
  readonly hint: string;
}

/** `line` refers to the override file on disk; `null` when the cause is not written there. */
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
  /** The version the caller was looking at; the edit is refused when it is no longer current. */
  readonly expectedVersion?: string;
  readonly now?: () => Date;
  readonly fileActions?: Partial<OrchestrationSettingsFileActions>;
  /** Called each time the lock is found taken, before trying again. */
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
  /**
   * Present only when putting the original file back failed as well: the override file may then hold the new content or be gone.
   * `backupFile` still holds the original, `null` when there was no file before.
   */
  readonly notRestored?: { readonly backupFile: string | null };
}

export interface SettingsEdited {
  readonly ok: true;
  readonly version: string;
  readonly changes: readonly AppliedSettingChange[];
  readonly backupFile: string | null;
  /** Absolute path for commands on this machine only: never send it to the web page. */
  readonly backupPathLocalOnly: string | null;
}

export type OrchestrationSettingsEditResult =
  | SettingsEdited
  | OverrideFileInvalid
  | SettingsVersionConflict
  | InvalidSettings
  | SettingsWriteFailed
  | { readonly ok: false; readonly code: "LOCK_BUSY" };
