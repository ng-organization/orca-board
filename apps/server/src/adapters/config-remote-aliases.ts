import {
  mergeAndResolveRemoteAliases,
  type RemoteAliasLayer,
  type RemoteAliases,
} from "@orca-board/contract";
import {
  findTomlPathLine,
  mergeConfigRecords as mergeRawConfigObjects,
} from "@orca-board/host-runtime";
import { RawConfigSchema } from "./config-schema.ts";

export type MergeFileConfigOutcome =
  | {
      readonly ok: true;
      readonly mergedWithFile: Record<string, unknown>;
      readonly remoteAliases: RemoteAliases;
    }
  | {
      readonly ok: false;
      readonly issues: readonly {
        readonly source: string;
        readonly line: number | null;
        readonly column: null;
        readonly path: string;
        readonly message: string;
        readonly hint: string;
      }[];
    };

export function mergeFileConfigWithAliases(params: {
  readonly defaultsObj: Record<string, unknown>;
  readonly defaultsText: string;
  readonly overrideObj: Record<string, unknown>;
  readonly overrideFile: string;
  readonly overrideText: string | null;
}): MergeFileConfigOutcome {
  const layers: RemoteAliasLayer[] = [];
  const defaultSection = RawConfigSchema.shape.projects.safeParse(params.defaultsObj["projects"]);
  if (defaultSection.success && defaultSection.data?.remote_aliases !== undefined) {
    layers.push({ source: "defaults.toml", entries: defaultSection.data.remote_aliases });
  }
  const overrideSection = RawConfigSchema.shape.projects.safeParse(params.overrideObj["projects"]);
  if (overrideSection.success && overrideSection.data?.remote_aliases !== undefined) {
    layers.push({ source: params.overrideFile, entries: overrideSection.data.remote_aliases });
  }
  const resolved = mergeAndResolveRemoteAliases(layers);
  if (!resolved.ok) {
    return {
      ok: false,
      issues: resolved.issues.map((issue) => {
        const text =
          issue.source === "defaults.toml"
            ? params.defaultsText
            : (params.overrideText ?? "");
        return {
          source: issue.source,
          line: findTomlPathLine(text, ["projects", "remote_aliases", issue.key]),
          column: null,
          path: `projects.remote_aliases.${issue.key}`,
          message: issue.message,
          hint: issue.hint,
        };
      }),
    };
  }
  const mergedWithFile = mergeRawConfigObjects(params.defaultsObj, params.overrideObj);
  if (Object.keys(resolved.mergedRaw).length > 0) {
    mergedWithFile["projects"] = { remote_aliases: resolved.mergedRaw };
  }
  return { ok: true, mergedWithFile, remoteAliases: resolved.aliases };
}

export function hintForRemoteAliasesPath(pathText: string): string | null {
  if (pathText === "projects.remote_aliases" || pathText.startsWith("projects.remote_aliases.")) {
    return "Map valid git remote URLs to canonical replacement URLs without self-loops or cycles (HTTPS, HTTP, SSH, SCP-style, or git://).";
  }
  return null;
}
