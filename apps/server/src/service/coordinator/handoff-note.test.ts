// 接手单的格式、跟事实比、按事实拼。纯函数，不查 herdr-core；事实全由调用方传入。
import { expect, it } from "vitest";

/*
 * Contract of ./handoff-note.ts (two exports, both pure and synchronous).
 *
 * Section value: the literal "none", or a non-empty array of entries. Anything else counts as empty.
 * Every entry carries `check`. `sections` is raw input from the previous coordinator, hence `unknown`;
 * `source` is decided by the backend and never read from what the coordinator submitted.
 * Free text is returned byte for byte: no trimming, no normalising. Blank text counts as missing.
 * All problems are reported at once: format problems first (section order, then entry index, then the
 * field order declared below), then `not_listed` (groups before questions, in the order of `facts`).
 * `not_listed` compares ids only, and is reported even when that section is empty or "none".
 */
type Section = "groups" | "questions" | "commitments" | "workarounds" | "retractions";
type Check = "checked" | "unchecked";
interface GroupEntry { groupId: string; issueNumber: number; check: Check }
interface QuestionEntry { questionId: string; text: string; check: Check }
interface TextEntry { text: string; check: Check }
interface WorkaroundEntry { text: string; removeWhen: string; check: Check }
/** Only valid when source.kind is "facts"; from the previous coordinator it is an entry without `text`. */
interface NotWrittenEntry { code: "not_written_by_previous"; check: "unchecked" }
interface HandoffSections {
  groups: "none" | GroupEntry[];
  questions: "none" | QuestionEntry[];
  commitments: "none" | (TextEntry | NotWrittenEntry)[];
  workarounds: "none" | (WorkaroundEntry | NotWrittenEntry)[];
  retractions: "none" | (TextEntry | NotWrittenEntry)[];
}
/** previousSessionId is null when the backend cannot find it. */
type HandoffSource = { kind: "previous_coordinator" } | { kind: "facts"; previousSessionId: string | null };
interface HandoffNote { source: HandoffSource; sections: HandoffSections }
interface HandoffFacts {
  groups: { groupId: string; leadTerminalId: string; issueNumber: number }[];
  questions: { questionId: string; askedBy: string; text: string }[];
}
type HandoffNoteProblem =
  | { code: "section_empty"; section: Section }
  | { code: "entry_invalid"; section: Section; index: number; field: string }
  | { code: "not_listed"; section: "groups" | "questions"; id: string };
/** `extras`: listed but no longer running or pending. Flagged only, never a failure. */
type HandoffNoteCheck =
  | { ok: true; note: HandoffNote; extras: { section: "groups" | "questions"; id: string }[] }
  | { ok: false; problems: HandoffNoteProblem[] };
interface HandoffNoteModule {
  checkHandoffNote: (input: { source: HandoffSource; sections: unknown; facts: HandoffFacts }) => HandoffNoteCheck;
  /** Front sections: known facts, or "none". Lead terminals and askers stay out: the new coordinator must look them up. */
  buildHandoffNoteFromFacts: (input: { facts: HandoffFacts; previousSessionId: string | null }) => HandoffNote;
}

function isHandoffNoteModule(loaded: unknown): loaded is HandoffNoteModule {
  return typeof loaded === "object" && loaded !== null
    && typeof Reflect.get(loaded, "checkHandoffNote") === "function"
    && typeof Reflect.get(loaded, "buildHandoffNoteFromFacts") === "function";
}

async function loadModule(): Promise<HandoffNoteModule> {
  const loaded: unknown = await import("./handoff-note.ts");
  if (!isHandoffNoteModule(loaded)) throw new Error("handoff-note.ts must export checkHandoffNote and buildHandoffNoteFromFacts");
  return loaded;
}

const SECTIONS: readonly Section[] = ["groups", "questions", "commitments", "workarounds", "retractions"];
const FROM_COORDINATOR: HandoffSource = { kind: "previous_coordinator" };
const NO_FACTS: HandoffFacts = { groups: [], questions: [] };
const ALL_NONE: HandoffSections = {
  groups: "none", questions: "none", commitments: "none", workarounds: "none", retractions: "none",
};
const QUESTION_TEXT = "**先合#1190还是等一等？**CI 里 `check:dup` 还红着，他说的是\"明天再说\"，不是“不做”。";
const FACTS: HandoffFacts = {
  groups: [
    { groupId: "wg-1192-a1b2c3", leadTerminalId: "m1:t41", issueNumber: 1286 },
    { groupId: "wg-1160-d4e5f6", leadTerminalId: "m2:t7", issueNumber: 1160 },
  ],
  questions: [
    { questionId: "q:merge1190ab", askedBy: "m1:t41", text: QUESTION_TEXT },
    { questionId: "q:quota1160cd", askedBy: "m2:t7", text: "额度只剩 12%，换号还是等到 21:00？" },
  ],
};

/** 旧对接照实写的一份：前两格跟 FACTS 对得上，后三格是真实口吻的中文。 */
function writtenSections(): HandoffSections {
  return {
    groups: [
      { groupId: "wg-1192-a1b2c3", issueNumber: 1286, check: "checked" },
      { groupId: "wg-1160-d4e5f6", issueNumber: 1160, check: "unchecked" },
    ],
    questions: [
      { questionId: "q:merge1190ab", text: QUESTION_TEXT, check: "checked" },
      { questionId: "q:quota1160cd", text: "额度只剩 12%，换号还是等到 21:00？", check: "unchecked" },
    ],
    commitments: [
      { text: "答应过**今晚之前**给一份「换新对接」的说明，还没动手；路径用 `docs/adr/`，别写成 $(pwd)。", check: "checked" },
    ],
    workarounds: [
      { text: "  派活先走 `hc run --bg`，\n不走看板的“派活”按钮。", removeWhen: "#1160合入、看板重启以后。", check: "unchecked" },
    ],
    retractions: [{ text: "上午说的\"先停掉 `agy`\"作废：**额度已经回来了**，照常用。\n", check: "checked" }],
  };
}

it("每一格分别空着：漏写、空列表、空字符串都报缺，并说出是哪一格", async () => {
  const { checkHandoffNote } = await loadModule();
  for (const empty of [undefined, [], ""]) {
    const results = SECTIONS.map((section) =>
      checkHandoffNote({ source: FROM_COORDINATOR, sections: { ...ALL_NONE, [section]: empty }, facts: NO_FACTS }));
    expect(results).toEqual(SECTIONS.map((section) => ({ ok: false, problems: [{ code: "section_empty", section }] })));
  }
});

it("每一格都明确写「无」、后台也没有在跑的和待答的：通过", async () => {
  const { checkHandoffNote } = await loadModule();
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections: ALL_NONE, facts: NO_FACTS }))
    .toEqual({ ok: true, note: { source: FROM_COORDINATOR, sections: ALL_NONE }, extras: [] });
});

it("漏一个在跑的组：报出组号", async () => {
  const { checkHandoffNote } = await loadModule();
  const sections = writtenSections();
  const missingGroup = { ...sections, groups: sections.groups.slice(0, 1) };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections: missingGroup, facts: FACTS }))
    .toEqual({ ok: false, problems: [{ code: "not_listed", section: "groups", id: "wg-1160-d4e5f6" }] });
});

it("漏一件待答的事：报出问题编号", async () => {
  const { checkHandoffNote } = await loadModule();
  const sections = writtenSections();
  const missingQuestion = { ...sections, questions: sections.questions.slice(1) };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections: missingQuestion, facts: FACTS }))
    .toEqual({ ok: false, problems: [{ code: "not_listed", section: "questions", id: "q:merge1190ab" }] });
});

it("前两格写「无」或空着、后台却查得到：漏掉的编号跟空着的格一次全报出来", async () => {
  const { checkHandoffNote } = await loadModule();
  const sections = { ...writtenSections(), groups: "none", questions: [] };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections, facts: FACTS })).toEqual({
    ok: false,
    problems: [
      { code: "section_empty", section: "questions" },
      { code: "not_listed", section: "groups", id: "wg-1192-a1b2c3" },
      { code: "not_listed", section: "groups", id: "wg-1160-d4e5f6" },
      { code: "not_listed", section: "questions", id: "q:merge1190ab" },
      { code: "not_listed", section: "questions", id: "q:quota1160cd" },
    ],
  });
});

it("多写一个已经散了的组、一件已经答完的事：通过，只带标注", async () => {
  const { checkHandoffNote } = await loadModule();
  const facts = { groups: FACTS.groups.slice(0, 1), questions: FACTS.questions.slice(0, 1) };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections: writtenSections(), facts })).toEqual({
    ok: true,
    note: { source: FROM_COORDINATOR, sections: writtenSections() },
    extras: [{ section: "groups", id: "wg-1160-d4e5f6" }, { section: "questions", id: "q:quota1160cd" }],
  });
});

it("条目缺编号、单号、正文、拆除条件，或没标「查过／没核」：说得出是哪一格第几条的哪一项", async () => {
  const { checkHandoffNote } = await loadModule();
  const sections = {
    groups: [{ groupId: "wg-1192-a1b2c3", check: "checked" }, { issueNumber: 1160, check: "checked" }],
    questions: [{ text: "要不要今晚发版？", check: "unchecked" }],
    commitments: [{ text: "补一份说明。", check: "checked" }, { text: "回头看 #1169。" }],
    workarounds: [{ text: "先手动重启。", removeWhen: " ", check: "checked" }],
    retractions: [{ text: "\n", check: "checked" }],
  };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections, facts: NO_FACTS })).toEqual({
    ok: false,
    problems: [
      { code: "entry_invalid", section: "groups", index: 0, field: "issueNumber" },
      { code: "entry_invalid", section: "groups", index: 1, field: "groupId" },
      { code: "entry_invalid", section: "questions", index: 0, field: "questionId" },
      { code: "entry_invalid", section: "commitments", index: 1, field: "check" },
      { code: "entry_invalid", section: "workarounds", index: 0, field: "removeWhen" },
      { code: "entry_invalid", section: "retractions", index: 0, field: "text" },
    ],
  });
});

it("内容原样进、原样出：不加空格的加粗、全角标点、中英混排、反引号、引号和换行一字不动，标「没核」也通过", async () => {
  const { checkHandoffNote } = await loadModule();
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections: writtenSections(), facts: FACTS }))
    .toEqual({ ok: true, note: { source: FROM_COORDINATOR, sections: writtenSections() }, extras: [] });
});

it("按事实拼的那份：前两格是事实，后三格都是「旧对接没写，没核」，标出来源和旧会话编号，能通过校验", async () => {
  const { buildHandoffNoteFromFacts, checkHandoffNote } = await loadModule();
  const note = buildHandoffNoteFromFacts({ facts: FACTS, previousSessionId: "0f8c2a5e-71d4-4c1b-9a53-5d2e8b6f4a10" });
  const notWritten = [{ code: "not_written_by_previous", check: "unchecked" }];
  expect(note).toEqual({
    source: { kind: "facts", previousSessionId: "0f8c2a5e-71d4-4c1b-9a53-5d2e8b6f4a10" },
    sections: {
      groups: [
        { groupId: "wg-1192-a1b2c3", issueNumber: 1286, check: "checked" },
        { groupId: "wg-1160-d4e5f6", issueNumber: 1160, check: "checked" },
      ],
      questions: [
        { questionId: "q:merge1190ab", text: QUESTION_TEXT, check: "checked" },
        { questionId: "q:quota1160cd", text: "额度只剩 12%，换号还是等到 21:00？", check: "checked" },
      ],
      commitments: notWritten,
      workarounds: notWritten,
      retractions: notWritten,
    },
  });
  expect(checkHandoffNote({ ...note, facts: FACTS })).toEqual({ ok: true, note, extras: [] });
});

it("按事实拼时没有在跑的组、没有待答的事：前两格写「无」，不留空着，照样通过校验", async () => {
  const { buildHandoffNoteFromFacts, checkHandoffNote } = await loadModule();
  const note = buildHandoffNoteFromFacts({ facts: NO_FACTS, previousSessionId: null });
  expect(note.source).toEqual({ kind: "facts", previousSessionId: null });
  expect(note.sections).toMatchObject({ groups: "none", questions: "none" });
  expect(checkHandoffNote({ ...note, facts: NO_FACTS })).toEqual({ ok: true, note, extras: [] });
});

it("旧对接自己交的单不能拿「旧对接没写」顶数：按缺正文报", async () => {
  const { checkHandoffNote } = await loadModule();
  const sections = { ...ALL_NONE, commitments: [{ code: "not_written_by_previous", check: "unchecked" }] };
  expect(checkHandoffNote({ source: FROM_COORDINATOR, sections, facts: NO_FACTS }))
    .toEqual({ ok: false, problems: [{ code: "entry_invalid", section: "commitments", index: 0, field: "text" }] });
});
