// 只收紧、不放松：仓库设了 i18n.logOutputEncoding=UTF-16LE 时，git log 转出来的那份里有不该流出去的内容，
// 改之前拦得下的，现在也要拦。转出来的那份不管怎么换行、长得像不像提交头，一个字都不许丢。
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkGitPushOwnerQuotes } from "../owner-quote/owner-quote-guard.ts";
import {
  CLEAN_PERSON,
  QUOTE_KIND,
  SECRET_KIND,
  commitUpdate,
  createCheckRepo,
  gitIn,
  writeCommit,
  type CheckRepo,
} from "./git-encoded-test-fixture.ts";

let repo: CheckRepo;

beforeEach(async () => {
  repo = await createCheckRepo();
  gitIn(repo, ["config", "i18n.logOutputEncoding", "UTF-16LE"]);
});

afterEach(() => {
  repo.cleanup();
});

/** 编一串字，让 git 转成 UTF-16LE 以后，吐出来的字节正好是 `shown`。 */
function convertsTo(shown: string): string {
  const bytes = Buffer.from(shown, "utf8");
  return (bytes.length % 2 === 0 ? bytes : Buffer.concat([bytes, Buffer.from(" ")])).toString("utf16le");
}

it("只收紧：作者名转出来带尖括号和换行，后面的密钥照样拦", async () => {
  const sha = writeCommit(repo, { author: { ...CLEAN_PERSON, name: convertsTo(`< >${SECRET_KIND.text} \n`) } });
  expect(await repo.check("leaks", commitUpdate(repo, sha)), "放行了").not.toBeNull();
});

it("只收紧：说明转出来有一行「commit <已有的提交>」，后面的密钥照样拦", async () => {
  const sha = writeCommit(repo, { message: convertsTo(`first\ncommit ${repo.baseSha}\n< >${SECRET_KIND.text}\nmore\n`) });
  expect(await repo.check("leaks", commitUpdate(repo, sha)), "放行了").not.toBeNull();
});

it("只收紧：两个分支一起推，说明转出来有一行「commit <前一个分支的提交>」，后面的原话照样拦", async () => {
  const first = writeCommit(repo, {});
  const second = writeCommit(repo, { message: convertsTo(`first\ncommit ${first}\n${QUOTE_KIND.text}\nmore\n`) });
  const outcome = await checkGitPushOwnerQuotes({
    updates: [first, second].map((sha, idx) => ({
      ...commitUpdate(repo, sha),
      localRef: `refs/heads/b${String(idx)}`,
      remoteRef: `refs/heads/b${String(idx)}`,
    })),
    remoteName: "origin",
    remoteUrl: "",
    gitBin: repo.gitBin,
    cwd: repo.dir,
    gitEnv: repo.env,
    guardEnv: repo.env,
  });
  expect(outcome.kind).toBe("matched");
});
