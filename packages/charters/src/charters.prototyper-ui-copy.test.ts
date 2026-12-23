// 自带提示词要求原型先核界面文字：照仓库自带的角色表起一个 prototyper，从它真拿到的提示词里核意思齐不齐。
// 只认意思、不锁措辞，中英文都认；两个文件路径是固定的，照原样查。
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { renderRoleLaunchAssets } from "./index.ts";

const ROLE_DIR = "/workspace/.orca-role";

interface Duty {
  readonly duty: string;
  /** 几样要在同一处凑齐才算说到：`sentence` 是同一句，`line` 是同一条。 */
  readonly within: "sentence" | "line";
  readonly needs: readonly RegExp[];
}

const DUTIES: readonly Duty[] = [
  {
    duty: "每一处字先查 packages/i18n 有没有现成的",
    within: "sentence",
    needs: [/packages\/i18n/u, /\b(?:first|before|existing|exists?|already|reuse)\b|先|现成|已有/iu],
  },
  {
    duty: "没有现成的照 docs/ui-copy.md 写",
    within: "sentence",
    needs: [
      /docs\/ui-copy\.md/u,
      /\b(?:otherwise|else|if not|if none|no match|no existing|without|missing|absent|lacks?|lacking|not (?:there|found|in|covered|present|available)|(?:is|are) not|isn't|aren't|does not|doesn't|do not|don't|has no|have no|(?:the )?rest|remaining|new)\b|没有|没查到|查不到|找不到|缺|否则|其余|新写/iu,
    ],
  },
  {
    duty: "任务书引号里的话是意思、不是定稿",
    within: "line",
    needs: [
      /\bquot(?:e|es|ed|ation|ations|ing)\b|引号|引用/iu,
      /\b(?:meaning|means?|intent|intention|intended|gist|ideas?|sense)\b|意思|意图|大意/iu,
      /\b(?:not|never|isn't|aren't|rather than|instead of)\b[^.;]{0,30}\b(?:final|finali[sz]ed|finished|settled|approved|verbatim)\b|(?:不是|并非|不算|不等于|不当|别当|而非)[^。；]{0,8}(?:定稿|最终|终稿)/iu,
    ],
  },
  {
    duty: "交一张列着原来的字、定稿、照哪条的表",
    within: "sentence",
    needs: [
      /\btable\b|表/iu,
      /\b(?:original|originally|source|old|before|current|draft|initial)\b|原来|原字|原文|原词|原话|改前/iu,
      /\b(?:final|finali[sz]ed|settled|approved|new|after)\b|定稿|终稿|最终|改后/iu,
      /\b(?:rules?|entry|entries|clause|basis|guideline|reference)\b|哪条|哪一条|依据|规则|出处/iu,
    ],
  },
];

/** `.md` 这类路径里的点不断句：英文的句点、分号后面要有空白才算一句完。 */
function passages(prompt: string, within: Duty["within"]): readonly string[] {
  return prompt.split(within === "line" ? /\n/u : /\n|[。；]|[.;](?=\s)/u);
}

function mentions(prompt: string, { within, needs }: Duty): boolean {
  return passages(prompt, within).some((passage) => needs.every((need) => need.test(passage)));
}

/** 不带本机覆盖的角色表，起这个角色时写给它的提示词全文。 */
async function promptOf(roleId: string): Promise<string> {
  const { roles, aiPrograms } = await loadOrchestrationConfig();
  const role = roles.find(({ id }) => id === roleId);
  const program = aiPrograms.find(({ id }) => id === role?.aiProgram);
  if (role === undefined || program === undefined) throw new Error(`自带的角色表里起不了 ${roleId}`);
  const { files } = renderRoleLaunchAssets({
    role, program, roleDirPath: ROLE_DIR, settingsFilePath: `${ROLE_DIR}/settings.json`, cwd: "/workspace/repo",
  });
  return files.map(({ content }) => content).join("\n");
}

describe("起 prototyper 时提示词要求先核界面文字", () => {
  it.each(DUTIES)("标准 2：prototyper 的提示词里写了「$duty」", async (duty) => {
    const prompt = await promptOf("prototyper");
    expect(mentions(prompt, duty), `提示词里没说到「${duty.duty}」：\n${prompt}`).toBe(true);
  });

  it.each(["liaison", "dispatcher", "verifier", "lead", "worker", "reviewer", "researcher", "side_reviewer"])(
    "标准 2：%s 的提示词没有被塞进这句",
    async (roleId) => {
      const prompt = await promptOf(roleId);
      expect(prompt).toContain("# Common Role Rules");
      expect(prompt).not.toMatch(/packages\/i18n|docs\/ui-copy\.md/u);
      expect(DUTIES.filter((duty) => mentions(prompt, duty)).map(({ duty }) => duty)).toEqual([]);
    },
  );
});
