import { checkExternalScripts } from "../check-external-scripts.ts";
import type { StopgapCheckSource } from "../check-stopgap.ts";
import type { IssueLookupOutcome } from "../stopgap-github.ts";

interface ExternalScriptViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface ExternalScriptsResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly violations: readonly ExternalScriptViolation[];
}

export const runCheck: (source: StopgapCheckSource) => Promise<ExternalScriptsResult> = checkExternalScripts;

export function sg(suffix: string): string {
  return ["STOP", "GAP", suffix].join("");
}

export interface MemorySource {
  readonly source: StopgapCheckSource;
  readonly queriedIssues: number[];
  readonly credentialCalls: () => number;
}

export function createMemorySource(options: {
  readonly files: Readonly<Record<string, string | null>>;
  readonly issues?: Readonly<Record<number, IssueLookupOutcome>>;
  readonly credentialsError?: Error;
}): MemorySource {
  const queriedIssues: number[] = [];
  let credentialCalls = 0;
  return {
    queriedIssues,
    credentialCalls: () => credentialCalls,
    source: {
      listTrackedFiles: () => Promise.resolve(Object.keys(options.files)),
      readTrackedFileText: (file) => Promise.resolve(options.files[file] ?? null),
      resolveCredentialsAndRepo: () => {
        credentialCalls += 1;
        return options.credentialsError === undefined
          ? Promise.resolve({ repo: { owner: "example-org", repo: "example-repo" }, token: "test-token-value" })
          : Promise.reject(options.credentialsError);
      },
      lookupIssue: ({ issueNumber }) => {
        queriedIssues.push(issueNumber);
        return Promise.resolve(options.issues?.[issueNumber] ?? { kind: "error", reason: "测试没配这张单" });
      },
    },
  };
}
