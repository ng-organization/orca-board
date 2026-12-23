// 作者名、提交者名、打标签的人都要查，密钥、私人词、原话三类都算；邮箱跟着名字一起查（查私人词那条路现在就是这样）。
//
// 每个用例里要拦的内容只出现在一处，别的地方都是干净的，所以漏查哪一处就红哪一条。
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  ALL_KINDS,
  BLOCKED,
  CLEAN_PERSON,
  PRIVATE_KIND,
  QUOTE_KIND,
  commitUpdate,
  createCheckRepo,
  gbk,
  summarize,
  tagUpdate,
  utf8,
  writeCommit,
  writeTag,
  type CheckRepo,
  type CheckSummary,
  type CommitSpec,
  type LeakKind,
  type Person,
} from "./git-encoded-test-fixture.ts";

type Encoding = Pick<CommitSpec, "marker" | "encode">;

interface Role {
  readonly role: string;
  readonly write: (repo: CheckRepo, person: Person, encoding: Encoding) => { readonly sha: string; readonly update: ReturnType<typeof tagUpdate> };
}

const ROLES: readonly Role[] = [
  {
    role: "作者",
    write: (repo, author, encoding) => {
      const sha = writeCommit(repo, { author, ...encoding });
      return { sha, update: commitUpdate(repo, sha) };
    },
  },
  {
    role: "提交者",
    write: (repo, committer, encoding) => {
      const sha = writeCommit(repo, { committer, ...encoding });
      return { sha, update: commitUpdate(repo, sha) };
    },
  },
  {
    role: "打标签的人",
    write: (repo, tagger, encoding) => {
      const sha = writeTag(repo, { tagger, ...encoding });
      return { sha, update: tagUpdate(sha) };
    },
  },
];

let repo: CheckRepo;

beforeEach(async () => {
  repo = await createCheckRepo();
});

afterEach(() => {
  repo.cleanup();
});

async function checkPerson(role: Role, person: Person, kind: LeakKind, encoding: Encoding): Promise<CheckSummary> {
  const { sha, update } = role.write(repo, person, encoding);
  return summarize(await repo.check(kind.path, update), sha, kind.text);
}

function casesFor(kinds: readonly LeakKind[]): readonly { readonly role: Role; readonly kind: LeakKind; readonly who: string; readonly leak: string }[] {
  return ROLES.flatMap((role) => kinds.map((kind) => ({ role, kind, who: role.role, leak: kind.label })));
}

it.each(casesFor(ALL_KINDS))("标准 4、5：$who 的名字里有$leak，被拦", async ({ role, kind }) => {
  expect(await checkPerson(role, { ...CLEAN_PERSON, name: kind.text }, kind, { encode: utf8 })).toEqual(BLOCKED);
});

it.each(casesFor([QUOTE_KIND, PRIVATE_KIND]))("标准 2、4、5：带 GBK 标记，$who 的名字里有$leak，被拦", async ({ role, kind }) => {
  expect(await checkPerson(role, { ...CLEAN_PERSON, name: kind.text }, kind, { marker: "GBK", encode: gbk })).toEqual(BLOCKED);
});

it.each(casesFor(ALL_KINDS))("标准 4、5：$who 的邮箱里有$leak，被拦", async ({ role, kind }) => {
  expect(await checkPerson(role, { ...CLEAN_PERSON, email: `${kind.text}@example.invalid` }, kind, { encode: utf8 })).toEqual(BLOCKED);
});
