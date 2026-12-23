import {
  LocalProjectIdSchema,
  RemoteRepoProjectIdSchema,
  isProjectCompatibleWithMachine,
  resolveRemoteProjectAlias,
  type ProjectId,
  type ProjectSummary,
  type RemoteProjectAliasTarget,
  type RemoteRepoProjectId,
} from "@orca-board/contract";
import { HERDR_WHERE_LABEL } from "./board-helpers.ts";

const PROJECT_ID_LABEL = "orca.project";
const PROJECT_NAME_LABEL = "project";
const WHERE_SEPARATOR = " / ";
/** Same limit as project names in the contract; a longer label cannot name any project. */
const MAX_PROJECT_NAME_LENGTH = 200;
const UNSAFE_NAME_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The project a terminal's labels name: by id (`orca.project`), else by name (`project`). */
export type ProjectLabel =
  | { readonly kind: "id"; readonly id: ProjectId }
  | { readonly kind: "name"; readonly name: string };

export type ProjectLabelMatch =
  /** No usable label, or it names a project that lives only on another machine. */
  | { readonly kind: "none" }
  /** The label names a project the board does not know yet, or it cannot tell which of several is meant. */
  | { readonly kind: "unresolved" }
  | { readonly kind: "matched"; readonly project: ProjectSummary };

/** Reads the project labels as untrusted input: an invalid value counts as not written. */
export function parseProjectLabel(labels: Readonly<Record<string, string>>): ProjectLabel | null {
  const rawId = labels[PROJECT_ID_LABEL]?.trim();
  const id = RemoteRepoProjectIdSchema.or(LocalProjectIdSchema).safeParse(rawId);
  if (id.success) return { kind: "id", id: id.data };
  const name = labels[PROJECT_NAME_LABEL]?.trim() ?? "";
  if (name.length === 0 || name.length > MAX_PROJECT_NAME_LENGTH || UNSAFE_NAME_CHARS_RE.test(name)) {
    return null;
  }
  return { kind: "name", name };
}

interface KnownProject {
  /** What the board shows. Stays as first seen, whichever terminal reports the project next. */
  readonly shown: ProjectSummary;
  readonly nameKeys: Set<string>;
}

/** Remote ids ignore the case of the remote URL, so clones of one project may spell its name differently. */
function nameKeyOf(kind: ProjectSummary["kind"], name: string): string {
  return kind === "remote_repo" ? name.toLowerCase() : name;
}

/** Every repository project the board has seen, so labels can be matched against them. */
export class KnownProjects {
  private readonly byId = new Map<string, KnownProject>();
  private readonly remoteAliases: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget> | undefined;

  constructor(remoteAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>) {
    this.remoteAliases = remoteAliases;
  }

  remember(project: ProjectSummary): void {
    if (project.kind !== "remote_repo" && project.kind !== "local") return;
    const nameKey = nameKeyOf(project.kind, project.name);
    const known = this.byId.get(project.id);
    if (known === undefined) this.byId.set(project.id, { shown: project, nameKeys: new Set([nameKey]) });
    else known.nameKeys.add(nameKey);
  }

  /** The same project under the one name the board shows for it. */
  shown(project: ProjectSummary): ProjectSummary {
    return this.byId.get(project.id)?.shown ?? project;
  }

  /**
   * Rewrites a `where` label's project prefix to the name the board shows, when it spells `project` another way.
   * Names drop that prefix only on an exact match, and each clone writes its own spelling.
   */
  respellWhere(
    labels: Readonly<Record<string, string>>,
    project: ProjectSummary,
  ): Readonly<Record<string, string>> {
    const where = labels[HERDR_WHERE_LABEL]?.trim() ?? "";
    const prefixEnd = where.indexOf(WHERE_SEPARATOR);
    const known = this.byId.get(project.id);
    if (known === undefined || prefixEnd <= 0) return labels;
    const { shown, nameKeys } = known;
    if (!nameKeys.has(nameKeyOf(shown.kind, where.slice(0, prefixEnd)))) return labels;
    return { ...labels, [HERDR_WHERE_LABEL]: `${shown.name}${where.slice(prefixEnd)}` };
  }

  /** `isInUse` tells same-named projects apart: whether a live terminal's own folder is in that project. */
  match(
    label: ProjectLabel | null,
    machineCode: string,
    isInUse: (projectId: ProjectId) => boolean,
  ): ProjectLabelMatch {
    if (label === null) return { kind: "none" };
    return label.kind === "id"
      ? this.matchId(label.id, machineCode)
      : this.matchName(label.name, machineCode, isInUse);
  }

  private matchId(labelId: ProjectId, machineCode: string): ProjectLabelMatch {
    if (!isProjectCompatibleWithMachine(labelId, machineCode)) return { kind: "none" };
    const id = resolveRemoteProjectAlias(labelId, null, this.remoteAliases).projectId ?? labelId;
    const known = this.byId.get(id);
    return known === undefined ? { kind: "unresolved" } : { kind: "matched", project: known.shown };
  }

  private matchName(
    name: string,
    machineCode: string,
    isInUse: (projectId: ProjectId) => boolean,
  ): ProjectLabelMatch {
    const named = [...this.byId.values()]
      .filter(({ shown, nameKeys }) => nameKeys.has(nameKeyOf(shown.kind, name)))
      .map(({ shown }) => shown);
    const usable = named.filter((project) => isProjectCompatibleWithMachine(project.id, machineCode));
    if (named.length > 0 && usable.length === 0) return { kind: "none" };
    const candidates = usable.length > 1 ? usable.filter((project) => isInUse(project.id)) : usable;
    const [project] = candidates;
    return project !== undefined && candidates.length === 1 ? { kind: "matched", project } : { kind: "unresolved" };
  }
}
