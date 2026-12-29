import { describe, expect, test } from "bun:test";
import { detectPrompt, translateSemantic, type Prompt } from "../src/prompt";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const SPACE = " ";

const clackSelect = [
  "◆  Pick a framework",
  "│",
  "❯  SvelteKit",
  "│  Astro",
  "│  Next.js",
  "│",
  "└  (Use arrow keys)",
];

const clackMulti = [
  "◆  Select packages",
  "│",
  "│  ❯ ◯  svelte",
  "│  ⬤  typescript",
  "│  ◯  vitest",
  "│",
  "└  (Space to toggle)",
];

const inquirerCheckbox = [
  "? Select items (Press <space> to select)",
  "❯ [x] Alpha",
  "  [ ] Beta",
  "  [X] Gamma",
];

describe("detectPrompt", () => {
  test("clack select with ❯", () => {
    const p = detectPrompt(clackSelect);
    expect(p.kind).toBe("select");
    expect(p.question).toBe("◆  Pick a framework");
    expect(p.cursorIndex).toBe(0);
    expect(p.options).toEqual([
      { index: 0, label: "SvelteKit", selected: true },
      { index: 1, label: "Astro", selected: false },
      { index: 2, label: "Next.js", selected: false },
    ]);
  });

  test("select cursor on a later line and question above blank", () => {
    const p = detectPrompt(["What next?", "", "  one", "❯ two", "  three"]);
    expect(p.kind).toBe("select");
    expect(p.question).toBe("What next?");
    expect(p.cursorIndex).toBe(1);
    expect(p.options.map((o) => o.label)).toEqual(["one", "two", "three"]);
    expect(p.options[1].selected).toBe(true);
  });

  test("clack multiselect ◯/⬤", () => {
    const p = detectPrompt(clackMulti);
    expect(p.kind).toBe("multiselect");
    expect(p.question).toBe("◆  Select packages");
    expect(p.cursorIndex).toBe(0);
    expect(p.options).toEqual([
      { index: 0, label: "svelte", selected: false },
      { index: 1, label: "typescript", selected: true },
      { index: 2, label: "vitest", selected: false },
    ]);
  });

  test("inquirer checkbox [ ]/[x]", () => {
    const p = detectPrompt(inquirerCheckbox);
    expect(p.kind).toBe("multiselect");
    expect(p.cursorIndex).toBe(0);
    expect(p.options).toEqual([
      { index: 0, label: "Alpha", selected: true },
      { index: 1, label: "Beta", selected: false },
      { index: 2, label: "Gamma", selected: true },
    ]);
  });

  test("space-to-toggle hint without checkboxes", () => {
    const p = detectPrompt(["Pick:", "❯ Alpha", "  Beta", "(press space to toggle)"]);
    expect(p.kind).toBe("multiselect");
    expect(p.cursorIndex).toBe(0);
    expect(p.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
  });

  test("confirm [Y/n] default true and [y/N] default false", () => {
    expect(detectPrompt(["Continue? [Y/n]"])).toEqual({
      kind: "confirm",
      question: "Continue? [Y/n]",
      options: [],
      cursorIndex: null,
      default: true,
    });
    expect(detectPrompt(["? Overwrite file? [y/N]"])).toEqual({
      kind: "confirm",
      question: "? Overwrite file? [y/N]",
      options: [],
      cursorIndex: null,
      default: false,
    });
    expect(detectPrompt(["Proceed (y/n)?"]).default).toBe(true);
    expect(detectPrompt(["Yes/No?"]).kind).toBe("confirm");
  });

  test("text prompt ending with ':'", () => {
    expect(detectPrompt(["Name:", ""])).toEqual({
      kind: "text",
      question: "Name:",
      options: [],
      cursorIndex: null,
    });
    expect(detectPrompt(["What is your name?", "│"]).question).toBe("What is your name?");
  });

  test("plain output, glyph-only line, and oversized list are unknown", () => {
    expect(detectPrompt(["$ bun test", "3 tests passed"])).toEqual({
      kind: "unknown",
      options: [],
      cursorIndex: null,
    });
    expect(detectPrompt(["⠋"]).kind).toBe("unknown");
    const big = ["Pick:", ...Array.from({ length: 51 }, (_, i) => `❯ opt ${i}`.replace("❯", i === 0 ? "❯" : " "))];
    expect(detectPrompt(big).kind).toBe("unknown");
  });

  test("stale answered [Y/n] above live select does not win (M9 I7)", () => {
    const p = detectPrompt([
      "Continue? [Y/n] y",
      "",
      "Pick:",
      "❯ Alpha",
      "  Beta",
    ]);
    expect(p.kind).toBe("select");
    expect(p.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);

    // Also when no blank line separates the old answered confirm from the options.
    expect(
      detectPrompt(["Continue? [Y/n] y", "Pick:", "❯ Alpha", "  Beta"]).kind,
    ).toBe("select");
  });

  test("busy 60-line screen with small select at bottom still detects (M9 I12)", () => {
    const noisy = Array.from({ length: 55 }, (_, i) => `step ${i}: installing package-${i}`);
    const p = detectPrompt([...noisy, "", "Pick:", "❯ Alpha", "  Beta", "  Gamma"]);
    expect(p.kind).toBe("select");
    expect(p.options.map((o) => o.label)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  test("generic text prompt needs final-block position and cursor evidence (M9 I13)", () => {
    // Trailing colon output while a program's cursor is mid-screen is not a prompt.
    expect(
      detectPrompt(["Name:", "still running"], { row: 0, col: 0 }).kind,
    ).toBe("unknown");
    expect(
      detectPrompt(["Name:", "still running", "Name:"], { row: 0, col: 0 }).kind,
    ).toBe("unknown");
    // Final-block question with cursor on an answer row or past the question end is text.
    expect(
      detectPrompt(["Name:", ""], { row: 1, col: 0 }).kind,
    ).toBe("text");
    expect(
      detectPrompt(["Name:", ""], { row: 0, col: 6 }).kind,
    ).toBe("text");
    // Legacy no-cursor clack ◆ text behavior is unchanged.
    expect(
      detectPrompt(["◆  Configure alias:", "│  #lib", "│"]).kind,
    ).toBe("text");
  });

  test("cursor at end of trailing question line is ordinary output, not text (FIX2 #5, FIX3 #1)", () => {
    expect(detectPrompt(["Building:"], { row: 0, col: 9 }).kind).toBe("unknown");
    expect(detectPrompt(["Building:", ""], { row: 0, col: 9 }).kind).toBe("unknown");
    expect(detectPrompt(["Building: app"], { row: 0, col: 13 }).kind).toBe("unknown");
    // Indented output: compare against left-untrimmed line end (col 11), not trimmed length (9).
    expect(detectPrompt(["  Building:"], { row: 0, col: 11 }).kind).toBe("unknown");
    expect(detectPrompt(["  Building:", ""], { row: 0, col: 11 }).kind).toBe("unknown");
    expect(detectPrompt(["  Building:"], { row: 0, col: 12 }).kind).toBe("text");
    expect(detectPrompt(["  Name:", ""], { row: 1, col: 0 }).kind).toBe("text");
    expect(detectPrompt(["Name:", ""], { row: 1, col: 0 }).kind).toBe("text");
  });

  test("stale [Y/n] followed by plain output in same block is not confirm (FIX2 #6)", () => {
    expect(
      detectPrompt(["Continue? [Y/n]", "Installing dependencies", "Done"]),
    ).toEqual({ kind: "unknown", options: [], cursorIndex: null });
    expect(detectPrompt(["Continue? [Y/n]", "Installing dependencies", "│"]).kind).toBe("unknown");
    // A trailing gutter line does not hide a genuine final confirm marker.
    expect(detectPrompt(["Continue? [Y/n]", "│"]).kind).toBe("confirm");
  });
});

describe("detectPrompt (clack ◆ active block)", () => {
  const svTemplate = [
    "◇  Where would you like your project to be created?",
    "│  journey-app",
    "│",
    "◇  Which template would you like?",
    "│  SvelteKit minimal",
    "│",
    "◆  Which template would you like?",
    "│  ● SvelteKit minimal (barebones scaffolding for your new app)",
    "│  ○ SvelteKit demo",
    "│  ○ Svelte library",
    "│  ○ sv community add-on",
    "│  ↑/↓ to navigate • Enter: confirm",
    "└",
  ];

  const svAddons = [
    "◆  What would you like to add to your project? (use arrow keys / space bar)", // 0
    "│  ◻ Prettier (formatter - https://prettier.io)", // 1
    "│  ◻ ESLint", // 2
    "│  ◻ Vitest", // 3
    "│  ◻ Playwright", // 4
    "│  ◻ Tailwind CSS", // 5
    "│  ◻ Enhanced images", // 6
    "│  ↑/↓ to navigate • Space: select • Enter: confirm", // 7
    "└", // 8
  ];

  test("sv template select anchors last ◆ and ignores ◇ history", () => {
    const p = detectPrompt(svTemplate);
    expect(p.kind).toBe("select");
    expect(p.question).toBe("Which template would you like?");
    expect(p.cursorIndex).toBe(0);
    expect(p.options).toEqual([
      { index: 0, label: "SvelteKit minimal (barebones scaffolding for your new app)", selected: true },
      { index: 1, label: "SvelteKit demo", selected: false },
      { index: 2, label: "Svelte library", selected: false },
      { index: 3, label: "sv community add-on", selected: false },
    ]);
    expect(
      translateSemantic(p, { choose: 1 }),
    ).toEqual({ ok: true, bytes: DOWN + ENTER });
  });

  test("sv add-ons multiselect uses cursor row, else null; toggle [4] from row 0", () => {
    const p = detectPrompt(svAddons);
    expect(p.kind).toBe("multiselect");
    expect(p.question).toBe("What would you like to add to your project? (use arrow keys / space bar)");
    expect(p.cursorIndex).toBeNull();
    expect(p.options.length).toBe(6);
    expect(p.options[4]).toEqual({ index: 4, label: "Tailwind CSS", selected: false });

    const pTailwind = detectPrompt(svAddons, { row: 5, col: 0 });
    expect(pTailwind.cursorIndex).toBe(4);

    const pAtTop = detectPrompt(svAddons, { row: 0, col: 0 });
    expect(pAtTop.cursorIndex).toBeNull(); // cursor row on header, not an option
    expect(
      translateSemantic({ ...pAtTop, cursorIndex: 0 }, { toggle: [4] }),
    ).toEqual({ ok: true, bytes: DOWN + DOWN + DOWN + DOWN + SPACE + ENTER });
  });

  test("inline ● Yes / ○ No confirm default true; ○ Yes / ● No default false", () => {
    const yes = detectPrompt([
      "◆  Ready to install components and dependencies?",
      "│  ● Yes / ○ No",
      "└",
    ]);
    expect(yes.kind).toBe("confirm");
    expect(yes.question).toBe("Ready to install components and dependencies?");
    expect(yes.default).toBe(true);
    expect(yes.cursorIndex).toBe(0);
    expect(yes.options).toEqual([
      { index: 0, label: "Yes", selected: true },
      { index: 1, label: "No", selected: false },
    ]);
    expect(translateSemantic(yes, { confirm: true })).toEqual({ ok: true, bytes: ENTER });
    expect(translateSemantic(yes, { confirm: false })).toEqual({
      ok: true,
      bytes: "\x1b[C" + ENTER,
    });

    const no = detectPrompt(["◆  Overwrite file?", "│  ○ Yes / ● No", "└"]);
    expect(no.kind).toBe("confirm");
    expect(no.default).toBe(false);
    expect(no.cursorIndex).toBe(1);
    expect(translateSemantic(no, { confirm: false })).toEqual({ ok: true, bytes: ENTER });
    expect(translateSemantic(no, { confirm: true })).toEqual({
      ok: true,
      bytes: "\x1b[C" + ENTER,
    });
  });

  test("wrapped confirm header with trailing ? line", () => {
    const p = detectPrompt([
      "◆  Updates to your src/routes/layout.css are required. Existing CSS variables may be overwritten.",
      "",
      "Continue?",
      "│  ● Yes / ○ No",
      "└",
    ]);
    expect(p.kind).toBe("confirm");
    expect(p.question).toBe("Continue?");
    expect(p.default).toBe(true);
  });

  test("text prompts: project name and alias with ':'", () => {
    expect(detectPrompt([
      "◆  Where would you like your project to be created?",
      "│    (hit Enter to use './')",
      "│",
    ])).toEqual({
      kind: "text",
      question: "Where would you like your project to be created?",
      options: [],
      cursorIndex: null,
    });
    expect(detectPrompt([
      "◆  Configure the import alias for lib:",
      "│  #lib█",
      "│",
    ])).toEqual({
      kind: "text",
      question: "Configure the import alias for lib:",
      options: [],
      cursorIndex: null,
    });
  });

  test("success ◆ block followed by plain output → unknown", () => {
    expect(detectPrompt([
      "◆  Project created",
      "│",
      "│  To skip prompts next time, run:",
      "│  npx sv@1.12.1 create --template minimal",
      "└  You're all set!",
    ])).toEqual({ kind: "unknown", options: [], cursorIndex: null });
  });

  test("clack log.info ● lines after a success header are not options", () => {
    expect(detectPrompt([
      "◆  Successfully setup add-ons: tailwindcss",
      "│",
      "●  Looking for a script to format changes with",
      "●  No format/fmt script found, skipping formatting",
      "└  You're all set!",
    ])).toEqual({ kind: "unknown", options: [], cursorIndex: null });
  });

  test(">50 clack multiselect options → unknown", () => {
    const big = [
      "◆  Pick many",
      ...Array.from({ length: 51 }, (_, i) => `│  ◻ option ${i}`),
      "└",
    ];
    expect(detectPrompt(big).kind).toBe("unknown");
  });
});

describe("survey ? prompts (gh repo create)", () => {
  const ghSelect = [
    "? What would you like to do?  [Use arrows to move, space to select, type to filter]",
    "> Create a new repository on GitHub from scratch",
    "  Clone an existing repository",
  ];

  test("answered select above live ? Input anchors last ? as text", () => {
    const p = detectPrompt([
      "? What would you like to do? Create a new repository on GitHub from scratch",
      "? Repository name",
    ]);
    expect(p).toEqual({
      kind: "text",
      question: "Repository name",
      options: [],
      cursorIndex: null,
      survey: true,
    });
    // Cursor evidence is trimmed away by lines(); detection must not need it.
    expect(
      detectPrompt(
        [
          "? What would you like to do? Create a new repository on GitHub from scratch",
          "? Repository name",
        ],
        { row: 1, col: 0 },
      ).kind,
    ).toBe("text");
  });

  test("? select strips help suffix and reads > cursor plus indented options", () => {
    const p = detectPrompt(ghSelect);
    expect(p.kind).toBe("select");
    expect(p.question).toBe("What would you like to do?");
    expect(p.cursorIndex).toBe(0);
    expect(p.survey).toBe(true);
    expect(p.options).toEqual([
      { index: 0, label: "Create a new repository on GitHub from scratch", selected: true },
      { index: 1, label: "Clone an existing repository", selected: false },
    ]);
    expect(translateSemantic(p, { choose: 1 })).toEqual({ ok: true, bytes: DOWN + ENTER });

    // Cursor marker on a later option line.
    const moved = detectPrompt([
      "? What would you like to do?",
      "  Create a new repository on GitHub from scratch",
      "> Clone an existing repository",
    ]);
    expect(moved.kind).toBe("select");
    expect(moved.cursorIndex).toBe(1);
    expect(moved.options.map((o) => o.label)).toEqual([
      "Create a new repository on GitHub from scratch",
      "Clone an existing repository",
    ]);
  });

  test("? question with no > marker or with trailing output does not guess", () => {
    expect(
      detectPrompt(["? What next?", "Alpha", "  Beta"]).kind,
    ).toBe("unknown");
    expect(
      detectPrompt(["step 1", "? all done", "still working"]).kind,
    ).toBe("unknown");
    expect(
      detectPrompt(["? Overwrite file? [y/N]"]).kind,
    ).toBe("confirm");
  });
});

describe("translateSemantic", () => {
  const select: Prompt = {
    kind: "select",
    options: [0, 1, 2, 3].map((i) => ({ index: i, label: `O${i}`, selected: i === 0 })),
    cursorIndex: 0,
  };
  const multi: Prompt = {
    kind: "multiselect",
    options: [0, 1, 2, 3].map((i) => ({ index: i, label: `O${i}`, selected: false })),
    cursorIndex: 0,
  };
  const yesDefault: Prompt = { kind: "confirm", options: [], cursorIndex: null, default: true };
  const noDefault: Prompt = { kind: "confirm", options: [], cursorIndex: null, default: false };
  const text: Prompt = { kind: "text", question: "Name:", options: [], cursorIndex: null };

  test("choose down, up, shortest direction, and stay", () => {
    expect(translateSemantic(select, { choose: 2 })).toEqual({ ok: true, bytes: DOWN + DOWN + ENTER });
    expect(translateSemantic(select, { choose: 0 })).toEqual({ ok: true, bytes: ENTER });
    const lowCursor: Prompt = { ...select, cursorIndex: 4, options: [0, 1, 2, 3, 4, 5].map((i) => ({ index: i, label: `O${i}`, selected: i === 4 })) };
    expect(translateSemantic(lowCursor, { choose: 1 })).toEqual({ ok: true, bytes: UP + UP + UP + ENTER });
  });

  test("choose out of range → no-such-option", () => {
    expect(translateSemantic(select, { choose: 4 }).ok).toBe(false);
    expect(translateSemantic(select, { choose: 4 })).toMatchObject({ ok: false, code: "no-such-option" });
    expect(translateSemantic(select, { choose: -1 })).toMatchObject({ ok: false, code: "no-such-option" });
  });

  test("toggle flips only listed indexes", () => {
    expect(translateSemantic(multi, { toggle: [1] })).toEqual({ ok: true, bytes: DOWN + SPACE + ENTER });
    expect(translateSemantic(multi, { toggle: [2, 0] })).toEqual({
      ok: true,
      bytes: DOWN + DOWN + SPACE + UP + UP + SPACE + ENTER,
    });
    expect(translateSemantic(multi, { toggle: [] })).toEqual({ ok: true, bytes: ENTER });
  });

  test("non-integer choose/toggle → validation before other checks (M9 I20)", () => {
    expect(translateSemantic(select, { choose: 1.5 })).toMatchObject({ ok: false, code: "validation" });
    expect(translateSemantic(multi, { toggle: [1.5] })).toMatchObject({ ok: false, code: "validation" });
    expect(translateSemantic({ ...multi, cursorIndex: null }, { toggle: [1.5] })).toMatchObject({
      ok: false,
      code: "validation",
    });
  });

  test("toggle duplicate → validation; out-of-range → no-such-option", () => {
    expect(translateSemantic(multi, { toggle: [1, 1] })).toMatchObject({ ok: false, code: "validation" });
    expect(translateSemantic(multi, { toggle: [9] })).toMatchObject({ ok: false, code: "no-such-option" });
    expect(translateSemantic({ ...multi, cursorIndex: null }, { toggle: [1] })).toMatchObject({
      ok: false,
      code: "no-prompt",
    });
  });

  test("confirm default → bare enter, non-default → letter", () => {
    expect(translateSemantic(yesDefault, { confirm: true })).toEqual({ ok: true, bytes: ENTER });
    expect(translateSemantic(yesDefault, { confirm: false })).toEqual({ ok: true, bytes: "n" });
    expect(translateSemantic(noDefault, { confirm: false })).toEqual({ ok: true, bytes: ENTER });
    expect(translateSemantic(noDefault, { confirm: true })).toEqual({ ok: true, bytes: "y" });
  });

  test("answerText → text + enter", () => {
    expect(translateSemantic(text, { answerText: "ada" })).toEqual({ ok: true, bytes: "ada" + ENTER });
  });

  test("survey text answerText sends double CR; non-survey and survey select stay single CR (FIX9)", () => {
    const surveyText = detectPrompt([
      "? What would you like to do? Create a new repository on GitHub from scratch",
      "? Repository name",
    ]);
    expect(surveyText.kind).toBe("text");
    expect(surveyText.survey).toBe(true);
    expect(translateSemantic(surveyText, { answerText: "myrepo" })).toEqual({
      ok: true,
      bytes: "myrepo" + ENTER + ENTER,
    });

    const bashText = detectPrompt(["Name:", ""]);
    expect(bashText.kind).toBe("text");
    expect(bashText.survey).toBeUndefined();
    expect(translateSemantic(bashText, { answerText: "ada" })).toEqual({
      ok: true,
      bytes: "ada" + ENTER,
    });

    const surveySelect = detectPrompt([
      "? What would you like to do?  [Use arrows to move, space to select, type to filter]",
      "> Create a new repository on GitHub from scratch",
      "  Clone an existing repository",
    ]);
    expect(surveySelect.kind).toBe("select");
    expect(surveySelect.survey).toBe(true);
    expect(translateSemantic(surveySelect, { choose: 1 })).toEqual({
      ok: true,
      bytes: DOWN + ENTER,
    });
  });

  test("unknown, mismatch, and field-count errors", () => {
    const unknown: Prompt = { kind: "unknown", options: [], cursorIndex: null };
    expect(translateSemantic(unknown, { choose: 0 })).toMatchObject({ ok: false, code: "no-prompt" });
    expect(translateSemantic(yesDefault, { choose: 0 })).toMatchObject({ ok: false, code: "no-prompt" });
    expect(translateSemantic(select, { answerText: "x" })).toMatchObject({ ok: false, code: "no-prompt" });
    expect(translateSemantic(text, {})).toMatchObject({ ok: false, code: "validation" });
    expect(translateSemantic(text, { answerText: "a", confirm: false })).toMatchObject({
      ok: false,
      code: "validation",
    });
  });

  test("detected screens translate directly", () => {
    expect(translateSemantic(detectPrompt(clackSelect), { choose: 2 })).toEqual({
      ok: true,
      bytes: DOWN + DOWN + ENTER,
    });
    expect(translateSemantic(detectPrompt(clackMulti), { toggle: [2] })).toEqual({
      ok: true,
      bytes: DOWN + DOWN + SPACE + ENTER,
    });
    expect(translateSemantic(detectPrompt(inquirerCheckbox), { toggle: [1] })).toEqual({
      ok: true,
      bytes: DOWN + SPACE + ENTER,
    });
    expect(translateSemantic(detectPrompt(["Continue? [Y/n]"]), { confirm: false })).toEqual({
      ok: true,
      bytes: "n",
    });
  });
});
