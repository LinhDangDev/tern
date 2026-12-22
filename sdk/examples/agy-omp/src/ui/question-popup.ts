export interface InteractiveQuestionOption {
   index: number;
   label: string;
   recommended: boolean;
}

export interface InteractiveQuestion {
   question: string;
   options: InteractiveQuestionOption[];
   multiSelect: boolean;
}

export interface QuestionAnswerEntry {
   selected: number[];
   customText?: string;
}

export interface QuestionPopupState {
   questions: InteractiveQuestion[];
   activeIndex: number;
   cursorIndex: number;
   answers: Record<number, QuestionAnswerEntry>;
   editingCustom: boolean;
   customDraft: string;
}

function stripInlineMd(raw: string): string {
   return raw
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^\s*[-*•]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
}

function parseRecommended(rawLabel: string): { label: string; recommended: boolean } {
   let clean = rawLabel.trim();
   let recommended = false;

   const leading = /^\**\((?:recommended|khuyến nghị)\)\**\s*[:\-–—]?\s*/i.exec(clean);
   if (leading) {
      recommended = true;
      clean = clean.slice(leading[0].length).trim();
   }

   const trailing = /\s*\**\((?:recommended|khuyến nghị)\)\**\s*$/i.exec(clean);
   if (trailing) {
      recommended = true;
      clean = clean.slice(0, trailing.index).trim();
   }

   return { label: stripInlineMd(clean), recommended };
}

function isMultiSelectPrompt(questionText: string): boolean {
   return /(?:select\s+all|multiple|multi[- ]?select|chọn\s+nhiều|nhiều\s+lựa\s+chọn|có\s+thể\s+chọn\s+nhiều|từ\s+2\s+lựa\s+chọn)/i.test(
      questionText
   );
}

function parseOptionLine(
   line: string
): { num: number; label: string; recommended: boolean; hasCheckbox: boolean } | null {
   // Match: `• [1] Option`, `- [1] Option`, `[1] Option`, `1. Option`, `1) Option`, `- [ ] [1] Option`
   let m = /^\s*(?:[-*•]\s*)?(?:(\[[ xX]?\])\s*)?\[(\d{1,2})\]\s+(.+)$/.exec(line);
   if (m) {
      const num = Number.parseInt(m[2]!, 10);
      if (!Number.isFinite(num) || num < 1) return null;
      const { label, recommended } = parseRecommended(m[3]!);
      if (!label) return null;
      return { num, label, recommended, hasCheckbox: Boolean(m[1]) };
   }

   m = /^\s*(?:[-*•]\s*)?(\d{1,2})[.)]\s+(.+)$/.exec(line);
   if (m) {
      const num = Number.parseInt(m[1]!, 10);
      if (!Number.isFinite(num) || num < 1) return null;
      const { label, recommended } = parseRecommended(m[2]!);
      if (!label) return null;
      return { num, label, recommended, hasCheckbox: false };
   }

   return null;
}

function isQuestionHeaderLine(line: string): boolean {
   const clean = stripInlineMd(line.replace(/^#{1,6}\s+/, ''));
   if (!clean || clean.length < 6) return false;
   if (/^\s*[-*•]\s/.test(line) && !clean.endsWith('?')) return false;
   if (/^\s*```/.test(line) || /^\s*>/.test(line) || /^\s*\|/.test(line)) return false;
   return clean.endsWith('?') || clean.endsWith(':');
}

function extractFromToolCalls(
   toolCalls: Array<{ name?: string; rawInput?: unknown }>
): InteractiveQuestion[] {
   for (let i = toolCalls.length - 1; i >= 0; i--) {
      const tc = toolCalls[i]!;
      const name = (tc.name ?? '').toLowerCase();
      if (!name.includes('ask_question') && !name.includes('askuserquestion')) continue;
      if (!tc.rawInput || typeof tc.rawInput !== 'object' || Array.isArray(tc.rawInput)) continue;
      const qs = (tc.rawInput as { questions?: unknown }).questions;
      if (!Array.isArray(qs) || qs.length === 0) continue;

      const parsed: InteractiveQuestion[] = [];
      for (const q of qs) {
         if (!q || typeof q !== 'object') continue;
         const qObj = q as {
            question?: unknown;
            options?: unknown;
            is_multi_select?: unknown;
            multiSelect?: unknown;
         };
         const qText = typeof qObj.question === 'string' ? qObj.question.trim() : '';
         if (!qText || !Array.isArray(qObj.options) || qObj.options.length < 2) continue;

         const options: InteractiveQuestionOption[] = [];
         qObj.options.forEach((rawOpt, idx) => {
            const str =
               typeof rawOpt === 'string'
                  ? rawOpt
                  : rawOpt &&
                      typeof rawOpt === 'object' &&
                      typeof (rawOpt as { label?: unknown }).label === 'string'
                    ? (rawOpt as { label: string }).label
                    : '';
            if (!str.trim()) return;
            const { label, recommended } = parseRecommended(str);
            options.push({ index: idx + 1, label, recommended });
         });

         if (options.length >= 2) {
            parsed.push({
               question: qText,
               options,
               multiSelect: Boolean(
                  qObj.is_multi_select ?? qObj.multiSelect ?? isMultiSelectPrompt(qText)
               ),
            });
         }
      }
      if (parsed.length > 0) return parsed;
   }
   return [];
}

/**
 * Detects interactive single/multi-choice questions from tool calls (`ask_question`) or from
 * Antigravity's numbered/bulleted prompt options at the tail of an assistant reply.
 */
export function extractInteractiveQuestions(
   replyText: string,
   toolCalls: Array<{ name?: string; rawInput?: unknown }> = []
): InteractiveQuestion[] {
   const fromTools = extractFromToolCalls(toolCalls);
   if (fromTools.length > 0) return fromTools;

   if (!replyText.trim()) return [];
   const rawLines = replyText.split(/\r?\n/);

   // Track fenced code blocks so options inside markdown snippets are never parsed as questions
   const inFence = new Array<boolean>(rawLines.length).fill(false);
   let fenced = false;
   for (let i = 0; i < rawLines.length; i++) {
      if (/^\s*(?:```|~~~)/.test(rawLines[i]!)) {
         inFence[i] = true;
         fenced = !fenced;
         continue;
      }
      inFence[i] = fenced;
   }

   const found: Array<{ q: InteractiveQuestion; lastLineIdx: number }> = [];
   let i = 0;
   while (i < rawLines.length) {
      if (inFence[i]) {
         i++;
         continue;
      }

      const line = rawLines[i]!.trim();
      if (!isQuestionHeaderLine(line)) {
         i++;
         continue;
      }

      // Look ahead across optional blank line for >=2 numbered options
      let j = i + 1;
      while (j < rawLines.length && !inFence[j] && rawLines[j]!.trim() === '') {
         j++;
      }

      const opts: InteractiveQuestionOption[] = [];
      let anyCheckbox = false;
      let lastOptLine = i;
      while (j < rawLines.length && !inFence[j]) {
         const candidate = rawLines[j]!.trim();
         if (!candidate) {
            // Allow at most 1 blank line inside the option block if next line is still an option
            if (j + 1 < rawLines.length && !inFence[j + 1] && parseOptionLine(rawLines[j + 1]!)) {
               j++;
               continue;
            }
            break;
         }
         const opt = parseOptionLine(candidate);
         if (!opt) break;
         if (opt.hasCheckbox) anyCheckbox = true;
         opts.push({ index: opt.num, label: opt.label, recommended: opt.recommended });
         lastOptLine = j;
         j++;
      }

      if (opts.length >= 2) {
         const question = stripInlineMd(line.replace(/^#{1,6}\s+/, ''));
         found.push({
            q: {
               question,
               options: opts,
               multiSelect: anyCheckbox || isMultiSelectPrompt(question),
            },
            lastLineIdx: lastOptLine,
         });
         i = lastOptLine + 1;
         continue;
      }

      i++;
   }

   if (found.length === 0) return [];

   // Only trigger popup when the question group sits at the end of the reply
   // (at most 2 brief trailing lines, e.g., "Chọn số bạn muốn...").
   const lastEnd = found[found.length - 1]!.lastLineIdx;
   const trailingNonEmpty = rawLines
      .slice(lastEnd + 1)
      .filter((l, idx) => !inFence[lastEnd + 1 + idx] && l.trim().length > 0);
   if (trailingNonEmpty.length > 2 || trailingNonEmpty.some(l => l.trim().length > 140)) {
      return [];
   }

   return found.map(entry => entry.q);
}

export function createQuestionPopupState(questions: InteractiveQuestion[]): QuestionPopupState {
   const answers: Record<number, QuestionAnswerEntry> = {};
   questions.forEach((q, idx) => {
      const recIdx = q.options.findIndex(o => o.recommended);
      if (!q.multiSelect && recIdx >= 0) {
         answers[idx] = { selected: [recIdx] };
      } else {
         answers[idx] = { selected: [] };
      }
   });

   const firstRec = questions[0]?.options.findIndex(o => o.recommended) ?? -1;
   return {
      questions,
      activeIndex: 0,
      cursorIndex: firstRec >= 0 ? firstRec : 0,
      answers,
      editingCustom: false,
      customDraft: '',
   };
}

export function isQuestionAnswered(state: QuestionPopupState, qIdx: number): boolean {
   const ans = state.answers[qIdx];
   if (!ans) return false;
   return ans.selected.length > 0 || Boolean(ans.customText && ans.customText.trim().length > 0);
}

export function getActiveQuestion(state: QuestionPopupState): InteractiveQuestion {
   return state.questions[state.activeIndex] ?? state.questions[0]!;
}

/**
 * Applies selecting/toggling option `optionIdx` on the active question.
 * `optionIdx === q.options.length` activates the "Other (custom answer)" row.
 */
export function applyQuestionOptionAction(
   state: QuestionPopupState,
   optionIdx: number
): { state: QuestionPopupState; submitNow: boolean } {
   const qIdx = state.activeIndex;
   const q = getActiveQuestion(state);

   // "Other..." custom text row
   if (optionIdx === q.options.length) {
      const existingCustom = state.answers[qIdx]?.customText ?? '';
      return {
         state: {
            ...state,
            cursorIndex: optionIdx,
            editingCustom: true,
            customDraft: existingCustom,
         },
         submitNow: false,
      };
   }

   if (optionIdx < 0 || optionIdx >= q.options.length) {
      return { state, submitNow: false };
   }

   const prev = state.answers[qIdx] ?? { selected: [] };
   if (q.multiSelect) {
      const exists = prev.selected.includes(optionIdx);
      const nextSelected = exists
         ? prev.selected.filter(x => x !== optionIdx)
         : [...prev.selected, optionIdx].sort((a, b) => a - b);
      return {
         state: {
            ...state,
            cursorIndex: optionIdx,
            answers: {
               ...state.answers,
               [qIdx]: { selected: nextSelected },
            },
         },
         submitNow: false,
      };
   }

   // Single-select: save choice and advance to next question or submit if on last question
   const nextAnswers = {
      ...state.answers,
      [qIdx]: { selected: [optionIdx] },
   };
   if (qIdx < state.questions.length - 1) {
      const nextIdx = qIdx + 1;
      const nextQ = state.questions[nextIdx]!;
      const nextSaved = nextAnswers[nextIdx]?.selected[0];
      const nextRec = nextQ.options.findIndex(o => o.recommended);
      return {
         state: {
            ...state,
            activeIndex: nextIdx,
            cursorIndex: nextSaved ?? (nextRec >= 0 ? nextRec : 0),
            answers: nextAnswers,
            editingCustom: false,
            customDraft: '',
         },
         submitNow: false,
      };
   }

   return {
      state: {
         ...state,
         cursorIndex: optionIdx,
         answers: nextAnswers,
         editingCustom: false,
      },
      submitNow: true,
   };
}

export function commitCustomQuestionAnswer(state: QuestionPopupState): {
   state: QuestionPopupState;
   submitNow: boolean;
} {
   const txt = state.customDraft.trim();
   if (!txt) {
      return {
         state: { ...state, editingCustom: false, customDraft: '' },
         submitNow: false,
      };
   }

   const qIdx = state.activeIndex;
   const nextAnswers = {
      ...state.answers,
      [qIdx]: { selected: [], customText: txt },
   };

   if (qIdx < state.questions.length - 1) {
      const nextIdx = qIdx + 1;
      const nextQ = state.questions[nextIdx]!;
      const nextSaved = nextAnswers[nextIdx]?.selected[0];
      const nextRec = nextQ.options.findIndex(o => o.recommended);
      return {
         state: {
            ...state,
            activeIndex: nextIdx,
            cursorIndex: nextSaved ?? (nextRec >= 0 ? nextRec : 0),
            answers: nextAnswers,
            editingCustom: false,
            customDraft: '',
         },
         submitNow: false,
      };
   }

   return {
      state: {
         ...state,
         answers: nextAnswers,
         editingCustom: false,
         customDraft: '',
      },
      submitNow: true,
   };
}

export function formatQuestionAnswers(state: QuestionPopupState): string {
   const lines: string[] = [];
   state.questions.forEach((q, qIdx) => {
      const ans = state.answers[qIdx];
      let replyPart = '';
      if (ans?.customText?.trim()) {
         replyPart = ans.customText.trim();
      } else if (ans && ans.selected.length > 0) {
         replyPart = ans.selected
            .map(optIdx => {
               const opt = q.options[optIdx];
               return opt ? `[${opt.index}] ${opt.label}` : `[${optIdx + 1}]`;
            })
            .join('; ');
      } else {
         const rec = q.options.find(o => o.recommended) ?? q.options[0];
         replyPart = rec ? `[${rec.index}] ${rec.label}` : '';
      }

      if (state.questions.length === 1) {
         lines.push(replyPart);
      } else {
         lines.push(`${qIdx + 1}. ${q.question} -> ${replyPart}`);
      }
   });
   return lines.join('\n');
}

/**
 * Expands quick selection commands in ACP proxy (e.g. `/pick 1 2` or `/1`) into full
 * human-readable answers referencing the last pending interactive questions.
 */
export function expandQuickPickCommand(
   arg: string,
   questions: InteractiveQuestion[]
): string | null {
   if (questions.length === 0) return null;
   const trimmed = arg.trim();
   if (!trimmed) return null;

   const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
   if (tokens.length === 1 && questions.length === 1) {
      const q = questions[0]!;
      const idx = Number.parseInt(tokens[0]!, 10);
      if (Number.isFinite(idx)) {
         const opt = q.options.find(o => o.index === idx) ?? q.options[idx - 1];
         if (opt) return `[${opt.index}] ${opt.label}`;
      }
      return trimmed;
   }

   if (tokens.length === questions.length && tokens.every(t => /^\d+$/.test(t))) {
      return questions
         .map((q, qIdx) => {
            const idx = Number.parseInt(tokens[qIdx]!, 10);
            const opt = q.options.find(o => o.index === idx) ?? q.options[idx - 1];
            const chosen = opt ? `[${opt.index}] ${opt.label}` : `[${idx}]`;
            return `${qIdx + 1}. ${q.question} -> ${chosen}`;
         })
         .join('\n');
   }

   return trimmed;
}
