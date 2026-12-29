export type PromptKind = "select" | "multiselect" | "confirm" | "text" | "unknown";

export interface PromptOption {
  index: number;
  label: string;
  selected: boolean;
}

export interface Prompt {
  kind: PromptKind;
  question?: string;
  options: PromptOption[];
  cursorIndex: number | null;
  default?: boolean; // confirm only
  survey?: boolean; // survey `?` prompts need double-CR on text submit (first CR swallowed)
}

export type SemanticAnswer = {
  choose?: number;
  toggle?: readonly number[];
  confirm?: boolean;
  answerText?: string;
};

export type TranslateResult =
  | { ok: true; bytes: string }
  | { ok: false; code: "no-prompt" | "no-such-option" | "validation"; message: string };

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const SPACE = " ";

const MAX_OPTIONS = 50;
const CLACK_HEADER_RE = /^\s*◆\s+(.*\S)\s*$/;
const CLACK_BLOCK_END_RE = /^\s*(?:◆|◇|└|▲)/;
const CLACK_SELECT_OPT_RE = /^\s*(?:│\s*)?([●○])\s+(.+)$/;
const CLACK_MULTI_OPT_RE = /^\s*(?:│\s*)?([◻◼])\s+(.+)$/;
const CLACK_CONFIRM_RE = /^\s*(?:│\s*)?([●○])\s*Yes\s*\/\s*([●○])\s*No\s*$/;
const RIGHT = "\x1b[C";
const CURSOR_RE = /^[❯>›*]/;
const CHECKBOX_RE = /(\[[ xX]\]|◯|⬤|✓)/;
const CHECKED_RE = /(\[[xX]\]|⬤|✓)/;
const HINT_RE = /(use (arrow|up.?down)|press enter|space.*toggle|toggle.*space|↑\/↓|↑↓)/i;
const GUTTER_ONLY_RE = /^[│┃|├└┌┐┘─\s]*$/;
const SURVEY_Q_RE = /^\s*\?\s+(\S.*)$/;
const SURVEY_HELP_RE = /\[?Use arrows/i;
const SURVEY_GT_RE = /^\s*>\s*(\S.*)$/;
const SURVEY_CONFIRM_RE = /\[Y\/n\]|\[y\/N\]|\(y\/n\)|Yes\/No/i;

function stripGutter(s: string): string {
  return s.trim().replace(/^[│┃|]\s*/, "").trim();
}

function isBlankish(s: string): boolean {
  return GUTTER_ONLY_RE.test(s.trim());
}

function isQuestionLine(s: string): boolean {
  return /[A-Za-z0-9]/.test(s) && /[:?]$/.test(s.trim());
}

// Nearest preceding line with real text, skipping blanks and box gutters.
function precedingQuestion(lines: readonly string[], before: number): string | undefined {
  for (let i = before - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || isBlankish(raw) || HINT_RE.test(raw)) continue;
    return stripGutter(raw);
  }
  return undefined;
}

// Bottom-anchored: the trailing block's last non-blank/non-gutter line must
// itself be a confirm marker (never a stale [Y/n] followed by plain output).
function confirmFrom(lines: readonly string[]): Prompt | undefined {
  let blockStart = lines.length - 1;
  while (blockStart > 0 && !isBlankish(lines[blockStart - 1]) && lines[blockStart - 1].trim() !== "") {
    blockStart--;
  }
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= blockStart; i--) {
    if (lines[i].trim() !== "" && !isBlankish(lines[i])) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return undefined;
  const line = lines[lastIdx].trim();
  if (
    CURSOR_RE.test(stripGutter(line)) ||
    CHECKBOX_RE.test(line) ||
    CLACK_MULTI_OPT_RE.test(line) ||
    CLACK_SELECT_OPT_RE.test(line)
  ) {
    return undefined;
  }
  let def: boolean | undefined;
  if (/\[Y\/n\]/.test(line)) def = true;
  else if (/\[y\/N\]/.test(line)) def = false;
  else if (/(y\/n)/i.test(line) || /Yes\/No/i.test(line)) def = true;
  if (def === undefined) return undefined;
  return { kind: "confirm", question: line, options: [], cursorIndex: null, default: def };
}

function multiselectFrom(lines: readonly string[]): Prompt | undefined {
  const glyphIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (CHECKBOX_RE.test(lines[i])) glyphIdx.push(i);
  }
  if (glyphIdx.length < 2 || glyphIdx.length > MAX_OPTIONS) return undefined;

  // Ignore a stray checkbox in a hint line; require real option rows.
  const optionRows = glyphIdx.filter((i) => !HINT_RE.test(lines[i]));
  if (optionRows.length < 2) return undefined;

  const options: PromptOption[] = [];
  let cursorIndex: number | null = null;
  for (let k = 0; k < optionRows.length; k++) {
    const i = optionRows[k];
    const line = stripGutter(lines[i]);
    const glyph = line.match(CHECKBOX_RE)![0];
    const label = line.slice(line.indexOf(glyph) + glyph.length).replace(CURSOR_RE, "").trim();
    if (CURSOR_RE.test(line) && cursorIndex === null) cursorIndex = k;
    options.push({ index: k, label, selected: CHECKED_RE.test(glyph) });
  }

  const question = precedingQuestion(lines, optionRows[0]);
  const prompt: Prompt = { kind: "multiselect", options, cursorIndex };
  if (question) prompt.question = question;
  return prompt;
}

// Fallback for space-to-toggle lists drawn without checkbox glyphs.
function toggleHintFrom(lines: readonly string[]): Prompt | undefined {
  const hint = lines.findIndex((l) => /space.*toggle|toggle.*space/i.test(l));
  if (hint < 0) return undefined;
  const marked = lines
    .map((l, i) => (i < hint && CURSOR_RE.test(stripGutter(l)) ? i : -1))
    .filter((i) => i >= 0);
  if (marked.length > 1) return undefined;

  const m = marked[0];
  let start = m >= 0 ? m : hint - 1;
  while (
    start > 0 &&
    hint - start < MAX_OPTIONS + 1 &&
    !isBlankish(lines[start - 1]) &&
    !HINT_RE.test(lines[start - 1]) &&
    !isQuestionLine(lines[start - 1])
  ) {
    start--;
  }
  if (start >= hint) return undefined;

  const options: PromptOption[] = [];
  for (let i = start; i < hint; i++) {
    if (isBlankish(lines[i]) || HINT_RE.test(lines[i]) || isQuestionLine(lines[i])) continue;
    const label = stripGutter(lines[i]).replace(CURSOR_RE, "").trim();
    if (label) options.push({ index: options.length, label, selected: false });
  }
  if (options.length < 2 || options.length > MAX_OPTIONS) return undefined;

  const found = m >= 0 ? options.findIndex((_, k) => start + k === m) : -1;
  const question = precedingQuestion(lines, start);
  const prompt: Prompt = { kind: "multiselect", options, cursorIndex: found >= 0 ? found : null };
  if (question) prompt.question = question;
  return prompt;
}

function selectFrom(lines: readonly string[]): Prompt | undefined {
  const marked = lines
    .map((l, i) => (CURSOR_RE.test(stripGutter(l)) ? i : -1))
    .filter((i) => i >= 0);
  if (marked.length !== 1) return undefined;
  const m = marked[0];

  let start = m;
  while (
    start > 0 &&
    m - start < MAX_OPTIONS + 1 &&
    !isBlankish(lines[start - 1]) &&
    !HINT_RE.test(lines[start - 1]) &&
    !isQuestionLine(lines[start - 1])
  ) {
    start--;
  }
  let end = m;
  while (
    end + 1 < lines.length &&
    end - start + 1 < MAX_OPTIONS + 1 &&
    !isBlankish(lines[end + 1]) &&
    !HINT_RE.test(lines[end + 1]) &&
    !isQuestionLine(lines[end + 1])
  ) {
    end++;
  }
  if (end - start + 1 < 2 || end - start + 1 > MAX_OPTIONS) return undefined;

  const cursorIndex = m - start;
  const options: PromptOption[] = [];
  for (let i = start; i <= end; i++) {
    const label = stripGutter(lines[i]).replace(CURSOR_RE, "").trim();
    if (!label) return undefined;
    options.push({ index: options.length, label, selected: options.length === cursorIndex });
  }

  const prompt: Prompt = { kind: "select", options, cursorIndex };
  const question = precedingQuestion(lines, start);
  if (question) prompt.question = question;
  return prompt;
}

function textFrom(
  lines: readonly string[],
  cursor?: { row: number; col: number },
): Prompt | undefined {
  const nonEmpty: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() && !isBlankish(lines[i])) nonEmpty.push(i);
  }
  if (nonEmpty.length === 0) return undefined;

  const lastIdx = nonEmpty[nonEmpty.length - 1];
  const last = lines[lastIdx].trim();
  let questionIdx = -1;
  if (isQuestionLine(last)) questionIdx = lastIdx;
  else if (nonEmpty.length >= 2) {
    const prevIdx = nonEmpty[nonEmpty.length - 2];
    if (isQuestionLine(lines[prevIdx].trim()) && isBlankish(last)) questionIdx = prevIdx;
  }
  if (questionIdx < 0) return undefined;
  // The question must be in the final block (no non-blank output after it), and
  // when a cursor is known it must corroborate an active input line: either on a
  // following answer/gutter row, or strictly past the question's end on its row.
  for (let i = questionIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && !isBlankish(lines[i])) return undefined;
  }
  if (cursor) {
    if (cursor.row < questionIdx) return undefined;
    if (cursor.row === questionIdx && cursor.col <= lines[questionIdx].trimEnd().length) {
      return undefined;
    }
  }
  return { kind: "text", question: lines[questionIdx].trim(), options: [], cursorIndex: null };
}

// Survey prompts (gh/inquirer "? question" with "> option" rows or a bare
// input row). Anchored on the LAST ? line; earlier ? lines are answered history.
// Cursor position is deliberately ignored: lines() trims trailing blanks, so
// the input line below a question is often absent from the screen array.
function surveyFrom(lines: readonly string[]): Prompt | undefined {
  let qIdx = -1;
  let question = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(SURVEY_Q_RE);
    if (m) {
      qIdx = i;
      question = m[1].trim().replace(/\s+\[Use arrows.*$/, "").trim();
      break;
    }
  }
  if (qIdx < 0) return undefined;
  // Bracketed y/n questions are confirm prompts, handled by confirmFrom.
  if (SURVEY_CONFIRM_RE.test(question)) return undefined;

  const scope: string[] = [];
  for (let i = qIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || isBlankish(line) || SURVEY_HELP_RE.test(line)) break;
    scope.push(line);
  }

  const options: PromptOption[] = [];
  let cursorIndex: number | null = null;
  for (let k = 0; k < scope.length; k++) {
    const line = scope[k];
    const gt = line.match(SURVEY_GT_RE);
    const indented = /^\s+\S/.test(line);
    if (!gt && !(indented && (k === 0 || options.length > 0))) break;
    if (gt) {
      if (cursorIndex !== null) return undefined;
      cursorIndex = options.length;
    }
    const label = (gt ? gt[1] : line.trim()).trim();
    if (!label) break;
    options.push({ index: options.length, label, selected: !!gt });
    if (options.length > MAX_OPTIONS) return undefined;
  }

  if (options.length >= 2) {
    if (cursorIndex === null) return undefined;
    return { kind: "select", question, options, cursorIndex, survey: true };
  }

  if (options.length === 0) {
    // Survey Input: question is the final non-blank line of the whole screen.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim() !== "" && !isBlankish(lines[i])) {
        return i === qIdx
          ? { kind: "text", question, options: [], cursorIndex: null, survey: true }
          : undefined;
      }
    }
  }
  return undefined;
}

// Clack prompts anchor on the last active ◆ header; prior answered prompts
// stay on screen as ◇ header + │ answer and must be ignored.
function clackFrom(
  lines: readonly string[],
  cursor?: { row: number; col: number },
): Prompt | undefined {
  let headerIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLACK_HEADER_RE.test(lines[i])) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return undefined;

  const headerText = lines[headerIdx].match(CLACK_HEADER_RE)![1].trim();
  const scope: Array<{ lineIdx: number; text: string }> = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (CLACK_BLOCK_END_RE.test(lines[i])) break;
    if (isBlankish(lines[i])) continue;
    scope.push({ lineIdx: i, text: lines[i] });
  }

  const questionFor = (beforeLineIdx: number): string => {
    const pre = scope
      .filter((r) => r.lineIdx < beforeLineIdx)
      .map((r) => stripGutter(r.text))
      .filter((t) => !!t && !HINT_RE.test(t));
    return pre.findLast((t) => /[?:]\s*$/.test(t)) ?? headerText;
  };

  // Clack log.info lines ("●  Looking for a script...") are bare glyphs at column 0,
  // not prompt options; only accept bare glyphs under a question-shaped header.
  const gutterOptionRe = /^\s*│/;
  const hasGutterOption = scope.some(
    (r) =>
      gutterOptionRe.test(r.text) &&
      (CLACK_CONFIRM_RE.test(r.text) ||
        CLACK_SELECT_OPT_RE.test(r.text) ||
        CLACK_MULTI_OPT_RE.test(r.text)),
  );
  const optionScope =
    hasGutterOption || /[?:]\s*$/.test(headerText)
      ? scope
      : [];

  const confirmRow = optionScope.find((r) => CLACK_CONFIRM_RE.test(r.text));
  if (confirmRow) {
    const m = confirmRow.text.match(CLACK_CONFIRM_RE)!;
    const yesSelected = m[1] === "●";
    return {
      kind: "confirm",
      question: questionFor(confirmRow.lineIdx),
      options: [
        { index: 0, label: "Yes", selected: yesSelected },
        { index: 1, label: "No", selected: !yesSelected },
      ],
      cursorIndex: yesSelected ? 0 : 1,
      default: yesSelected,
    };
  }

  const selects = optionScope.filter((r) => CLACK_SELECT_OPT_RE.test(r.text));
  const multis = optionScope.filter((r) => CLACK_MULTI_OPT_RE.test(r.text));
  if (selects.length > MAX_OPTIONS || multis.length > MAX_OPTIONS) {
    return { kind: "unknown", options: [], cursorIndex: null };
  }

  if (selects.length >= 2 && selects.length >= multis.length) {
    let cursorIndex: number | null = null;
    const options: PromptOption[] = selects.map((r, k) => {
      const m = r.text.match(CLACK_SELECT_OPT_RE)!;
      const selected = m[1] === "●";
      if (selected && cursorIndex === null) cursorIndex = k;
      return { index: k, label: m[2].trim(), selected };
    });
    const prompt: Prompt = { kind: "select", question: questionFor(selects[0].lineIdx), options, cursorIndex };
    return prompt;
  }

  if (multis.length >= 2) {
    const options: PromptOption[] = multis.map((r, k) => {
      const m = r.text.match(CLACK_MULTI_OPT_RE)!;
      return { index: k, label: m[2].trim(), selected: m[1] === "◼" };
    });
    const at = cursor ? multis.findIndex((r) => r.lineIdx === cursor.row) : -1;
    return {
      kind: "multiselect",
      question: questionFor(multis[0].lineIdx),
      options,
      cursorIndex: at >= 0 ? at : null,
    };
  }

  if (selects.length === 0 && multis.length === 0 && /[?:]\s*$/.test(headerText)) {
    return { kind: "text", question: headerText, options: [], cursorIndex: null };
  }
  return undefined;
}

export function detectPrompt(
  lines: readonly string[],
  cursor?: { row: number; col: number },
): Prompt {
  const empty: Prompt = { kind: "unknown", options: [], cursorIndex: null };
  if (!lines || lines.length === 0) return empty;

  // Option caps live inside the detectors, so a busy long screen with a small
  // prompt near the bottom is still detected.
  return (
    clackFrom(lines, cursor) ??
    surveyFrom(lines) ??
    confirmFrom(lines) ??
    multiselectFrom(lines) ??
    toggleHintFrom(lines) ??
    selectFrom(lines) ??
    textFrom(lines, cursor) ??
    empty
  );
}

type ErrorCode = "no-prompt" | "no-such-option" | "validation";

function fail(code: ErrorCode, message: string): TranslateResult {
  return { ok: false, code, message };
}

export function translateSemantic(prompt: Prompt, answer: SemanticAnswer): TranslateResult {
  const fields = [answer.choose, answer.toggle, answer.confirm, answer.answerText].filter(
    (v) => v !== undefined,
  );
  if (fields.length !== 1) return fail("validation", "exactly one answer field must be set");
  // Integer checks come before prompt-kind, duplicate and range checks for a uniform code.
  if (answer.choose !== undefined && !Number.isInteger(answer.choose)) {
    return fail("validation", "choose must be an integer");
  }
  if (answer.toggle !== undefined && answer.toggle.some((i) => !Number.isInteger(i))) {
    return fail("validation", "toggle indexes must be integers");
  }

  if (answer.choose !== undefined) {
    if (prompt.kind !== "select") return fail("no-prompt", "choose requires a select prompt");
    if (prompt.cursorIndex === null) return fail("no-prompt", "select cursor is unknown");
    const n = answer.choose;
    if (n < 0 || n >= prompt.options.length) return fail("no-such-option", `no option at index ${n}`);
    const diff = n - prompt.cursorIndex;
    const arrows = diff > 0 ? DOWN.repeat(diff) : UP.repeat(-diff);
    return { ok: true, bytes: arrows + ENTER };
  }

  if (answer.toggle !== undefined) {
    if (prompt.kind !== "multiselect") return fail("no-prompt", "toggle requires a multiselect prompt");
    if (prompt.cursorIndex === null) return fail("no-prompt", "multiselect cursor is unknown");
    const list = answer.toggle;
    if (new Set(list).size !== list.length) return fail("validation", "duplicate toggle index");
    for (const idx of list) {
      if (idx < 0 || idx >= prompt.options.length) {
        return fail("no-such-option", `no option at index ${idx}`);
      }
    }
    let cur = prompt.cursorIndex;
    let bytes = "";
    for (const idx of list) {
      const diff = idx - cur;
      bytes += diff > 0 ? DOWN.repeat(diff) : UP.repeat(-diff);
      bytes += SPACE;
      cur = idx;
    }
    return { ok: true, bytes: bytes + ENTER };
  }

  if (answer.confirm !== undefined) {
    if (prompt.kind !== "confirm") return fail("no-prompt", "confirm requires a confirm prompt");
    const def = prompt.default ?? true;
    if (answer.confirm === def) return { ok: true, bytes: ENTER };
    // Clack inline "● Yes / ○ No" toggles with arrow keys; bracketed [Y/n] uses letters.
    if (prompt.cursorIndex !== null) return { ok: true, bytes: RIGHT + ENTER };
    return { ok: true, bytes: answer.confirm ? "y" : "n" };
  }

  if (prompt.kind !== "text") return fail("no-prompt", "answerText requires a text prompt");
  // Survey Input swallows the first control byte after typing; send CR twice so
  // semantic answerText submits on the first try.
  return { ok: true, bytes: answer.answerText + ENTER + (prompt.survey ? ENTER : "") };
}
