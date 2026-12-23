import {
   type AgyQuotaSnapshot,
   formatQuotaResetLabel,
   formatResetCountdown,
   selectActiveQuotaGroup,
} from '../acp/agy-usage.ts';
import type { AcpAvailableCommand, AcpPermissionOption, AcpUsageUpdate } from '../acp/types.ts';
import { fuzzyMatch } from '../editor/files.ts';
import type { CompletionTrigger } from '../editor/state.ts';
import type { TspNode } from '../tsp/types.ts';
import { DRAFT_EDITOR_ID, formatCompact } from './composer.ts';
import type { DiffHunk } from './diff-util.ts';
import { buildPrefsNode, type PrefsBuildContext, type PrefsState } from './prefs.ts';
import {
   getActiveQuestion,
   isQuestionAnswered,
   type QuestionPopupState,
} from './question-popup.ts';

export interface PickerScope {
   id: string;
   label: string;
   group?: string;
   icon?: string;
   dot?: string;
   count?: number;
   mark?: { text: string; seed?: string; icon?: string };
   disabled?: boolean | string;
}

export interface PickerTab {
   id: string;
   label: string;
   count?: number;
}

export interface PickerColumn {
   id: string;
   format: string;
   head?: string;
   priority?: number;
   min?: number;
}

export interface PickerConfirm {
   text: string;
   act?: string;
   label?: string;
}

export interface ContextPanelData {
   sessionId: string | null;
   cwd: string;
   modelLabel: string;
   effortLabel: string | null;
   modeLabel: string;
   isOrchestrator: boolean;
   orchestratorSummary: string;
   usage: AcpUsageUpdate | null;
   turnCount: number;
   skillCount: number;
   toolCount: number;
}

export interface UsagePanelData {
   snapshot: AgyQuotaSnapshot | null;
   loading: boolean;
   activeModelLabel: string;
   sessionUsage: AcpUsageUpdate | null;
   turnCount: number;
   now: number;
}

export interface PickerItemData {
   id: string;
   label: string;
   detail?: string;
   title?: string;
   group?: string;
   icon?: string;
   mark?: { text: string; seed?: string; icon?: string };
   badges?: Array<{ text: string; tone?: string; title?: string }>;
   chips?: Array<{ text: string; on?: boolean; auto?: boolean; dot?: string }>;
   dot?: string;
   disabled?: true | string;
   scopeId?: string;
   scopeIds?: string[];
   mono?: boolean;
   facts?: Record<string, unknown>;
   hits?: Array<[number, number]>;
   instant?: boolean;
   value?: string;
   tone?: string;
   hint?: string[];
   insertText?: string;
   keepOpen?: boolean;
}

export interface EffortLevelBar {
   steps: Array<{ id: string; label: string }>;
   value: string;
}

export type ModalPickerKind =
   | 'model'
   | 'mode'
   | 'effort'
   | 'sessions'
   | 'config'
   | 'config-option'
   | 'skills'
   | 'orchestrator-menu'
   | 'orchestrator-planner'
   | 'orchestrator-executor'
   | 'orchestrator-preset'
   | 'queue'
   | 'rewind'
   | 'auth';

export interface ModalPickerState {
   kind: ModalPickerKind;
   title: string;
   subtitle?: string;
   noun: string;
   query: string;
   selectedId: string | null;
   currentId: string | null;
   loading: boolean;
   error: string | null;
   items: PickerItemData[];
   level?: EffortLevelBar;
   allFolders?: boolean;
   configId?: string;
   scopes?: PickerScope[];
   scope?: string;
   scopeStyle?: 'column' | 'rail';
   tabs?: PickerTab[];
   tab?: string;
   columns?: PickerColumn[];
   previewMode?: 'side' | 'aside' | 'below' | 'none';
   previewChildren?: TspNode[];
   confirm?: PickerConfirm;
   customActions?: Array<Record<string, unknown>>;
}

export interface CompletionPopupState {
   trigger: CompletionTrigger;
   items: PickerItemData[];
   selectedId: string | null;
   /** When true, items are already ranked/filtered with hit spans & groups */
   preFiltered?: boolean;
   /** Custom picker noun ("commands", "skills", "flags", "files") */
   noun?: string;
   /** Footer status line inside `omp.select` (e.g. count & key hints) */
   statusText?: string;
   /** Scope pills for OMP scope-bar autocomplete */
   scopes?: PickerScope[];
   scope?: string;
}

export interface PermissionOverlayData {
   toolCallId: string;
   title: string;
   detailCode?: { text: string; lang: string };
   detailDiff?: { hunks: DiffHunk[]; lang?: string };
   options: AcpPermissionOption[];
}

export type ActiveOverlay =
   | { type: 'none' }
   | { type: 'picker'; state: ModalPickerState }
   | { type: 'prefs'; state: PrefsState }
   | { type: 'question'; state: QuestionPopupState }
   | { type: 'context'; data: ContextPanelData }
   | { type: 'usage'; data: UsagePanelData }
   | { type: 'help' };

export interface LayerContext {
   overlay: ActiveOverlay;
   completion: CompletionPopupState | null;
   permission: PermissionOverlayData | null;
   acpCommands?: AcpAvailableCommand[];
   prefsContext?: PrefsBuildContext;
   autocompleteStyle?: 'bar' | 'list';
}

export const COMPLETE_LIST_ID = 'layer.complete.select.list';
export const COMPLETE_ITEM_PREFIX = `${COMPLETE_LIST_ID}.`;

export function computeGhostText(comp: CompletionPopupState | null): string | undefined {
   if (!comp || comp.items.length === 0) return undefined;
   const chosen = comp.items.find(it => it.id === comp.selectedId) ?? comp.items[0];
   if (!chosen) return undefined;

   const query = comp.trigger.query;
   if (!query) return undefined;

   if (chosen.keepOpen && chosen.insertText) {
      const raw =
         comp.trigger.kind === 'slash' ? chosen.insertText.replace(/^\//, '') : chosen.insertText;
      if (raw.toLowerCase().startsWith(query.toLowerCase())) {
         return raw.slice(query.length);
      }
      return undefined;
   }

   if (comp.trigger.kind === 'file' && chosen.insertText?.startsWith('@')) {
      const fullRel = chosen.insertText.slice(1).trimEnd();
      if (fullRel.toLowerCase().startsWith(query.toLowerCase())) {
         return `${fullRel.slice(query.length)} `;
      }
   }

   const candidate = comp.trigger.kind === 'slash' ? chosen.label.replace(/^\//, '') : chosen.label;
   if (candidate.toLowerCase().startsWith(query.toLowerCase())) {
      return `${candidate.slice(query.length)} `;
   }
   return undefined;
}

/**
 * Computes OMP-style faint inline argument ghost hint when a slash command is
 * already entered followed by trailing space (e.g. `/ck:cook ` -> `[--interactive | ...] <task>`).
 */
export function computeInlineArgHint(
   draftText: string,
   cursor: number,
   getInputHint: (cmd: string) => string | undefined
): string | undefined {
   if (cursor !== draftText.length) return undefined;
   const m = /^\/([A-Za-z0-9_:-]+)\s+$/.exec(draftText);
   if (!m?.[1]) return undefined;
   return getInputHint(m[1]);
}

export function buildLayerRegion(ctx: LayerContext): TspNode {
   const children: TspNode[] = [];
   const acStyle = ctx.autocompleteStyle ?? 'list';

   if (ctx.permission) {
      children.push(buildPermissionOverlay(ctx.permission));
   } else if (ctx.overlay.type === 'question') {
      children.push(buildQuestionOverlay(ctx.overlay.state));
   } else if (ctx.overlay.type === 'prefs' && ctx.prefsContext) {
      children.push(buildPrefsNode(ctx.overlay.state, ctx.prefsContext));
   } else if (ctx.overlay.type === 'context') {
      children.push(buildContextOverlay(ctx.overlay.data));
   } else if (ctx.overlay.type === 'usage') {
      children.push(buildUsageOverlay(ctx.overlay.data));
   } else if (ctx.overlay.type === 'picker') {
      children.push(buildModalPicker(ctx.overlay.state));
   } else if (ctx.overlay.type === 'help') {
      children.push(buildHelpOverlay(ctx.acpCommands ?? []));
   } else if (
      ctx.completion &&
      (ctx.completion.items.length > 0 ||
         (acStyle === 'bar' && (ctx.completion.scopes?.length ?? 0) > 0))
   ) {
      children.push(buildCompletionOverlay(ctx.completion, acStyle));
   }

   return {
      id: 'layer',
      k: 'col',
      c: children,
   };
}

function buildQuestionOverlay(state: QuestionPopupState): TspNode {
   const qIdx = state.activeIndex;
   const q = getActiveQuestion(state);
   const ans = state.answers[qIdx] ?? { selected: [] };

   const headerRowChildren: TspNode[] = [
      {
         id: 'layer.question.head.icon',
         k: 'icon',
         p: { name: 'help', key: 'icon', tone: 'accent' },
      },
      {
         id: 'layer.question.head.title',
         k: 'text',
         p: {
            key: 'title',
            spans: [
               {
                  t:
                     state.questions.length > 1
                        ? `Question ${qIdx + 1} of ${state.questions.length}`
                        : 'Choose an option',
                  s: 'strong',
               },
            ],
         },
      },
      {
         id: 'layer.question.head.fill',
         k: 'spacer',
         p: { grow: 1, key: 'fill' },
      },
      {
         id: 'layer.question.head.kind',
         k: 'badge',
         p: {
            key: 'kind',
            text: q.multiSelect ? 'Multi-select' : 'Single select',
            tone: q.multiSelect ? 'warning' : 'info',
         },
      },
   ];

   const bodyChildren: TspNode[] = [
      {
         id: 'layer.question.head',
         k: 'row',
         p: { align: 'center', gap: 'sm', key: 'head' },
         c: headerRowChildren,
      },
   ];

   // Question tabs when multiple questions are presented together
   if (state.questions.length > 1) {
      const tabNodes: TspNode[] = state.questions.map((_, idx) => {
         const active = idx === qIdx;
         const done = isQuestionAnswered(state, idx);
         return {
            id: `layer.question.tabs.${idx}`,
            k: 'row',
            p: {
               align: 'center',
               gap: 'xs',
               key: `tab-${idx}`,
               role: 'omp.btn',
               tone: active ? 'accent' : done ? 'success' : 'muted',
               actions: { click: `q-tab:${idx}` },
            },
            c: [
               {
                  id: `layer.question.tabs.${idx}.lbl`,
                  k: 'text',
                  p: {
                     key: 'lbl',
                     spans: [
                        { t: `${done ? '✓ ' : ''}Q${idx + 1}`, s: active ? 'strong' : undefined },
                     ],
                  },
               },
            ],
         };
      });

      bodyChildren.push({
         id: 'layer.question.tabs',
         k: 'row',
         p: { align: 'center', gap: 'sm', key: 'tabs', wrap: true },
         c: tabNodes,
      });
   }

   bodyChildren.push({
      id: 'layer.question.prompt',
      k: 'md',
      p: {
         key: 'prompt',
         text: q.question,
         role: 'omp.ask.question',
      },
   });

   const optionNodes: TspNode[] = q.options.map((opt, idx) => {
      const isSelected = ans.selected.includes(idx);
      const isCursor = state.cursorIndex === idx;
      const marker = q.multiSelect ? (isSelected ? '☑' : '☐') : isSelected ? '◉' : '○';

      const rowKids: TspNode[] = [
         {
            id: `layer.question.opt.${idx}.key`,
            k: 'kbd',
            p: { keys: [String(opt.index)], key: 'key' },
         },
         {
            id: `layer.question.opt.${idx}.mark`,
            k: 'text',
            p: {
               key: 'mark',
               spans: [{ t: marker, s: isSelected ? 'accent' : 'dim' }],
            },
         },
         {
            id: `layer.question.opt.${idx}.label`,
            k: 'text',
            p: {
               key: 'label',
               grow: 1,
               wrap: 'word',
               spans: [
                  {
                     t: opt.label,
                     ...(isCursor || isSelected ? { s: 'strong' } : {}),
                  },
               ],
            },
         },
      ];

      if (opt.recommended) {
         rowKids.push({
            id: `layer.question.opt.${idx}.rec`,
            k: 'badge',
            p: { key: 'rec', text: 'Recommended', tone: 'success' },
         });
      }

      return {
         id: `layer.question.opt.${idx}`,
         k: 'row',
         p: {
            align: 'center',
            gap: 'sm',
            key: `opt-${idx}`,
            role: isCursor ? 'omp.ask.option.active' : 'omp.ask.option',
            ...(isCursor ? { tone: 'accent' } : isSelected ? { tone: 'info' } : {}),
            actions: { click: `q-pick:${idx}` },
         },
         c: rowKids,
      };
   });

   // Final "Other" custom text option
   const otherIdx = q.options.length;
   const otherCursor = state.cursorIndex === otherIdx;
   const otherSelected = Boolean(ans.customText && ans.customText.trim().length > 0);
   const otherLabel = state.editingCustom
      ? `Type custom answer: ${state.customDraft}▏`
      : otherSelected
        ? `Other: ${ans.customText}`
        : 'Other — type custom answer…';

   optionNodes.push({
      id: `layer.question.opt.${otherIdx}`,
      k: 'row',
      p: {
         align: 'center',
         gap: 'sm',
         key: `opt-${otherIdx}`,
         role: otherCursor || state.editingCustom ? 'omp.ask.option.active' : 'omp.ask.option',
         ...(otherCursor || state.editingCustom ? { tone: 'accent' } : {}),
         actions: { click: 'q-other' },
      },
      c: [
         {
            id: `layer.question.opt.${otherIdx}.key`,
            k: 'kbd',
            p: { keys: [String(otherIdx + 1)], key: 'key' },
         },
         {
            id: `layer.question.opt.${otherIdx}.mark`,
            k: 'text',
            p: {
               key: 'mark',
               spans: [
                  {
                     t: otherSelected || state.editingCustom ? '✎' : '○',
                     s: otherSelected ? 'accent' : 'dim',
                  },
               ],
            },
         },
         {
            id: `layer.question.opt.${otherIdx}.label`,
            k: 'text',
            p: {
               key: 'label',
               grow: 1,
               wrap: 'word',
               spans: [
                  {
                     t: otherLabel,
                     ...(state.editingCustom || otherSelected ? { s: 'strong' } : { s: 'muted' }),
                  },
               ],
            },
         },
      ],
   });

   bodyChildren.push({
      id: 'layer.question.options',
      k: 'col',
      p: { gap: 'xs', key: 'options' },
      c: optionNodes,
   });

   const footChildren: TspNode[] = [
      {
         id: 'layer.question.foot.dismiss',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'dismiss',
            role: 'omp.btn',
            title: 'Dismiss (reopen with /answer)  escape',
            actions: { click: 'q-dismiss' },
         },
         c: [
            {
               id: 'layer.question.foot.dismiss.label',
               k: 'text',
               p: { text: 'Dismiss', key: 'label' },
            },
            {
               id: 'layer.question.foot.dismiss.keys',
               k: 'kbd',
               p: { keys: ['escape'], key: 'keys' },
            },
         ],
      },
      { id: 'layer.question.foot.fill', k: 'spacer', p: { grow: 1, key: 'fill' } },
   ];

   if (state.questions.length > 1) {
      footChildren.push(
         {
            id: 'layer.question.foot.prev',
            k: 'row',
            p: {
               align: 'center',
               gap: 'xs',
               key: 'prev',
               role: 'omp.btn',
               actions: { click: 'q-prev' },
            },
            c: [
               {
                  id: 'layer.question.foot.prev.keys',
                  k: 'kbd',
                  p: { keys: ['left'], key: 'keys' },
               },
               {
                  id: 'layer.question.foot.prev.label',
                  k: 'text',
                  p: { text: 'Prev', key: 'label' },
               },
            ],
         },
         {
            id: 'layer.question.foot.next',
            k: 'row',
            p: {
               align: 'center',
               gap: 'xs',
               key: 'next',
               role: 'omp.btn',
               actions: { click: 'q-next' },
            },
            c: [
               {
                  id: 'layer.question.foot.next.label',
                  k: 'text',
                  p: { text: 'Next', key: 'label' },
               },
               {
                  id: 'layer.question.foot.next.keys',
                  k: 'kbd',
                  p: { keys: ['right'], key: 'keys' },
               },
            ],
         }
      );
   }

   if (q.multiSelect && !state.editingCustom) {
      footChildren.push({
         id: 'layer.question.foot.toggle',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'toggle',
            role: 'omp.btn',
            actions: { click: `q-pick:${state.cursorIndex}` },
         },
         c: [
            {
               id: 'layer.question.foot.toggle.label',
               k: 'text',
               p: { text: 'Toggle', key: 'label' },
            },
            {
               id: 'layer.question.foot.toggle.keys',
               k: 'kbd',
               p: { keys: ['space'], key: 'keys' },
            },
         ],
      });
   }

   const submitText = state.editingCustom
      ? 'Save & continue'
      : state.questions.length > 1 && qIdx < state.questions.length - 1
        ? 'Confirm & Submit All'
        : 'Submit Answer';

   footChildren.push({
      id: 'layer.question.foot.submit',
      k: 'row',
      p: {
         align: 'center',
         gap: 'xs',
         key: 'submit',
         role: 'omp.btn',
         tone: 'accent',
         actions: { click: 'q-submit' },
      },
      c: [
         {
            id: 'layer.question.foot.submit.label',
            k: 'text',
            p: { text: submitText, key: 'label' },
         },
         { id: 'layer.question.foot.submit.keys', k: 'kbd', p: { keys: ['enter'], key: 'keys' } },
      ],
   });

   return {
      id: 'layer.question',
      k: 'overlay',
      p: {
         anchor: 'bottom',
         size: 'lg',
         modal: true,
         key: 'question',
         role: 'omp.overlay.question',
         foot: 'layer.question.foot',
      },
      c: [
         {
            id: 'layer.question.body',
            k: 'col',
            p: { gap: 'md', key: 'body' },
            c: bodyChildren,
         },
         {
            id: 'layer.question.foot',
            k: 'row',
            p: { align: 'center', gap: 'sm', key: 'foot', role: 'omp.actions' },
            c: footChildren,
         },
      ],
   };
}

function buildPermissionOverlay(perm: PermissionOverlayData): TspNode {
   const bodyChildren: TspNode[] = [
      {
         id: 'layer.permission.body.question',
         k: 'md',
         p: {
            text: perm.title || 'Allow tool execution?',
            key: 'question',
            role: 'omp.ask.question',
         },
      },
   ];

   if (perm.detailDiff && perm.detailDiff.hunks.length > 0) {
      bodyChildren.push({
         id: 'layer.permission.body.detail',
         k: 'diff',
         p: {
            key: 'detail',
            hunks: perm.detailDiff.hunks,
            ...(perm.detailDiff.lang ? { lang: perm.detailDiff.lang } : {}),
         },
      });
   } else if (perm.detailCode && perm.detailCode.text) {
      bodyChildren.push({
         id: 'layer.permission.body.detail',
         k: 'code',
         p: {
            text: perm.detailCode.text,
            key: 'detail',
            lang: perm.detailCode.lang,
         },
      });
   }

   const allowOpts = perm.options.filter(
      o => o.kind !== 'reject_once' && o.kind !== 'reject_always'
   );
   const primaryAllow = allowOpts.find(o => o.kind === 'allow_once') ?? allowOpts[0];
   const secondaryAllows = allowOpts.filter(o => o !== primaryAllow);

   const footChildren: TspNode[] = [
      {
         id: 'layer.permission.foot.fill',
         k: 'spacer',
         p: { grow: 1, key: 'fill' },
      },
      {
         id: 'layer.permission.foot.deny',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'deny',
            role: 'omp.btn',
            title: 'Deny  escape',
            actions: { click: 'perm-deny' },
         },
         c: [
            {
               id: 'layer.permission.foot.deny.label',
               k: 'text',
               p: { text: 'Deny', key: 'label' },
            },
            {
               id: 'layer.permission.foot.deny.keys',
               k: 'kbd',
               p: { keys: ['escape'], key: 'keys' },
            },
         ],
      },
   ];

   // Secondary allow buttons sit left of primary, keyed 2, 3, ...
   secondaryAllows.forEach((opt, idx) => {
      const numKey = String(idx + 2);
      const btnId = `layer.permission.foot.${idx + 1}`;
      footChildren.push({
         id: btnId,
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: String(idx + 1),
            role: 'omp.btn',
            title: `${opt.name}  ${numKey}`,
            actions: { click: `perm-opt:${opt.optionId}` },
         },
         c: [
            {
               id: `${btnId}.label`,
               k: 'text',
               p: { text: opt.name, key: 'label' },
            },
            {
               id: `${btnId}.keys`,
               k: 'kbd',
               p: { keys: [numKey], key: 'keys' },
            },
         ],
      });
   });

   if (primaryAllow) {
      const btnId = 'layer.permission.foot.0';
      footChildren.push({
         id: btnId,
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: '0',
            role: 'omp.btn',
            title: `${primaryAllow.name}  enter`,
            tone: 'accent',
            actions: { click: `perm-opt:${primaryAllow.optionId}` },
         },
         c: [
            {
               id: `${btnId}.label`,
               k: 'text',
               p: { text: primaryAllow.name, key: 'label' },
            },
            {
               id: `${btnId}.keys`,
               k: 'kbd',
               p: { keys: ['enter'], key: 'keys' },
            },
         ],
      });
   }

   return {
      id: 'layer.permission',
      k: 'overlay',
      p: {
         anchor: 'bottom',
         size: 'md',
         modal: true,
         key: 'permission',
         role: 'omp.overlay.permission',
         foot: 'layer.permission.foot',
      },
      c: [
         {
            id: 'layer.permission.body',
            k: 'col',
            p: { gap: 'md', key: 'body' },
            c: bodyChildren,
         },
         {
            id: 'layer.permission.foot',
            k: 'row',
            p: { align: 'center', gap: 'sm', key: 'foot', role: 'omp.actions' },
            c: footChildren,
         },
      ],
   };
}

function buildMarkedLabelSpans(
   label: string,
   hits: Array<[number, number]>,
   stripOffset: number
): string | Array<{ t: string; s?: string }> {
   if (!hits || hits.length === 0) return label;
   const ranges: Array<[number, number]> = [];
   for (const [rawStart, rawEnd] of hits) {
      const s = Math.max(0, Math.min(label.length, rawStart - stripOffset));
      const e = Math.max(s, Math.min(label.length, rawEnd - stripOffset));
      if (e > s) {
         const prev = ranges[ranges.length - 1];
         if (prev && s <= prev[1]) {
            prev[1] = Math.max(prev[1], e);
         } else {
            ranges.push([s, e]);
         }
      }
   }
   if (ranges.length === 0) return label;

   const spans: Array<{ t: string; s?: string }> = [];
   let cursor = 0;
   for (const [s, e] of ranges) {
      if (s > cursor) {
         spans.push({ t: label.slice(cursor, s) });
      }
      spans.push({ t: label.slice(s, e), s: 'mark' });
      cursor = e;
   }
   if (cursor < label.length) {
      spans.push({ t: label.slice(cursor) });
   }
   return spans;
}

function buildCompletionOverlay(
   comp: CompletionPopupState,
   style: 'bar' | 'list' = 'list'
): TspNode {
   const matched = comp.preFiltered
      ? comp.items.map(item => ({ item, hits: item.hits ?? [] }))
      : fuzzyMatch(comp.items, comp.trigger.query, it => it.label, 40).map(m => ({
           item: m.item,
           hits: m.hits,
        }));

   const isSlash = comp.trigger.kind === 'slash';
   const defaultIcon =
      comp.trigger.kind === 'file' ? 'file' : comp.trigger.kind === 'flag' ? 'sliders' : 'sparkle';

   const emptyText =
      comp.trigger.kind === 'file'
         ? 'No files'
         : comp.trigger.kind === 'flag'
           ? 'No flags'
           : 'No commands';

   if (style === 'bar') {
      const hitsById: Record<string, Array<[number, number]>> = {};
      const items = matched.map(m => {
         if (m.hits.length > 0) {
            hitsById[m.item.id] = m.hits;
         }
         const isRecommendedFlag = comp.trigger.kind === 'flag' && m.item.value === 'recommended';
         const badges = isRecommendedFlag
            ? [{ text: 'recommended', tone: 'accent' }]
            : m.item.badges;
         return {
            id: m.item.id,
            label: m.item.label,
            ...(m.item.detail ? { detail: m.item.detail } : {}),
            icon: m.item.icon ?? defaultIcon,
            ...(m.item.tone ? { tone: m.item.tone } : {}),
            ...(comp.trigger.kind !== 'slash' || m.item.mono ? { mono: true } : {}),
            ...(badges && badges.length > 0 ? { badges } : {}),
            ...(!isRecommendedFlag && m.item.value ? { facts: { value: m.item.value } } : {}),
         };
      });

      const order: Array<string | { group: string; label: string; count: number }> = [];
      const byGroup = new Map<string, typeof matched>();
      let hasGroups = false;
      for (const m of matched) {
         const g = m.item.group ?? '';
         if (g) hasGroups = true;
         const arr = byGroup.get(g) ?? [];
         arr.push(m);
         byGroup.set(g, arr);
      }
      if (hasGroups) {
         for (const [groupName, list] of byGroup) {
            if (groupName) {
               order.push({ group: groupName, label: groupName, count: list.length });
            }
            for (const m of list) order.push(m.item.id);
         }
      } else {
         for (const m of matched) order.push(m.item.id);
      }

      const selectableIds = matched.map(m => m.item.id);
      const selected =
         comp.selectedId && selectableIds.includes(comp.selectedId)
            ? comp.selectedId
            : selectableIds[0];

      const noun =
         comp.noun ??
         (comp.trigger.kind === 'file'
            ? 'files'
            : comp.trigger.kind === 'flag'
              ? 'flags'
              : 'commands');

      const placeholder =
         comp.trigger.kind === 'file'
            ? 'Filter files…'
            : comp.trigger.kind === 'flag'
              ? 'Filter flags…'
              : 'Filter commands & skills…';

      return {
         id: 'layer.complete',
         k: 'picker',
         p: {
            key: 'complete',
            modal: false,
            size: 'md',
            density: 'snug',
            search: 'bar',
            anchor: {
               caret: DRAFT_EDITOR_ID,
               query: [comp.trigger.queryStart, comp.trigger.queryEnd],
            },
            query: comp.trigger.query,
            noun,
            placeholder,
            ...(comp.scopes && comp.scopes.length > 0 ? { scopes: comp.scopes } : {}),
            ...(comp.scope ? { scope: comp.scope } : {}),
            items,
            order,
            hits: hitsById,
            columns: [{ id: 'value', format: 'dim' }],
            empty: emptyText,
            total: items.length,
            actions: [],
            ...(selected ? { selected } : {}),
         },
      };
   }

   let hasExplicitHits = false;
   const listItems: TspNode[] = matched.map((m, idx) => {
      const hadLeadingSlash = isSlash && m.item.label.startsWith('/');
      const label = hadLeadingSlash ? m.item.label.slice(1) : m.item.label;
      const stripOffset = hadLeadingSlash && comp.trigger.kind === 'slash' ? 1 : 0;
      const labelSpans = buildMarkedLabelSpans(label, m.hits, stripOffset);
      if (Array.isArray(labelSpans)) hasExplicitHits = true;

      const icon = m.item.icon ?? defaultIcon;
      const detailText =
         m.item.detail || (m.item.group && m.item.group !== 'Session' ? m.item.group : undefined);
      return {
         id: `${COMPLETE_ITEM_PREFIX}${m.item.id}`,
         k: 'item',
         p: {
            label: labelSpans,
            key: idx,
            icon,
            ...(m.item.tone ? { tone: m.item.tone } : {}),
            ...(detailText ? { detail: [{ t: detailText }] } : {}),
            ...(m.item.value ? { value: [{ t: m.item.value, s: 'muted' }] } : {}),
            ...(m.item.hint && m.item.hint.length > 0 ? { hint: m.item.hint } : {}),
         },
      };
   });

   const selectedId =
      comp.selectedId && matched.some(m => m.item.id === comp.selectedId)
         ? `${COMPLETE_ITEM_PREFIX}${comp.selectedId}`
         : listItems[0]?.id;

   const rawQuery = comp.trigger.query;
   const listFilter =
      isSlash && rawQuery.toLowerCase().startsWith('skill:') ? rawQuery.slice(6).trim() : rawQuery;

   const selectChildren: TspNode[] = [
      {
         id: COMPLETE_LIST_ID,
         k: 'list',
         p: {
            key: 'list',
            max: { lines: 10 },
            ...(!hasExplicitHits && listFilter ? { filter: listFilter } : {}),
            empty: emptyText,
            ...(selectedId ? { selected: selectedId } : {}),
         },
         c: listItems,
      },
   ];

   if (comp.statusText) {
      selectChildren.push({
         id: 'layer.complete.select.status',
         k: 'text',
         p: {
            key: 'status',
            spans: [{ t: comp.statusText, s: 'muted' }],
            wrap: 'none',
         },
      });
   }

   return {
      id: 'layer.complete',
      k: 'overlay',
      p: {
         anchor: { caret: DRAFT_EDITOR_ID },
         key: 'complete',
         role: 'omp.autocomplete',
      },
      c: [
         {
            id: 'layer.complete.select',
            k: 'col',
            p: {
               key: 'select',
               role: 'omp.select',
            },
            c: selectChildren,
         },
      ],
   };
}

export function pickerNodeId(kind: ModalPickerKind): string {
   switch (kind) {
      case 'model':
         return 'layer.models';
      case 'mode':
         return 'layer.modes';
      case 'sessions':
         return 'layer.sessions';
      case 'config':
         return 'layer.config';
      case 'config-option':
         return 'layer.config-option';
      case 'skills':
         return 'layer.skills';
      case 'effort':
         return 'layer.effort';
      default:
         return `layer.${kind}`;
   }
}

export function filterPickerItems(state: ModalPickerState): PickerItemData[] {
   const scope = state.scope;
   if (!scope || scope === 'all') return state.items;
   return state.items.filter(it => {
      if (it.scopeIds && it.scopeIds.includes(scope)) return true;
      return it.scopeId === scope;
   });
}

function buildModalPicker(state: ModalPickerState): TspNode {
   const scopedItems = filterPickerItems(state);
   const matched = fuzzyMatch(
      scopedItems,
      state.query,
      it => `${it.label} ${it.detail ?? ''}`,
      120
   );

   const hitsById: Record<string, Array<[number, number]>> = {};
   const items = matched.map(m => {
      if (m.hits.length > 0) {
         hitsById[m.item.id] = m.hits;
      }
      return {
         id: m.item.id,
         label: m.item.label,
         ...(m.item.detail ? { detail: m.item.detail } : {}),
         ...(m.item.title ? { title: m.item.title } : {}),
         ...(m.item.icon ? { icon: m.item.icon } : {}),
         ...(m.item.mark ? { mark: m.item.mark } : {}),
         ...(m.item.dot ? { dot: m.item.dot } : {}),
         ...(m.item.badges && m.item.badges.length > 0 ? { badges: m.item.badges } : {}),
         ...(m.item.chips && m.item.chips.length > 0 ? { chips: m.item.chips } : {}),
         ...(m.item.disabled !== undefined ? { disabled: m.item.disabled } : {}),
         ...(m.item.facts ? { facts: m.item.facts } : {}),
         ...(m.item.mono ? { mono: true } : {}),
      };
   });

   const order: Array<string | { group: string; label: string; count: number }> = [];
   const byGroup = new Map<string, typeof matched>();
   let hasGroups = false;
   for (const m of matched) {
      const g = m.item.group ?? '';
      if (g) hasGroups = true;
      const arr = byGroup.get(g) ?? [];
      arr.push(m);
      byGroup.set(g, arr);
   }
   if (hasGroups) {
      for (const [groupName, list] of byGroup) {
         if (groupName) {
            order.push({ group: groupName, label: groupName, count: list.length });
         }
         for (const m of list) order.push(m.item.id);
      }
   } else {
      for (const m of matched) order.push(m.item.id);
   }

   const selectableIds = matched.map(m => m.item.id);
   const selected =
      state.selectedId && selectableIds.includes(state.selectedId)
         ? state.selectedId
         : (selectableIds[0] ?? null);

   const id = pickerNodeId(state.kind);
   const key = id.slice('layer.'.length);

   const isComposerAnchored =
      state.kind === 'model' ||
      state.kind === 'effort' ||
      state.kind === 'config-option' ||
      state.kind.startsWith('orchestrator-');

   const isSessions = state.kind === 'sessions';
   const isConfig = state.kind === 'config';
   const isMode = state.kind === 'mode';
   const isSkills = state.kind === 'skills';
   const isQueue = state.kind === 'queue';
   const isRewind = state.kind === 'rewind';

   const icon =
      state.kind === 'model' || state.kind.startsWith('orchestrator-')
         ? 'cpu'
         : isSessions || isRewind
           ? 'history'
           : isConfig
             ? 'gear'
             : state.kind === 'effort'
               ? 'brain'
               : isSkills
                 ? 'layers'
                 : isMode || isQueue
                   ? 'list'
                   : state.kind === 'auth'
                     ? 'globe'
                     : 'sliders';

   const columns: PickerColumn[] = state.columns
      ? state.columns
      : isSessions
        ? [{ id: 'when', format: 'time' }]
        : isConfig
          ? [{ id: 'value', format: 'dim' }]
          : [];

   const actions: Array<Record<string, unknown>> = state.customActions
      ? state.customActions
      : isComposerAnchored
        ? []
        : isSessions
          ? [
               { id: 'use', keys: ['enter'], label: 'Resume', primary: true },
               {
                  id: 'scope',
                  keys: ['tab'],
                  label: state.allFolders ? 'This folder' : 'All folders',
               },
               { end: true, id: 'close', keys: ['esc'], label: 'Close' },
            ]
          : [
               {
                  id: 'use',
                  keys: ['enter'],
                  label: isMode
                     ? 'Switch'
                     : isConfig
                       ? 'Change'
                       : isSkills
                         ? 'Insert'
                         : isRewind
                           ? 'Rewind'
                           : isQueue
                             ? 'Edit'
                             : 'Select',
                  primary: true,
               },
               { end: true, id: 'close', keys: ['esc'], label: 'Close' },
            ];

   const empty = isSessions
      ? state.allFolders
         ? 'No sessions found'
         : 'No sessions in this folder'
      : `No ${state.noun}`;

   const hasPreview = Boolean(state.previewMode && state.previewMode !== 'none');

   const props: Record<string, unknown> = {
      key,
      icon,
      noun: state.noun,
      placeholder: `Search ${state.noun}…`,
      layout: isSessions ? 'cards' : 'rows',
      state: state.loading ? 'loading' : state.error ? 'error' : 'ready',
      ...(state.error ? { message: state.error } : {}),
      items,
      order,
      hits: hitsById,
      columns,
      query: state.query,
      current: state.currentId ? [state.currentId] : [],
      empty,
      total: scopedItems.length,
      actions,
      size: isComposerAnchored ? 'md' : 'lg',
      ...(isComposerAnchored
         ? { anchor: 'composer', search: 'list', density: 'snug' }
         : { title: state.title }),
      ...(state.subtitle ? { subtitle: state.subtitle } : {}),
      ...(state.scopes && state.scopes.length > 0 ? { scopes: state.scopes } : {}),
      ...(state.scope ? { scope: state.scope } : {}),
      ...(state.scopeStyle ? { scopeStyle: state.scopeStyle } : {}),
      ...(state.tabs && state.tabs.length > 0 ? { tabs: state.tabs } : {}),
      ...(state.tab ? { tab: state.tab } : {}),
      ...(hasPreview ? { preview: state.previewMode } : {}),
      ...(state.confirm ? { confirm: state.confirm } : {}),
      ...(state.kind === 'model' && state.level
         ? {
              level: {
                 label: 'Effort',
                 icon: 'brain',
                 keys: ['left', 'right'],
                 steps: state.level.steps,
                 value: state.level.value,
              },
           }
         : {}),
      ...(selected ? { selected } : {}),
   };

   return {
      id,
      k: 'picker',
      p: props,
      ...(hasPreview && state.previewChildren && state.previewChildren.length > 0
         ? { c: state.previewChildren }
         : {}),
   };
}

function buildUsageOverlay(data: UsagePanelData): TspNode {
   const snap = data.snapshot;
   const activeGroup = snap ? selectActiveQuotaGroup(snap, data.activeModelLabel) : null;
   const bodyChildren: TspNode[] = [];

   if (data.loading && (!snap || snap.groups.length === 0)) {
      bodyChildren.push({
         id: 'layer.usage.body.loading',
         k: 'row',
         p: { align: 'center', gap: 'sm', key: 'loading' },
         c: [
            {
               id: 'layer.usage.body.loading.spin',
               k: 'spinner',
               p: { key: 'spin', label: 'Loading Antigravity quota…' },
            },
         ],
      });
   } else if (snap?.error && snap.groups.length === 0) {
      bodyChildren.push({
         id: 'layer.usage.body.error',
         k: 'col',
         p: {
            key: 'error',
            role: 'omp.usage.error',
            gap: 'xs',
         },
         c: [
            {
               id: 'layer.usage.body.error.title',
               k: 'text',
               p: {
                  key: 'title',
                  text: 'Could not load quota usage',
                  weight: 'medium',
                  tone: 'error',
               },
            },
            {
               id: 'layer.usage.body.error.detail',
               k: 'text',
               p: {
                  key: 'detail',
                  role: 'omp.usage.error.detail',
                  text: snap.error,
                  tone: 'muted',
                  size: 'sm',
               },
            },
         ],
      });
   } else if (snap && snap.groups.length > 0) {
      const b5h = activeGroup?.buckets.find(b => b.window === '5h');
      const bWeekly = activeGroup?.buckets.find(b => b.window === 'weekly');
      const ctxUsed =
         data.sessionUsage && data.sessionUsage.size > 0
            ? `${Math.min(100, Math.round((Math.max(0, data.sessionUsage.used) / data.sessionUsage.size) * 100))}%`
            : '—';
      const ctxSub =
         data.sessionUsage && data.sessionUsage.size > 0
            ? `${formatCompact(Math.max(0, data.sessionUsage.used))} / ${formatCompact(data.sessionUsage.size)}`
            : data.activeModelLabel;

      const statItems: Array<{ label: string; value: string; sub?: string; tone?: string }> = [
         {
            label: '5-Hour Left',
            value: b5h ? `${b5h.remainingPct}%` : '—',
            ...(b5h
               ? {
                    sub: formatResetCountdown(b5h.resetTime, data.now)
                       ? `resets in ${formatResetCountdown(b5h.resetTime, data.now)}`
                       : formatQuotaResetLabel(b5h, data.now),
                    ...(b5h.remainingPct <= 10
                       ? { tone: 'error' }
                       : b5h.remainingPct <= 25
                         ? { tone: 'warning' }
                         : {}),
                 }
               : { sub: activeGroup?.name ?? 'Antigravity' }),
         },
         {
            label: 'Weekly Left',
            value: bWeekly ? `${bWeekly.remainingPct}%` : '—',
            ...(bWeekly
               ? {
                    sub: formatResetCountdown(bWeekly.resetTime, data.now)
                       ? `resets in ${formatResetCountdown(bWeekly.resetTime, data.now)}`
                       : formatQuotaResetLabel(bWeekly, data.now),
                    ...(bWeekly.remainingPct <= 10
                       ? { tone: 'error' }
                       : bWeekly.remainingPct <= 25
                         ? { tone: 'warning' }
                         : {}),
                 }
               : { sub: activeGroup?.name ?? 'Antigravity' }),
         },
         {
            label: 'Context Used',
            value: ctxUsed,
            sub: ctxSub,
         },
         {
            label: 'Turns',
            value: String(data.turnCount),
            sub: activeGroup ? activeGroup.name : data.activeModelLabel,
         },
      ];

      bodyChildren.push({
         id: 'layer.usage.body.stats',
         k: 'stats',
         p: { key: 'stats', items: statItems },
      });

      snap.groups.forEach((group, gIdx) => {
         const isAct = activeGroup?.name === group.name;
         const cardChildren: TspNode[] = [];
         if (group.description) {
            cardChildren.push({
               id: `layer.usage.body.group.${gIdx}.desc`,
               k: 'text',
               p: {
                  key: 'desc',
                  role: 'omp.usage.label',
                  text: group.description,
                  tone: 'muted',
                  size: 'xs',
               },
            });
         }

         group.buckets.forEach((b, bIdx) => {
            const reset = formatResetCountdown(b.resetTime, data.now);
            const resetText = reset ? `Resets in ${reset}` : formatQuotaResetLabel(b, data.now);
            const winTitle =
               b.window === '5h' ? 'Five Hour' : b.window === 'weekly' ? 'Weekly' : b.name;
            cardChildren.push({
               id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}`,
               k: 'col',
               p: { gap: 'xs', key: `bucket-${bIdx}`, role: 'omp.usage.window' },
               c: [
                  {
                     id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}.head`,
                     k: 'row',
                     p: { align: 'center', gap: 'sm', key: 'head' },
                     c: [
                        {
                           id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}.name`,
                           k: 'text',
                           p: { key: 'name', text: winTitle, weight: 'medium' },
                        },
                        {
                           id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}.fill`,
                           k: 'spacer',
                           p: { grow: 1, key: 'fill' },
                        },
                        {
                           id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}.reset`,
                           k: 'text',
                           p: {
                              key: 'reset',
                              role: 'omp.usage.reset',
                              text: resetText,
                              tone: 'muted',
                              size: 'xs',
                           },
                        },
                     ],
                  },
                  {
                     id: `layer.usage.body.group.${gIdx}.bucket.${bIdx}.meter`,
                     k: 'meter',
                     p: {
                        key: 'meter',
                        role: 'omp.usage.limits',
                        style: 'bar',
                        value: b.usedFraction,
                        label: `${b.remainingPct}% left`,
                        thresholds: { warn: 0.75, bad: 0.9 },
                     },
                  },
               ],
            });
         });

         const headRuns: Array<{ t: string; s?: string }> = [{ t: group.name, s: 'strong' }];
         if (isAct) headRuns.push({ t: '  active', s: 'accent' });

         bodyChildren.push({
            id: `layer.usage.body.group.${gIdx}`,
            k: 'card',
            p: {
               key: `group-${gIdx}`,
               role: 'omp.usage.provider',
               head: headRuns,
            },
            c: cardChildren,
         });
      });

      const updatedStr = new Date(snap.fetchedAt).toTimeString().slice(0, 8);
      bodyChildren.push({
         id: 'layer.usage.body.meta',
         k: 'text',
         p: {
            key: 'meta',
            role: 'omp.usage.footnote',
            text: data.loading ? 'Refreshing…' : `Updated ${updatedStr}`,
            tone: 'muted',
            size: 'xs',
         },
      });
   }

   const footChildren: TspNode[] = [
      {
         id: 'layer.usage.foot.fill',
         k: 'spacer',
         p: { grow: 1, key: 'fill' },
      },
      {
         id: 'layer.usage.foot.refresh',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'refresh',
            role: 'omp.btn',
            title: 'Refresh quota  R',
            actions: { click: 'refresh-usage' },
         },
         c: [
            {
               id: 'layer.usage.foot.refresh.label',
               k: 'text',
               p: { text: 'Refresh', key: 'label' },
            },
            {
               id: 'layer.usage.foot.refresh.keys',
               k: 'kbd',
               p: { keys: ['r'], key: 'keys' },
            },
         ],
      },
      {
         id: 'layer.usage.foot.close',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'close',
            role: 'omp.btn',
            title: 'Close  escape',
            tone: 'accent',
            actions: { click: 'close-overlay' },
         },
         c: [
            {
               id: 'layer.usage.foot.close.label',
               k: 'text',
               p: { text: 'Close', key: 'label' },
            },
            {
               id: 'layer.usage.foot.close.keys',
               k: 'kbd',
               p: { keys: ['escape'], key: 'keys' },
            },
         ],
      },
   ];

   return {
      id: 'layer.usage',
      k: 'overlay',
      p: {
         key: 'usage',
         role: 'omp.overlay.usage',
         anchor: 'center',
         size: 'md',
         modal: true,
         lightDismiss: true,
         head: 'Quota & Usage',
         foot: 'layer.usage.foot',
      },
      c: [
         {
            id: 'layer.usage.body',
            k: 'col',
            p: { gap: 'md', key: 'body' },
            c: bodyChildren,
         },
         {
            id: 'layer.usage.foot',
            k: 'row',
            p: { align: 'center', gap: 'sm', key: 'foot', role: 'omp.actions' },
            c: footChildren,
         },
      ],
   };
}

function buildContextOverlay(data: ContextPanelData): TspNode {
   const used = data.usage ? Math.max(0, data.usage.used) : 0;
   const size = data.usage ? Math.max(0, data.usage.size) : 0;
   const ratio = size > 0 ? Math.min(1, used / size) : 0;
   const pct = size > 0 ? Math.min(100, Math.round(ratio * 100)) : 0;

   const statItems: Array<{ label: string; value: string; sub?: string; tone?: string }> = [
      {
         label: 'Context Used',
         value: size > 0 ? formatCompact(used) : '—',
         ...(size > 0 ? { sub: `of ${formatCompact(size)} tokens` } : { sub: 'Waiting for usage' }),
      },
      {
         label: 'Window',
         value: size > 0 ? formatCompact(size) : '—',
         sub: data.modelLabel,
      },
      {
         label: 'Usage %',
         value: size > 0 ? `${pct}%` : '—',
         ...(pct >= 85 ? { tone: 'error' } : pct >= 60 ? { tone: 'warning' } : {}),
         sub: data.effortLabel ? `Effort: ${data.effortLabel}` : data.modeLabel,
      },
      {
         label: 'Turns',
         value: String(data.turnCount),
         sub: `${data.toolCount} tools · ${data.skillCount} skills`,
      },
   ];

   const bodyChildren: TspNode[] = [
      {
         id: 'layer.context.body.stats',
         k: 'stats',
         p: {
            key: 'stats',
            items: statItems,
         },
      },
   ];

   if (size > 0) {
      bodyChildren.push({
         id: 'layer.context.body.meter',
         k: 'meter',
         p: {
            key: 'meter',
            style: 'bar',
            value: ratio,
            label: `${pct}%`,
            total: formatCompact(size),
            thresholds: { warn: 0.6, bad: 0.85 },
         },
      });
   }

   const kvItems: Array<{ k: string; v: string }> = [
      { k: 'Model', v: data.modelLabel },
      ...(data.effortLabel ? [{ k: 'Effort', v: data.effortLabel }] : []),
      { k: 'Mode', v: data.modeLabel },
      ...(data.isOrchestrator ? [{ k: 'Orchestrator', v: data.orchestratorSummary }] : []),
      { k: 'Session ID', v: data.sessionId ?? 'Connecting…' },
      { k: 'Workspace', v: data.cwd },
      { k: 'Skills', v: `${data.skillCount} loaded` },
      { k: 'Tools', v: `${data.toolCount} calls this session` },
   ];

   bodyChildren.push({
      id: 'layer.context.body.kv',
      k: 'kv',
      p: {
         key: 'kv',
         items: kvItems,
      },
   });

   const footChildren: TspNode[] = [
      {
         id: 'layer.context.foot.fill',
         k: 'spacer',
         p: { grow: 1, key: 'fill' },
      },
      {
         id: 'layer.context.foot.settings',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'settings',
            role: 'omp.btn',
            title: 'Open Settings  S',
            actions: { click: 'open-settings' },
         },
         c: [
            {
               id: 'layer.context.foot.settings.label',
               k: 'text',
               p: { text: 'Settings', key: 'label' },
            },
            {
               id: 'layer.context.foot.settings.keys',
               k: 'kbd',
               p: { keys: ['s'], key: 'keys' },
            },
         ],
      },
      {
         id: 'layer.context.foot.close',
         k: 'row',
         p: {
            align: 'center',
            gap: 'xs',
            key: 'close',
            role: 'omp.btn',
            title: 'Close  escape',
            tone: 'accent',
            actions: { click: 'close-overlay' },
         },
         c: [
            {
               id: 'layer.context.foot.close.label',
               k: 'text',
               p: { text: 'Close', key: 'label' },
            },
            {
               id: 'layer.context.foot.close.keys',
               k: 'kbd',
               p: { keys: ['escape'], key: 'keys' },
            },
         ],
      },
   ];

   return {
      id: 'layer.context',
      k: 'overlay',
      p: {
         key: 'context',
         role: 'omp.overlay.context',
         anchor: 'center',
         size: 'md',
         modal: true,
         lightDismiss: true,
         head: 'Context & Session',
         foot: 'layer.context.foot',
      },
      c: [
         {
            id: 'layer.context.body',
            k: 'col',
            p: { gap: 'md', key: 'body' },
            c: bodyChildren,
         },
         {
            id: 'layer.context.foot',
            k: 'row',
            p: { align: 'center', gap: 'sm', key: 'foot', role: 'omp.actions' },
            c: footChildren,
         },
      ],
   };
}

function buildHelpOverlay(acpCommands: AcpAvailableCommand[]): TspNode {
   const editingRows = [
      hotkeyRow('0', [{ s: 'key', t: 'enter' }], 'Send message'),
      hotkeyRow(
         '1',
         [
            { s: 'key', t: 'ctrl+enter' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'ctrl+q' },
         ],
         'Send after the turn instead of interrupting it'
      ),
      hotkeyRow(
         '2',
         [
            { s: 'key', t: 'shift+enter' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+enter' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'ctrl+j' },
         ],
         'New line'
      ),
      hotkeyRow(
         '3',
         [
            { s: 'key', t: 'up' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'down' },
         ],
         'Move between lines / browse history'
      ),
      hotkeyRow('4', [{ s: 'key', t: 'tab' }], 'Accept the completion'),
      hotkeyRow(
         '5',
         [
            { s: 'key', t: 'alt+left' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+right' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+b' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+f' },
         ],
         'Move by word'
      ),
      hotkeyRow(
         '6',
         [
            { s: 'key', t: 'ctrl+a' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'ctrl+e' },
         ],
         'Start / end of line'
      ),
      hotkeyRow(
         '7',
         [
            { s: 'key', t: 'ctrl+w' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+backspace' },
         ],
         'Delete word backwards'
      ),
      hotkeyRow('8', [{ s: 'key', t: 'ctrl+u' }], 'Delete to start of line'),
      hotkeyRow('9', [{ s: 'key', t: 'alt+d' }], 'Delete word forward'),
      hotkeyRow(
         '10',
         [{ s: 'key', t: 'ctrl+k' }],
         'Delete to end of line (or browse skills at end)'
      ),
      hotkeyRow('11', [{ s: 'key', t: 'ctrl+y' }], 'Paste the last deleted text'),
      hotkeyRow(
         '12',
         [
            { s: 'key', t: 'ctrl+z' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'shift+ctrl+z' },
         ],
         'Undo / redo'
      ),
      hotkeyRow(
         '13',
         [
            { s: 'key', t: 'ctrl+v' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+v' },
         ],
         'Paste image, file, or clipboard text'
      ),
      hotkeyRow(
         '14',
         [
            { s: 'key', t: 'ctrl+shift+v' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+shift+v' },
         ],
         'Paste raw text without collapsing'
      ),
      hotkeyRow('15', [{ s: 'key', t: 'backspace' }], 'Remove last attached image (empty prompt)'),
   ];

   const controlRows = [
      hotkeyRow('0', [{ s: 'key', t: 'escape' }], 'Close completion / stop the turn'),
      hotkeyRow('1', [{ s: 'key', t: 'escape' }], 'Clear the draft (twice)'),
      hotkeyRow('2', [{ s: 'key', t: 'alt+m' }], 'Switch mode'),
      hotkeyRow(
         '3',
         [
            { s: 'key', t: 'alt+p' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'ctrl+m' },
         ],
         'Switch model'
      ),
      hotkeyRow(
         '4',
         [
            { s: 'key', t: 'shift+tab' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'alt+t' },
         ],
         'Change thinking level'
      ),
      hotkeyRow('5', [{ s: 'key', t: 'alt+o' }], 'Configure Orchestrator Planner & Worker'),
      hotkeyRow(
         '6',
         [
            { s: 'key', t: 'alt+s' },
            { s: 'dim', t: ' ' },
            { s: 'key', t: 'ctrl+k' },
         ],
         'Browse & invoke skills'
      ),
      hotkeyRow('7', [{ s: 'key', t: 'ctrl+o' }], "Show / hide every tool's output"),
      hotkeyRow('8', [{ s: 'key', t: 'ctrl+t' }], 'Show / hide the to-do list'),
      hotkeyRow('9', [{ s: 'key', t: 'alt+up' }], 'Edit the last queued prompt'),
      hotkeyRow('10', [{ s: 'key', t: 'alt+i' }], 'Inspect Context & Session panel'),
      hotkeyRow('11', [{ s: 'key', t: 'alt+u' }], 'Show Antigravity 5h & weekly quota usage'),
      hotkeyRow('12', [{ s: 'key', t: '?' }], 'Show these shortcuts (empty prompt)'),
      hotkeyRow('13', [{ s: 'key', t: 'ctrl+c' }], 'Clear the draft / stop / exit (twice)'),
      hotkeyRow('14', [{ s: 'key', t: 'ctrl+d' }], 'Exit (empty prompt)'),
   ];

   const sessionCmdRows = [
      cmdRow('0', '/model', 'Choose the model'),
      cmdRow('1', '/orchestrator', 'Configure Orchestrator Planner & Worker'),
      cmdRow('2', '/skills', 'Browse & invoke skills (/skill:<name>, --flags)'),
      cmdRow('3', '/mode', 'Choose the mode'),
      cmdRow('4', '/effort', 'Change thinking level'),
      cmdRow('5', '/usage', 'Show 5-hour & weekly account quota usage'),
      cmdRow('6', '/context', 'Inspect context window, model & session info'),
      cmdRow('7', '/config', "Change the agent's settings"),
      cmdRow('8', '/sessions', 'Open an earlier session (/resume)'),
      cmdRow('9', '/new', 'Start a new session'),
      cmdRow('10', '/fork', 'Fork this chat into a new session'),
      cmdRow('11', '/copy', 'Copy the last answer'),
      cmdRow('12', '/clear', 'Clear visible transcript'),
      cmdRow('13', '/login', 'Sign in or check Antigravity auth status'),
      cmdRow('14', '/logout', 'Sign out and clear Antigravity credentials'),
      cmdRow('15', '/rewind', 'Restore workspace to a pre-turn git checkpoint'),
      cmdRow('16', '/btw <question>', 'Off-context quick side-chat without polluting history'),
      cmdRow('17', '/export [html|md]', 'Export transcript + SVG charts to .agy-omp/exports'),
      cmdRow('18', '/handoff', 'Generate a clean session handoff summary'),
      cmdRow('19', '/stats [7d|30d|all]', 'Show session & model performance analytics'),
      cmdRow('20', '/queue', 'Inspect, edit, or remove queued prompts'),
      cmdRow('21', '/answer', 'Reopen interactive choice popup for pending questions'),
      cmdRow('22', '!cmd / !!cmd', 'Run shell command (0 tokens) or inject output'),
      cmdRow('23', '@diff / @staged', 'Attach git diff, staged, log, status, or clipboard'),
      cmdRow('24', '/help', 'Keys and commands'),
      cmdRow('25', '/quit', 'Leave the chat'),
   ];

   const groups: TspNode[] = [
      hotkeyGroup('keys-Editing', 'Editing', 'Key', editingRows),
      hotkeyGroup('keys-Control', 'Control', 'Key', controlRows),
      hotkeyGroup('cmd-Session', 'Session', 'Command', sessionCmdRows),
   ];

   const seenAcp = new Set<string>();
   const agyCmdRows: Array<{ id: string; cells: Record<string, unknown> }> = [];
   for (const c of acpCommands) {
      const clean = c.name.replace(/^\//, '').trim();
      const low = clean.toLowerCase();
      if (!clean || seenAcp.has(low)) continue;
      if (
         low.startsWith('ck-') &&
         acpCommands.some(x => x.name.replace(/^\//, '').toLowerCase() === `ck:${low.slice(3)}`)
      ) {
         continue;
      }
      seenAcp.add(low);
      agyCmdRows.push(
         cmdRow(
            String(agyCmdRows.length),
            `/${clean}`,
            c.description.replace(/\s+/g, ' ').trim().slice(0, 96)
         )
      );
      if (agyCmdRows.length >= 20) break;
   }

   if (agyCmdRows.length > 0) {
      groups.push(hotkeyGroup('cmd-Antigravity', 'Antigravity', 'Command', agyCmdRows));
   }

   groups.push({
      id: 'layer.help.body.actions',
      k: 'row',
      p: {
         align: 'center',
         gap: 'sm',
         key: 'actions',
         role: 'omp.actions',
      },
      c: [
         {
            id: 'layer.help.body.actions.fill',
            k: 'spacer',
            p: { grow: 1, key: 'fill' },
         },
         {
            id: 'layer.help.body.actions.close',
            k: 'row',
            p: {
               align: 'center',
               gap: 'xs',
               key: 'close',
               role: 'omp.btn',
               title: 'Close  escape',
               actions: { click: 'close-overlay' },
            },
            c: [
               {
                  id: 'layer.help.body.actions.close.label',
                  k: 'text',
                  p: { text: 'Close', key: 'label' },
               },
               {
                  id: 'layer.help.body.actions.close.keys',
                  k: 'kbd',
                  p: { keys: ['escape'], key: 'keys' },
               },
            ],
         },
      ],
   });

   return {
      id: 'layer.help',
      k: 'overlay',
      p: {
         anchor: 'center',
         head: 'Commands and shortcuts',
         size: 'lg',
         modal: true,
         lightDismiss: true,
         key: 'help',
         role: 'omp.overlay.hotkeys',
      },
      c: [
         {
            id: 'layer.help.body',
            k: 'col',
            p: { gap: 'lg', key: 'body' },
            c: groups,
         },
      ],
   };
}

function hotkeyGroup(
   key: string,
   head: string,
   colHead: string,
   rows: Array<{ id: string; cells: Record<string, unknown> }>
): TspNode {
   const secId = `layer.help.body.${key}`;
   return {
      id: secId,
      k: 'section',
      p: {
         head,
         key,
         role: 'omp.hotkeys.group',
      },
      c: [
         {
            id: `${secId}.table`,
            k: 'table',
            p: {
               key: 'table',
               role: 'omp.hotkeys.table',
               cols: [
                  { head: colHead, id: 'keys' },
                  { grow: 1, head: 'Action', id: 'action' },
               ],
               rows,
            },
         },
      ],
   };
}

function hotkeyRow(
   id: string,
   keys: Array<{ s?: string; t: string }>,
   action: string
): { id: string; cells: Record<string, unknown> } {
   return {
      id,
      cells: {
         keys,
         action: [{ t: action }],
      },
   };
}

function cmdRow(
   id: string,
   cmd: string,
   action: string
): { id: string; cells: Record<string, unknown> } {
   return {
      id,
      cells: {
         keys: [{ s: '', t: cmd }],
         action: [{ t: action }],
      },
   };
}
