import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_PROVIDERS,
  AGENT_STATUSES,
  ALL_AI_HINT_CODES,
  ALL_ERROR_CODES,
  EVENT_KINDS,
  GLOSSARY_TERMS,
  IDENTITY_KINDS,
  LIAISON_ROLE_ID,
  PROJECT_KINDS,
  PUBLIC_BOARD_SHELL_ASSETS,
  WAITING_KINDS,
} from "../index.ts";

const EXPECTED_GLOSSARY_PAIRS: Readonly<Record<string, string>> = {
  交办人: GLOSSARY_TERMS.owner,
  项目: GLOSSARY_TERMS.project,
  状态: GLOSSARY_TERMS.status,
  对话: GLOSSARY_TERMS.conversation,
  问题: GLOSSARY_TERMS.question,
  提醒: GLOSSARY_TERMS.alert,
  样图: GLOSSARY_TERMS.artifact,
  章程: GLOSSARY_TERMS.charter,
  防泄露: GLOSSARY_TERMS.leakGuard,
  编排: GLOSSARY_TERMS.orchestration,
  对接: GLOSSARY_TERMS.liaison,
  工作组: GLOSSARY_TERMS.workGroup,
  调度: GLOSSARY_TERMS.dispatcher,
  负责人: GLOSSARY_TERMS.groupLead,
  审查: GLOSSARY_TERMS.reviewer,
  工人: GLOSSARY_TERMS.worker,
  验收: GLOSSARY_TERMS.verifier,
  同家审查: GLOSSARY_TERMS.sameVendorReview,
  占用: GLOSSARY_TERMS.fileClaim,
  交出: GLOSSARY_TERMS.handover,
  打回: GLOSSARY_TERMS.rejection,
  流水账: GLOSSARY_TERMS.workJournal,
  "自己开的 AI": GLOSSARY_TERMS.selfOpenedAi,
  看板: GLOSSARY_TERMS.board,
  终端: GLOSSARY_TERMS.terminal,
  "AI 程序": GLOSSARY_TERMS.aiProgram,
  置顶: GLOSSARY_TERMS.pin,
  练习项目: GLOSSARY_TERMS.practiceProject,
};

describe("GLOSSARY.md alignment", () => {
  it("pairs every formal term in GLOSSARY.md 1-to-1 and avoids all forbidden terms", async () => {
    const glossaryPath = resolve(import.meta.dirname, "../../../../GLOSSARY.md");
    const raw = await readFile(glossaryPath, "utf8");
    const formalTerms = [...raw.matchAll(/^\*\*([^*\r\n]+)\*\*：/gmu)].map(
      (match) => match[1] ?? "",
    );
    expect(formalTerms).toEqual(Object.keys(EXPECTED_GLOSSARY_PAIRS));

    const machineNames = Object.values(GLOSSARY_TERMS);
    expect(new Set(machineNames).size).toBe(machineNames.length);

    const avoidTerms = [...raw.matchAll(/^_别说_：(.+)$/gmu)].flatMap(
      (match) =>
        (match[1] ?? "")
          .split(/[、，,]/u)
          .map((item) => item.trim().toLowerCase())
          .filter((item) => item.length > 0),
    );
    const asciiAvoidTerms = new Set(
      avoidTerms.filter((term) => /^[a-z0-9_-]+$/u.test(term)),
    );

    const allContractTokens = [
      ...machineNames,
      ...AGENT_STATUSES,
      ...WAITING_KINDS,
      ...AGENT_PROVIDERS,
      ...IDENTITY_KINDS,
      LIAISON_ROLE_ID,
      ...EVENT_KINDS,
      ...PROJECT_KINDS,
      ...PUBLIC_BOARD_SHELL_ASSETS,
      ...ALL_ERROR_CODES,
      ...ALL_AI_HINT_CODES,
    ].map((token) => token.toLowerCase());

    for (const token of allContractTokens) {
      expect(asciiAvoidTerms.has(token)).toBe(false);
    }
  });
});
