import type { IssueInfo, OverviewIssueRef, OverviewSource, ProjectId, WorkOverviewInput } from "./work-overview-types.ts";

/** Issue numbers repeat between projects, so nothing is ever looked up by number alone. */
export const issueKey = (projectId: ProjectId, number: number): string => `${projectId}#${String(number)}`;

export function valueOr<Value>(source: OverviewSource<Value>, fallback: Value): Value {
  return source.ok ? source.value : fallback;
}

/** Earliest first; unknown times last. */
export function compareSince(left: string | null, right: string | null): number {
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return Date.parse(left) - Date.parse(right);
}

/** Latest first; unknown times last. */
export function compareLatest(left: string | null, right: string | null): number {
  return left === null || right === null ? compareSince(left, right) : compareSince(right, left);
}

/** Names of issues and projects, and which issue is a sub-issue of which. */
export class IssueLookup {
  private readonly infos: ReadonlyMap<string, IssueInfo>;
  private readonly projectNames: ReadonlyMap<string, string>;
  private readonly links = new Map<string, { readonly parent: IssueInfo; readonly child: number }>();

  constructor({ issueInfo, projects }: Pick<WorkOverviewInput, "issueInfo" | "projects">) {
    const infos = valueOr(issueInfo, []);
    this.infos = new Map(infos.map((info) => [issueKey(info.projectId, info.number), info]));
    this.projectNames = new Map(valueOr(projects, []).map((project) => [project.projectId, project.projectName]));
    for (const parent of infos) {
      for (const child of parent.childNumbers) this.links.set(issueKey(parent.projectId, child), { parent, child });
    }
    // What the sub-issue itself says wins, but only a parent that could be read counts.
    for (const { projectId, number, parentNumber } of infos) {
      const parent = parentNumber === null ? undefined : this.infos.get(issueKey(projectId, parentNumber));
      if (parent !== undefined) this.links.set(issueKey(projectId, number), { parent, child: number });
    }
  }

  ref(projectId: ProjectId, number: number): OverviewIssueRef {
    return {
      projectId,
      projectName: this.projectNames.get(projectId) ?? null,
      number,
      title: this.infos.get(issueKey(projectId, number))?.title ?? null,
    };
  }

  isClosed(key: string): boolean {
    return this.infos.get(key)?.closed ?? false;
  }

  /** Every issue that has sub-issues, with their numbers in ascending order. */
  families(): readonly { readonly parent: IssueInfo; readonly children: readonly number[] }[] {
    return [...Map.groupBy(this.links.values(), ({ parent }) => parent)].map(([parent, links]) => ({
      parent,
      children: links.map(({ child }) => child).toSorted((left, right) => left - right),
    }));
  }
}
