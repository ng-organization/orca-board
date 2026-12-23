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

const PROJECT_ID_LABEL = "orca.project";
const PROJECT_NAME_LABEL = "project";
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
  /** The label names a project the board does not know yet, or several known ones share the name. */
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

/** Every repository project the board has seen, so labels can be matched against them. */
export class KnownProjects {
  private readonly byId = new Map<string, ProjectSummary>();
  private readonly remoteAliases: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget> | undefined;

  constructor(remoteAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>) {
    this.remoteAliases = remoteAliases;
  }

  remember(project: ProjectSummary): void {
    if (project.kind === "remote_repo" || project.kind === "local") this.byId.set(project.id, project);
  }

  match(label: ProjectLabel | null, machineCode: string): ProjectLabelMatch {
    if (label === null) return { kind: "none" };
    return label.kind === "id" ? this.matchId(label.id, machineCode) : this.matchName(label.name, machineCode);
  }

  private matchId(labelId: ProjectId, machineCode: string): ProjectLabelMatch {
    if (!isProjectCompatibleWithMachine(labelId, machineCode)) return { kind: "none" };
    const id = resolveRemoteProjectAlias(labelId, null, this.remoteAliases).projectId ?? labelId;
    const project = this.byId.get(id);
    return project === undefined ? { kind: "unresolved" } : { kind: "matched", project };
  }

  private matchName(name: string, machineCode: string): ProjectLabelMatch {
    const named = [...this.byId.values()].filter((project) => project.name === name);
    const usable = named.filter((project) => isProjectCompatibleWithMachine(project.id, machineCode));
    const [project] = usable;
    if (project !== undefined && usable.length === 1) return { kind: "matched", project };
    return named.length > 0 && usable.length === 0 ? { kind: "none" } : { kind: "unresolved" };
  }
}
