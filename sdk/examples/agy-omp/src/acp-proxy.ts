#!/usr/bin/env bun
/**
 * Transparent ACP (Agent Client Protocol) stdio proxy for Tern's built-in native ACP UI (`tern-acp`).
 *
 * Bridges Tern's native Rust/GPU ACP client <-> `agy acp --process-per-session`, adding:
 * 1. Native Tern configOptions dropdowns for Orchestrator Planner, Worker (Executor), and Presets
 *    (synced atomically with `~/.gemini/antigravity-cli/settings.json` + transparent worker reload).
 * 2. Auto-sync of the user's saved default model (e.g. `Orchestrator (Neon)`) on `session/new`.
 * 3. OMP-style Skills & Slash Commands natively inside Tern's built-in `/` autocomplete:
 *    - Deduplicates `ck:*` vs `ck-*` duplicates and trims multi-line descriptions to clean 1-line hints
 *    - Adds `input.hint` showing ClaudeKit/OMP flags (`--interactive | --fast | --tdd | --hard ...`)
 *    - Injects local Project & OMP skills (`~/.omp/agent/skills`, `.claude/skills`, `.agents/skills`)
 *    - Adds instant local `/orch` and `/skills` commands (zero LLM tokens)
 *    - Normalizes `/skill:<name>` (leading or inline) & expands local-only `SKILL.md` skills on prompt
 */

import { checkAgyAuthStatus, runAgyLogin, runAgyLogout } from './acp/agy-auth.ts';
import type { AgyOrchestratorConfig } from './acp/agy-settings.ts';
import {
   computeModelRestorePlan,
   defaultOrchestratorConfig,
   formatAgySettingsModelName,
   formatOrchestratorSummary,
   getOrchestratorWorkerCandidates,
   isOrchestratorModelId,
   matchOrchestratorPreset,
   ORCHESTRATOR_PRESETS,
   readAgyCliSettings,
   readOrchestratorConfig,
   updateAgyCliSettings,
} from './acp/agy-settings.ts';
import { fetchAgyUsage, formatUsageMarkdown } from './acp/agy-usage.ts';
import {
   ensureYoloInSelectOptions,
   isModeConfigOption,
   isModelConfigOption,
   isYoloModeId,
   readOmpSettings,
   readSavedMode,
   resolveCanonicalModeId,
   resolveYoloBackingMode,
   saveDefaultMode,
   YOLO_MODE_DESCRIPTION,
   YOLO_MODE_ID,
   YOLO_MODE_LABEL,
} from './acp/omp-settings.ts';
import type {
   AcpAvailableCommand,
   AcpConfigOption,
   AcpContentBlock,
   AcpLegacyModel,
   AcpNewSessionResult,
   AcpPermissionOption,
   AcpRequestPermissionParams,
   AcpSessionModeState,
   AcpSessionUpdate,
   JsonRpcId,
   JsonRpcNotification,
   JsonRpcRequest,
   JsonRpcResponse,
} from './acp/types.ts';
import { flattenConfigOptions, selectAutoApproveOption } from './acp/types.ts';
import { CommandRegistry, scanLocalSkills } from './commands/registry.ts';
import { runBtwQuestion } from './features/btw.ts';
import { CheckpointManager } from './features/checkpoints.ts';
import {
   buildExportItemsFromTurns,
   buildHandoffMarkdown,
   exportTranscript,
   type RecordedProxyTurn,
} from './features/export-handoff.ts';
import {
   expandSmartMentions,
   parseShellEscape,
   runLocalShell,
   type ShellEscapeMatch,
} from './features/shell-mentions.ts';
import { StatsStore, type StatsRange } from './features/stats.ts';
import {
   createQuestionPopupState,
   expandQuickPickCommand,
   extractInteractiveQuestions,
   formatQuestionAnswers,
   type InteractiveQuestion,
} from './ui/question-popup.ts';
import {
   AcpVisualStreamTransformer,
   type AutoGraphMode,
   type SvgOutputFormat,
} from './ui/svg-charts.ts';

export const ORCH_PRESET_CONFIG_ID = 'orchestrator_preset';
export const ORCH_PLANNER_CONFIG_ID = 'orchestrator_planner';
export const ORCH_EXECUTOR_CONFIG_ID = 'orchestrator_executor';

type RpcMessage = (JsonRpcRequest | JsonRpcNotification | JsonRpcResponse) & {
   params?: Record<string, unknown>;
};

type AnnotatedContentBlock = AcpContentBlock & {
   annotations?: { audience?: string[]; priority?: number };
};

export interface ActiveTurnStream {
   visualStream: AcpVisualStreamTransformer;
   lastMessageId?: string | null;
   currentReplyBuf: string;
   blockAnnotations?: AnnotatedContentBlock['annotations'];
   turnStartedAt: number;
   turnToolCalls: number;
}

interface SessionOpenParams {
   mcpServers: unknown[];
   additionalDirectories?: unknown[];
   metaKey?: '_meta' | 'meta';
   meta?: Record<string, unknown>;
}

interface ReloadOutcome {
   ok: boolean;
   error?: string;
}

export interface SessionTrack {
   clientSessionId: string;
   upstreamSessionId: string;
   cwd: string;
   hasTurns: boolean;
   busy: boolean;
   rawConfigOptions: AcpConfigOption[];
   legacyModels: AcpLegacyModel[];
   legacyModes: AcpSessionModeState | null;
   currentModelValue: string;
   currentModeValue: string;
   yoloMode: boolean;
   lastNonYoloModeValue: string;
   registry: CommandRegistry;
   rawAcpCommands: AcpAvailableCommand[];
   activeTurn: ActiveTurnStream | null;
   inFlightPrompts: Set<JsonRpcId>;
   openParams: SessionOpenParams;
   checkpoints: CheckpointManager;
   turns: RecordedProxyTurn[];
   lastQuestions: InteractiveQuestion[];
}

/** Mirrors Tern's `assistant_only` (`model.rs`): audience exactly `["assistant"]`. */
export function isAssistantOnlyContent(block: AcpContentBlock): boolean {
   // AcpContentBlock is the wire shape; annotations is an optional ACP extension field.
   const annotated = block as AnnotatedContentBlock;
   const audience = annotated.annotations?.audience;
   return Array.isArray(audience) && audience.length === 1 && audience[0] === 'assistant';
}

function extractSessionOpenParams(params: Record<string, unknown>): SessionOpenParams {
   const out: SessionOpenParams = {
      mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
   };
   if (Array.isArray(params.additionalDirectories)) {
      out.additionalDirectories = params.additionalDirectories;
   }
   if (params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)) {
      out.metaKey = '_meta';
      out.meta = params._meta as Record<string, unknown>;
   } else if (params.meta && typeof params.meta === 'object' && !Array.isArray(params.meta)) {
      out.metaKey = 'meta';
      out.meta = params.meta as Record<string, unknown>;
   }
   return out;
}

function buildOpenRequestParams(open: SessionOpenParams): Record<string, unknown> {
   return {
      mcpServers: open.mcpServers,
      ...(open.additionalDirectories ? { additionalDirectories: open.additionalDirectories } : {}),
      ...(open.meta && open.metaKey ? { [open.metaKey]: open.meta } : {}),
   };
}

function errorMessage(err: unknown): string {
   if (err && typeof err === 'object' && 'message' in err) {
      const message = err.message;
      if (typeof message === 'string' && message) return message;
   }
   return err instanceof Error ? err.message : String(err);
}

function promptStopReason(result: unknown): string | undefined {
   if (result && typeof result === 'object' && 'stopReason' in result) {
      const stopReason = result.stopReason;
      if (typeof stopReason === 'string') return stopReason;
   }
   return undefined;
}

function readProxyVisualSettings(): {
   renderSvg: boolean;
   renderMermaid: boolean;
   renderEmbeds: boolean;
   questionPopup: boolean;
   autoGraph: AutoGraphMode;
   svgFormat: SvgOutputFormat;
} {
   const parsed = readOmpSettings() as {
      renderSvg?: boolean;
      renderMermaid?: boolean;
      renderEmbeds?: boolean;
      questionPopup?: boolean;
      autoGraph?: AutoGraphMode;
      svgFormat?: SvgOutputFormat;
   };
   return {
      renderSvg: parsed.renderSvg !== false,
      renderMermaid: parsed.renderMermaid !== false,
      renderEmbeds: parsed.renderEmbeds !== false,
      questionPopup: parsed.questionPopup !== false,
      autoGraph:
         parsed.autoGraph === 'always' || parsed.autoGraph === 'off' ? parsed.autoGraph : 'auto',
      svgFormat: parsed.svgFormat === 'png' || process.env.AGY_OMP_SVG_PNG === '1' ? 'png' : 'svg',
   };
}

/**
 * Converts a detected interactive choice question into an ACP `session/request_permission`
 * payload so native ACP hosts render clickable option buttons in a popup dialog.
 */
export function buildAcpQuestionPermissionParams(
   sessionId: string,
   question: InteractiveQuestion,
   qIndex: number,
   totalQuestions: number
): AcpRequestPermissionParams {
   const title =
      totalQuestions > 1
         ? `(${qIndex + 1}/${totalQuestions}) ${question.question}`
         : question.question;
   const previewText = question.options
      .map(o => `[${o.index}] ${o.recommended ? '(Recommended) ' : ''}${o.label}`)
      .join('\n');
   const options: AcpPermissionOption[] = [
      ...question.options.map((opt, idx): AcpPermissionOption => ({
         optionId: `opt_${idx}`,
         name: `[${opt.index}] ${opt.recommended ? '★ ' : ''}${opt.label}`.slice(0, 120),
         kind: 'allow_once',
      })),
      {
         optionId: '__custom__',
         name: 'Other / Type in chat (Esc)',
         kind: 'reject_once',
      },
   ];
   return {
      sessionId,
      toolCall: {
         toolCallId: `agy-omp-q-${Date.now()}-${qIndex}`,
         title,
         kind: 'other',
         status: 'pending',
         content: [{ type: 'content', content: { type: 'text', text: previewText } }],
      },
      options,
   };
}

export function buildEnrichedLegacyModes(
   rawModes: AcpSessionModeState | null | undefined,
   yoloMode = false
): AcpSessionModeState | null | undefined {
   if (!rawModes) return rawModes;
   const availableModes = [...rawModes.availableModes];
   if (!availableModes.some(m => isYoloModeId(m.id))) {
      availableModes.push({
         id: YOLO_MODE_ID,
         name: YOLO_MODE_LABEL,
         description: YOLO_MODE_DESCRIPTION,
      });
   }
   return {
      currentModeId: yoloMode ? YOLO_MODE_ID : rawModes.currentModeId,
      availableModes,
   };
}

export function buildEnrichedConfigOptions(
   rawConfigOptions: AcpConfigOption[],
   legacyModels: AcpLegacyModel[],
   orch: AgyOrchestratorConfig,
   yoloMode = false
): AcpConfigOption[] {
   const base = rawConfigOptions
      .filter(
         o =>
            o.id !== ORCH_PRESET_CONFIG_ID &&
            o.id !== ORCH_PLANNER_CONFIG_ID &&
            o.id !== ORCH_EXECUTOR_CONFIG_ID
      )
      .map(o => {
         if (!isModeConfigOption(o) || o.type !== 'select') return o;
         return {
            ...o,
            options: ensureYoloInSelectOptions(o.options),
            ...(yoloMode ? { currentValue: YOLO_MODE_ID } : {}),
         };
      });

   const modelOpt = base.find(isModelConfigOption);
   const currentModelVal = modelOpt ? String(modelOpt.currentValue) : '';
   const flatModels = modelOpt ? flattenConfigOptions(modelOpt.options) : [];
   const currentModelName =
      flatModels.find(m => m.value === currentModelVal)?.name ?? currentModelVal;

   const orchActive =
      isOrchestratorModelId(currentModelVal) || isOrchestratorModelId(currentModelName);
   if (!orchActive) {
      return base;
   }

   const candidates = getOrchestratorWorkerCandidates(legacyModels);
   const candidateOptions = candidates.map(c => ({ value: c.name, name: c.name }));
   if (!candidateOptions.some(o => o.value === orch.planner)) {
      candidateOptions.unshift({ value: orch.planner, name: orch.planner });
   }
   if (!candidateOptions.some(o => o.value === orch.executor)) {
      candidateOptions.unshift({ value: orch.executor, name: orch.executor });
   }

   const matchedPreset = matchOrchestratorPreset(currentModelVal, orch);
   const presetOptions = [
      ...ORCHESTRATOR_PRESETS.map(p => ({
         value: p.id,
         name: p.label,
         description: p.detail,
      })),
      { value: 'custom', name: `Custom (${formatOrchestratorSummary(orch)})` },
   ];

   const orchOptions: AcpConfigOption[] = [
      {
         id: ORCH_PLANNER_CONFIG_ID,
         name: 'Orchestrator Planner',
         description:
            'Planner model saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.planner)',
         type: 'select',
         currentValue: orch.planner,
         options: candidateOptions,
      },
      {
         id: ORCH_EXECUTOR_CONFIG_ID,
         name: 'Orchestrator Worker',
         description:
            'Worker (Executor) model saved to ~/.gemini/antigravity-cli/settings.json (orchestrator.executor)',
         type: 'select',
         currentValue: orch.executor,
         options: candidateOptions,
      },
      {
         id: ORCH_PRESET_CONFIG_ID,
         name: 'Orchestrator Preset',
         description: 'Quick Neon / Carbon Planner → Worker pairing',
         type: 'select',
         currentValue: matchedPreset?.id ?? 'custom',
         options: presetOptions,
      },
   ];

   // Insert Orchestrator controls right after `model` option so they appear next to Model in Tern's bar
   const modelIdx = modelOpt ? base.indexOf(modelOpt) : -1;
   if (modelIdx >= 0) {
      return [...base.slice(0, modelIdx + 1), ...orchOptions, ...base.slice(modelIdx + 1)];
   }
   return [...orchOptions, ...base];
}

export function buildTernAvailableCommands(registry: CommandRegistry): AcpAvailableCommand[] {
   const out: AcpAvailableCommand[] = [
      {
         name: 'orch',
         description: '[AGY] Show or set Orchestrator Planner & Worker models (Neon / Carbon)',
         input: {
            hint: '[status | planner <model> | worker <model> | preset <id> | neon | carbon | reload]',
         },
      },
      {
         name: 'skills',
         description: '[OMP] Search & list installed skills with ClaudeKit flags and descriptions',
         input: { hint: '[filter]' },
      },
      {
         name: 'usage',
         description: '[AGY] Show Google Antigravity 5h & weekly quota usage (live, zero tokens)',
      },
      {
         name: 'yolo',
         description: '[AGY] Toggle YOLO mode (auto-approve all tool permissions, zero tokens)',
         input: { hint: '[on | off | status]' },
      },
      {
         name: 'login',
         description: '[AGY] Check auth status or sign in with Google (`status` | browser)',
         input: { hint: '[status]' },
      },
      {
         name: 'signout',
         description: '[AGY] Sign out of Antigravity and clear saved credentials',
      },
      {
         name: 'restore',
         description: '[OMP] Restore workspace files to a pre-turn git checkpoint',
         input: { hint: '[cp-id]' },
      },
      {
         name: 'btw',
         description: '[OMP] Ask a quick off-context side question without polluting chat',
         input: { hint: '<question>' },
      },
      {
         name: 'export',
         description: '[OMP] Export transcript + SVG charts to .agy-omp/exports',
         input: { hint: '[html | md]' },
      },
      {
         name: 'handoff',
         description: '[OMP] Generate a concise session handoff summary',
      },
      {
         name: 'stats',
         description: '[OMP] Show session & model performance telemetry + chart',
         input: { hint: '[7d | 30d | all]' },
      },
      {
         name: 'pick',
         description: '[OMP] Reply to pending numbered questions (e.g. /pick 1 2 or /1)',
         input: { hint: '<1 2 ...>' },
      },
   ];

   const seen = new Set<string>([
      'orch',
      'skills',
      'usage',
      'login',
      'signout',
      'restore',
      'btw',
      'export',
      'handoff',
      'stats',
      'pick',
   ]);
   const catTag: Record<string, string> = {
      antigravity: '[AGY]',
      project: '[Project]',
      ck: '[CK]',
      omp: '[OMP]',
      skill: '[Skill]',
   };
   const catOrder: Record<string, number> = {
      antigravity: 1,
      project: 2,
      ck: 3,
      omp: 4,
      skill: 5,
   };

   const entries = registry
      .getAll()
      .filter(e => !e.isBuiltin)
      .sort((a, b) => {
         const diff = (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9);
         if (diff !== 0) return diff;
         return a.name.localeCompare(b.name);
      });

   for (const e of entries) {
      const key = e.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const tag = catTag[e.category] ?? '';
      const desc = tag ? `${tag} ${e.description}` : e.description;
      const hint = registry.getInputHint(e.name);

      out.push({
         name: e.name,
         description: desc,
         ...(hint ? { input: { hint } } : {}),
      });
   }

   return out;
}

export function rewritePromptBlocks(
   blocks: AcpContentBlock[],
   registry: CommandRegistry
): {
   blocks: AcpContentBlock[];
   localCommand?: { cmd: string; arg: string };
   localShell?: ShellEscapeMatch;
   pickArg?: string;
} {
   const firstTextIdx = blocks.findIndex(b => b.type === 'text' && typeof b.text === 'string');
   if (firstTextIdx === -1) return { blocks };

   const rawText = (blocks[firstTextIdx]!.text ?? '').trim();

   // Check `!cmd` / `!!cmd` shell escape
   const shellEsc = parseShellEscape(rawText);
   if (shellEsc) {
      return { blocks, localShell: shellEsc };
   }

   // Check proxy-local instant commands (`/orch`, `/skills`, `/signout`, `/restore`, `/btw`, `/export`, `/handoff`, `/stats`, `/pick`)
   if (rawText.startsWith('/')) {
      const spaceIdx = rawText.search(/\s/);
      const token = (spaceIdx === -1 ? rawText.slice(1) : rawText.slice(1, spaceIdx)).toLowerCase();
      const arg = spaceIdx === -1 ? '' : rawText.slice(spaceIdx + 1).trim();

      if (token === 'orch' || token === 'orchestrator' || token === 'worker') {
         return { blocks, localCommand: { cmd: 'orch', arg } };
      }
      if (token === 'skills') {
         return { blocks, localCommand: { cmd: 'skills', arg } };
      }
      if (token === 'usage' || token === 'quota') {
         return { blocks, localCommand: { cmd: 'usage', arg } };
      }
      if (token === 'yolo') {
         return { blocks, localCommand: { cmd: 'yolo', arg } };
      }
      if (token === 'login' || token === 'signin' || token === 'auth') {
         return { blocks, localCommand: { cmd: 'login', arg } };
      }
      if (token === 'signout' || token === 'sign-out') {
         return { blocks, localCommand: { cmd: 'signout', arg } };
      }
      if (token === 'restore' || token === 'checkpoint' || token === 'checkpoints') {
         return { blocks, localCommand: { cmd: 'restore', arg } };
      }
      if (token === 'btw') {
         return { blocks, localCommand: { cmd: 'btw', arg } };
      }
      if (token === 'export') {
         return { blocks, localCommand: { cmd: 'export', arg } };
      }
      if (token === 'handoff') {
         return { blocks, localCommand: { cmd: 'handoff', arg } };
      }
      if (token === 'stats') {
         return { blocks, localCommand: { cmd: 'stats', arg } };
      }
      if (token === 'pick') {
         return { blocks, pickArg: arg };
      }
      if (/^[1-9]$/.test(token)) {
         return { blocks, pickArg: arg ? `${token} ${arg}` : token };
      }
      if (token === 'skill' && !arg) {
         return { blocks, localCommand: { cmd: 'skills', arg: '' } };
      }
      if (token === 'skill' && arg) {
         // `/skill cook --tdd fix` -> resolve as `/skill:cook --tdd fix`
         const sp = arg.search(/\s/);
         const skName = sp === -1 ? arg : arg.slice(0, sp);
         const skRest = sp === -1 ? '' : arg.slice(sp + 1).trim();
         const resolved = registry.resolveSubmission(
            skRest ? `/skill:${skName} ${skRest}` : `/skill:${skName}`
         );
         const next = [...blocks];
         next[firstTextIdx] = { ...blocks[firstTextIdx]!, text: resolved.text };
         return { blocks: next };
      }
   }

   // Normalize `/skill:<name>`, `ck-*`, short aliases, or local/OMP-only skills
   const resolved = registry.resolveSubmission(blocks[firstTextIdx]!.text ?? '');
   if (resolved.text !== blocks[firstTextIdx]!.text) {
      const next = [...blocks];
      next[firstTextIdx] = { ...blocks[firstTextIdx]!, text: resolved.text };
      return { blocks: next };
   }

   return { blocks };
}

export function resolveCandidateModelName(
   query: string,
   legacyModels: AcpLegacyModel[]
): string | null {
   const q = query.trim().toLowerCase();
   if (!q) return null;
   const candidates = getOrchestratorWorkerCandidates(legacyModels);

   const exact = candidates.find(c => c.name.toLowerCase() === q || c.id.toLowerCase() === q);
   if (exact) return exact.name;

   // Allow shorthand like "neon high", "hydrogen high", "carbon medium", "opus high"
   const tokens = q.split(/[\s()-]+/).filter(Boolean);
   const matched = candidates.find(c => {
      const low = c.name.toLowerCase();
      return tokens.every(t => low.includes(t));
   });
   return matched?.name ?? null;
}

export function formatSkillsMarkdown(registry: CommandRegistry, filter: string): string {
   const matches = registry.search(filter, { limit: 35, skillsOnly: true });
   if (matches.length === 0) {
      return `No skills matched \`${filter}\`.`;
   }

   const lines: string[] = [
      filter
         ? `### Skills matching \`${filter}\` (${matches.length})`
         : `### Installed Skills (showing ${matches.length} of ${registry.getSkills().length})`,
      '',
   ];

   let lastGroup = '';
   for (const m of matches) {
      if (m.entry.group !== lastGroup) {
         lastGroup = m.entry.group;
         lines.push(`#### ${lastGroup}`);
      }
      const hint = registry.getInputHint(m.entry.name);
      const hintStr = hint ? ` \`${hint}\`` : '';
      lines.push(`- **\`${m.entry.label}\`**${hintStr} — ${m.entry.description}`);
   }
   lines.push(
      '',
      '_Tip: Invoke any skill via `/<name>` or `/skill:<name>` (works at start or inline)._'
   );
   return lines.join('\n');
}

interface PendingUpstreamRpc {
   resolve: (result: unknown) => void;
   reject: (err: { code: number; message: string; data?: unknown }) => void;
}

interface PendingClientRpc {
   sessionId: string;
   resolve: (result: unknown) => void;
   reject: (err: { code: number; message: string; data?: unknown }) => void;
}

export class AgyAcpProxy {
   private proc: ReturnType<typeof Bun.spawn> | null = null;
   private upstreamNextId = 1_000_000;
   private pendingUpstream = new Map<JsonRpcId, PendingUpstreamRpc>();
   private clientNextId = 0;
   private pendingClient = new Map<JsonRpcId, PendingClientRpc>();
   private sessionsByClient = new Map<string, SessionTrack>();
   private clientIdByUpstream = new Map<string, string>();
   /** Client request id -> upstream request id while the request is in flight. */
   private clientRequestIds = new Map<JsonRpcId, JsonRpcId>();
   /** Client request ids cancelled by `$/cancel_request` or `session/cancel`. */
   private cancelledClientRequests = new Set<JsonRpcId>();
   /** Abort controllers for local `!cmd` shells running under a prompt request. */
   private activeShellAborts = new Map<JsonRpcId, AbortController>();
   /** Prompt request ids in flight per client session (for `session/cancel`). */
   private activePromptIdsBySession = new Map<string, Set<JsonRpcId>>();
   /** Upstream session ids whose replay updates must not reach the live transcript. */
   private replaySuppressedUpstreamIds = new Set<string>();
   private agyBinary: string;
   private agyArgs: string[];
   private skipPermissions: boolean;
   private stats = new StatsStore();

   constructor(opts: { agyBinary?: string; agyArgs?: string[] } = {}) {
      this.agyBinary = opts.agyBinary ?? process.env.AGY_BIN ?? 'agy';
      this.agyArgs = opts.agyArgs ?? ['acp', '--process-per-session', ...process.argv.slice(2)];
      this.skipPermissions = this.agyArgs.includes('--dangerously-skip-permissions');
   }

   private readSavedModel(): string | undefined {
      try {
         const saved = readAgyCliSettings().model;
         return typeof saved === 'string' && saved.trim() ? saved : undefined;
      } catch {
         // Unreadable settings must not break session startup or overwrite the file.
         return undefined;
      }
   }

   private readOrchestratorConfigSafe(): AgyOrchestratorConfig {
      try {
         return readOrchestratorConfig();
      } catch {
         // Unreadable settings keep the built-in defaults; writes stay blocked by updateAgyCliSettings.
         return defaultOrchestratorConfig();
      }
   }

   async start(): Promise<void> {
      const proc = Bun.spawn([this.agyBinary, ...this.agyArgs], {
         stdin: 'pipe',
         stdout: 'pipe',
         stderr: 'pipe',
         env: { ...process.env },
      });
      this.proc = proc;

      const cleanup = () => {
         for (const [, p] of this.pendingClient) {
            p.reject({ code: -32603, message: 'ACP proxy stopped' });
         }
         this.pendingClient.clear();
         this.stats.close();
         try {
            (this.proc?.stdin as { end?: () => void } | null)?.end?.();
         } catch {
            // ignore
         }
         try {
            this.proc?.kill();
         } catch {
            // ignore
         }
      };
      process.on('SIGINT', () => {
         cleanup();
         process.exit(0);
      });
      process.on('SIGTERM', () => {
         cleanup();
         process.exit(0);
      });

      // Forward upstream stderr straight to our stderr
      void this.pipeLines(proc.stderr as ReadableStream<Uint8Array>, line => {
         process.stderr.write(`${line}\n`);
      });

      // Read upstream JSON-RPC messages (agy acp -> proxy -> Tern)
      void this.pipeLines(proc.stdout as ReadableStream<Uint8Array>, line => {
         void this.handleUpstreamLine(line);
      });

      // Read client JSON-RPC messages (Tern -> proxy -> agy acp); shut down upstream cleanly on EOF
      void this.pipeLines(Bun.stdin.stream() as ReadableStream<Uint8Array>, line => {
         void this.handleClientLine(line);
      }).then(() => {
         cleanup();
      });

      proc.exited.then(code => {
         for (const [, p] of this.pendingUpstream) {
            p.reject({ code: -32603, message: `agy acp exited with code ${code}` });
         }
         this.pendingUpstream.clear();
         for (const [, p] of this.pendingClient) {
            p.reject({ code: -32603, message: `agy acp exited with code ${code}` });
         }
         this.pendingClient.clear();
         process.exit(code ?? 0);
      });
   }

   private sendToClient(msg: object): void {
      process.stdout.write(`${JSON.stringify(msg)}\n`);
   }

   private sendToUpstream(msg: object): void {
      if (!this.proc?.stdin || typeof this.proc.stdin === 'number') return;
      try {
         this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
         this.proc.stdin.flush?.();
      } catch {
         // ignore on shutdown
      }
   }

   private requestUpstream<T = unknown>(
      method: string,
      params?: unknown,
      clientRequestId?: JsonRpcId
   ): Promise<T> {
      const id = ++this.upstreamNextId;
      if (clientRequestId !== undefined) {
         this.clientRequestIds.set(clientRequestId, id);
      }
      const forgetClientRequest = () => {
         if (clientRequestId !== undefined && this.clientRequestIds.get(clientRequestId) === id) {
            this.clientRequestIds.delete(clientRequestId);
         }
      };
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      this.pendingUpstream.set(id, {
         resolve: (value: unknown) => {
            forgetClientRequest();
            resolve(value as T);
         },
         reject: (err: { code: number; message: string; data?: unknown }) => {
            forgetClientRequest();
            reject(err);
         },
      });
      this.sendToUpstream({
         jsonrpc: '2.0',
         id,
         method,
         ...(params !== undefined ? { params } : {}),
      });
      return promise;
   }

   private requestClient<T = unknown>(
      sessionId: string,
      method: string,
      params?: unknown
   ): Promise<T> {
      const id = `agy-omp-client-${++this.clientNextId}`;
      return new Promise<T>((resolve, reject) => {
         this.pendingClient.set(id, {
            sessionId,
            resolve: resolve as (v: unknown) => void,
            reject,
         });
         this.sendToClient({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
         });
      });
   }

   private async promptInteractiveQuestionsViaAcp(
      track: SessionTrack,
      questions: InteractiveQuestion[]
   ): Promise<string | null> {
      const state = {
         ...createQuestionPopupState(questions),
         answers: {} as Record<number, { selected: number[] }>,
      };

      for (let qIdx = 0; qIdx < questions.length; qIdx++) {
         const q = questions[qIdx]!;
         const sentAt = Date.now();
         let res: { outcome?: { outcome?: string; optionId?: string } } | null = null;
         try {
            res = await this.requestClient(
               track.clientSessionId,
               'session/request_permission',
               buildAcpQuestionPermissionParams(track.clientSessionId, q, qIdx, questions.length)
            );
         } catch {
            return null;
         }

         const elapsed = Date.now() - sentAt;
         if (elapsed < 40 && process.env.AGY_OMP_TEST_FAST_POPUP !== '1') {
            // Guard against auto-approving ACP clients silently confirming options without user interaction
            return null;
         }

         const outcome = res?.outcome;
         if (
            outcome?.outcome !== 'selected' ||
            !outcome.optionId ||
            outcome.optionId === '__custom__'
         ) {
            return null;
         }
         const match = /^opt_(\d+)$/.exec(outcome.optionId);
         if (!match) return null;
         const optIdx = Number.parseInt(match[1]!, 10);
         if (!Number.isFinite(optIdx) || optIdx < 0 || optIdx >= q.options.length) {
            return null;
         }
         state.answers[qIdx] = { selected: [optIdx] };
      }

      return formatQuestionAnswers(state);
   }

   private async pipeLines(
      stream: ReadableStream<Uint8Array>,
      onLine: (line: string) => void
   ): Promise<void> {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      try {
         while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
               const line = buf.slice(0, nl).replace(/\r$/, '');
               buf = buf.slice(nl + 1);
               if (line.length > 0) onLine(line);
               nl = buf.indexOf('\n');
            }
         }
         if (buf.trim().length > 0) onLine(buf.trim());
      } catch {
         // closed
      } finally {
         reader.releaseLock();
      }
   }

   private mapClientToUpstreamSessionId(clientSid: string): string {
      return this.sessionsByClient.get(clientSid)?.upstreamSessionId ?? clientSid;
   }

   private mapUpstreamToClientSessionId(upstreamSid: string): string {
      return this.clientIdByUpstream.get(upstreamSid) ?? upstreamSid;
   }

   private cancelPromptsForSession(clientSessionId: string): void {
      if (!clientSessionId) {
         for (const ids of this.activePromptIdsBySession.values()) {
            for (const id of ids) {
               this.cancelledClientRequests.add(id);
               this.activeShellAborts.get(id)?.abort();
            }
         }
         return;
      }
      const ids = this.activePromptIdsBySession.get(clientSessionId);
      if (!ids) return;
      for (const id of ids) {
         this.cancelledClientRequests.add(id);
         this.activeShellAborts.get(id)?.abort();
      }
   }

   private translateCancelParams(
      params: Record<string, unknown> | undefined
   ): Record<string, unknown> | null {
      if (!params) return null;
      const requestId = params.requestId;
      if (typeof requestId !== 'string' && typeof requestId !== 'number') return null;
      this.cancelledClientRequests.add(requestId);
      this.activeShellAborts.get(requestId)?.abort();
      const upstreamId = this.clientRequestIds.get(requestId);
      if (upstreamId === undefined) return null;
      return { ...params, requestId: upstreamId };
   }

   private emitSessionUpdate(clientSessionId: string, update: Record<string, unknown>): void {
      this.sendToClient({
         jsonrpc: '2.0',
         method: 'session/update',
         params: {
            sessionId: clientSessionId,
            update,
         },
      });
   }

   private emitVisualBlocks(
      track: SessionTrack,
      blocks: AcpContentBlock[],
      messageId?: string | null,
      annotations?: AnnotatedContentBlock['annotations']
   ): void {
      for (const block of blocks) {
         // ACP annotations (audience/meta) are not part of AcpContentBlock; carry them through.
         const annotated = annotations ? { ...block, annotations } : block;
         const content = annotated as AcpContentBlock;
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'agent_message_chunk',
            content,
            ...(messageId !== undefined ? { messageId } : {}),
         });
      }
   }

   private createActiveTurn(track: SessionTrack): ActiveTurnStream {
      return {
         visualStream: new AcpVisualStreamTransformer({
            ...readProxyVisualSettings(),
            cwd: track.cwd,
         }),
         currentReplyBuf: '',
         turnStartedAt: Date.now(),
         turnToolCalls: 0,
      };
   }

   private publishAvailableCommands(track: SessionTrack): void {
      this.emitSessionUpdate(track.clientSessionId, {
         sessionUpdate: 'available_commands_update',
         availableCommands: buildTernAvailableCommands(track.registry),
      });
   }

   private emitFormattedMarkdown(track: SessionTrack, markdown: string): void {
      const tx = new AcpVisualStreamTransformer({
         ...readProxyVisualSettings(),
         cwd: track.cwd,
      });
      const out = [...tx.push(markdown), ...tx.flush()];
      if (out.length === 0) {
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: markdown },
         });
         return;
      }
      this.emitVisualBlocks(track, out);
   }

   private flushVisualStream(track: SessionTrack): void {
      const turn = track.activeTurn;
      if (!turn) return;
      const tail = turn.visualStream.flush();
      if (tail.length > 0) {
         this.emitVisualBlocks(track, tail, turn.lastMessageId, turn.blockAnnotations);
      }
   }

   // ---- Client (Tern) -> Proxy -> Upstream (agy acp) ----

   private async handleClientLine(line: string): Promise<void> {
      let msg: RpcMessage;
      try {
         msg = JSON.parse(line);
      } catch {
         return;
      }

      // Response from Tern to an upstream agent request (or proxy-synthesized client popup)
      if ('id' in msg && !('method' in msg)) {
         const pending = this.pendingClient.get(msg.id);
         if (pending) {
            this.pendingClient.delete(msg.id);
            if (msg.error) pending.reject(msg.error);
            else pending.resolve(msg.result);
            return;
         }
         this.sendToUpstream(msg);
         return;
      }

      // Notification from Tern (e.g. session/cancel)
      if ('method' in msg && !('id' in msg)) {
         if (msg.method === 'session/cancel') {
            const cancelSid = String(msg.params?.sessionId ?? '');
            this.cancelPromptsForSession(cancelSid);
            for (const [id, p] of this.pendingClient) {
               if (!cancelSid || p.sessionId === cancelSid) {
                  this.pendingClient.delete(id);
                  p.reject({ code: -32800, message: 'Session cancelled' });
               }
            }
         }
         if (msg.method === '$/cancel_request') {
            const translated = this.translateCancelParams(msg.params);
            if (translated) {
               this.sendToUpstream({ ...msg, params: translated });
            }
            return;
         }
         if (msg.params?.sessionId) {
            msg = {
               ...msg,
               params: {
                  ...msg.params,
                  sessionId: this.mapClientToUpstreamSessionId(String(msg.params.sessionId)),
               },
            };
         }
         this.sendToUpstream(msg);
         return;
      }

      // Request from Tern
      const clientId = msg.id as JsonRpcId;
      const method = String(msg.method ?? '');
      const params = msg.params ?? {};

      try {
         if (method === 'session/new') {
            await this.handleSessionNew(clientId, params);
            return;
         }
         if (method === 'session/load' || method === 'session/resume') {
            await this.handleSessionLoadOrResume(clientId, method, params);
            return;
         }
         if (method === 'session/set_config_option') {
            await this.handleSetConfigOption(clientId, params);
            return;
         }
         if (method === 'session/set_mode') {
            await this.handleSessionSetMode(clientId, params);
            return;
         }
         if (method === 'session/prompt') {
            await this.handleSessionPrompt(clientId, params);
            return;
         }
         if (method === '$/cancel_request') {
            const translated = this.translateCancelParams(params);
            if (!translated) {
               this.sendToClient({ jsonrpc: '2.0', id: clientId, result: null });
               return;
            }
            const result = await this.requestUpstream(method, translated, clientId);
            this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
            return;
         }

         // Default transparent passthrough with sessionId translation
         const fwdParams =
            params && typeof params.sessionId === 'string'
               ? { ...params, sessionId: this.mapClientToUpstreamSessionId(params.sessionId) }
               : params;

         const result = await this.requestUpstream(method, fwdParams, clientId);
         this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
      } catch (cause) {
         const err = cause as Partial<NonNullable<JsonRpcResponse['error']>> | null;
         this.sendToClient({
            jsonrpc: '2.0',
            id: clientId,
            error: {
               code: typeof err?.code === 'number' ? err.code : -32603,
               message: typeof err?.message === 'string' ? err.message : String(err),
               ...(err?.data !== undefined ? { data: err.data } : {}),
            },
         });
      }
   }

   private async applySavedModelToTrack(track: SessionTrack): Promise<void> {
      const savedModel = this.readSavedModel();
      const plan = computeModelRestorePlan(
         typeof savedModel === 'string' ? savedModel : undefined,
         track.rawConfigOptions,
         track.legacyModels
      );
      if (!plan) return;

      try {
         if (plan.modelValue) {
            const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
               'session/set_config_option',
               {
                  sessionId: track.upstreamSessionId,
                  configId: plan.modelConfigId,
                  value: plan.modelValue,
               }
            );
            if (sw?.configOptions) {
               this.updateTrackConfig(track, sw.configOptions);
            }
         }
         if (plan.thoughtLevel) {
            const effOpt =
               track.rawConfigOptions.find(o => o.category === 'thought_level') ??
               track.rawConfigOptions.find(o => o.id === plan.effortConfigId);
            if (effOpt && String(effOpt.currentValue) !== plan.thoughtLevel) {
               const effSw = await this.requestUpstream<{
                  configOptions?: AcpConfigOption[];
               }>('session/set_config_option', {
                  sessionId: track.upstreamSessionId,
                  configId: effOpt.id,
                  value: plan.thoughtLevel,
               }).catch(() => null);
               if (effSw?.configOptions) {
                  this.updateTrackConfig(track, effSw.configOptions);
               }
            }
         }
      } catch {
         // keep server default if saved model is unavailable
      }
   }

   private async handleSessionNew(
      clientId: JsonRpcId,
      params: Record<string, unknown>
   ): Promise<void> {
      const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
      const res = await this.requestUpstream<AcpNewSessionResult>('session/new', params, clientId);
      const sid = String(res.sessionId);

      const track = this.registerSession(sid, cwd, res, params);

      // Auto-apply saved default model from `~/.gemini/antigravity-cli/settings.json` (e.g. "Orchestrator (Neon)")
      await this.applySavedModelToTrack(track);

      const savedMode = readSavedMode();
      if (savedMode) {
         await this.applyModeToTrack(track, savedMode, false).catch(() => {});
      }

      const orch = this.readOrchestratorConfigSafe();
      const enriched = buildEnrichedConfigOptions(
         track.rawConfigOptions,
         track.legacyModels,
         orch,
         track.yoloMode
      );
      const enrichedModes = buildEnrichedLegacyModes(
         track.legacyModes ?? (res.modes as AcpSessionModeState | null | undefined),
         track.yoloMode
      );

      this.sendToClient({
         jsonrpc: '2.0',
         id: clientId,
         result: {
            ...res,
            configOptions: enriched,
            ...(res.modes !== undefined ? { modes: enrichedModes } : {}),
         },
      });

      // Publish the proxy's own commands immediately; upstream commands merge in when advertised.
      this.publishAvailableCommands(track);
      void scanLocalSkills(cwd).then(skills => {
         track.registry.setLocalSkills(skills);
         this.publishAvailableCommands(track);
      });
   }

   private async handleSessionLoadOrResume(
      clientId: JsonRpcId,
      method: string,
      params: Record<string, unknown>
   ): Promise<void> {
      const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
      const res = await this.requestUpstream<Partial<AcpNewSessionResult>>(
         method,
         params,
         clientId
      );
      const sid = String(params.sessionId ?? res.sessionId);
      const track = this.registerSession(sid, cwd, res, params);
      track.hasTurns = true;

      await this.applySavedModelToTrack(track);

      const savedMode = readSavedMode();
      if (savedMode) {
         await this.applyModeToTrack(track, savedMode, false).catch(() => {});
      }

      const orch = this.readOrchestratorConfigSafe();
      const enriched = buildEnrichedConfigOptions(
         track.rawConfigOptions,
         track.legacyModels,
         orch,
         track.yoloMode
      );
      const enrichedModes = buildEnrichedLegacyModes(
         track.legacyModes ?? (res.modes as AcpSessionModeState | null | undefined),
         track.yoloMode
      );

      this.sendToClient({
         jsonrpc: '2.0',
         id: clientId,
         result: {
            ...res,
            configOptions: enriched,
            ...(res.modes !== undefined ? { modes: enrichedModes } : {}),
         },
      });

      this.publishAvailableCommands(track);
      void scanLocalSkills(cwd).then(skills => {
         track.registry.setLocalSkills(skills);
         this.publishAvailableCommands(track);
      });
   }

   private registerSession(
      sid: string,
      cwd: string,
      res: Partial<AcpNewSessionResult>,
      openParams?: Record<string, unknown>
   ): SessionTrack {
      const rawConfigOptions = Array.isArray(res.configOptions)
         ? (res.configOptions as AcpConfigOption[])
         : [];
      const legacyModels = Array.isArray(res.models?.availableModels)
         ? (res.models.availableModels as AcpLegacyModel[])
         : [];
      const legacyModes =
         res.modes && typeof res.modes === 'object' ? (res.modes as AcpSessionModeState) : null;

      const existing = this.sessionsByClient.get(sid);
      const track: SessionTrack = existing ?? {
         clientSessionId: sid,
         upstreamSessionId: sid,
         cwd,
         hasTurns: false,
         busy: false,
         rawConfigOptions: [],
         legacyModels: [],
         legacyModes: null,
         currentModelValue: '',
         currentModeValue: 'default',
         yoloMode: false,
         lastNonYoloModeValue: 'default',
         registry: new CommandRegistry(),
         rawAcpCommands: [],
         activeTurn: null,
         inFlightPrompts: new Set(),
         openParams: extractSessionOpenParams(openParams ?? {}),
         checkpoints: new CheckpointManager(cwd),
         turns: [],
         lastQuestions: [],
      };
      if (existing && existing.cwd !== cwd) {
         // A folder move reopens the same Tern session in a new workspace: old
         // checkpoints belong to the old repository and must not be applied here.
         existing.cwd = cwd;
         existing.checkpoints = new CheckpointManager(cwd);
         existing.activeTurn = null;
      }
      track.cwd = cwd;
      if (openParams) {
         track.openParams = extractSessionOpenParams(openParams);
      }
      if (legacyModels.length > 0) track.legacyModels = legacyModels;
      if (legacyModes) track.legacyModes = legacyModes;
      this.updateTrackConfig(track, rawConfigOptions);

      this.sessionsByClient.set(sid, track);
      this.clientIdByUpstream.set(track.upstreamSessionId, sid);
      return track;
   }

   private updateTrackConfig(track: SessionTrack, rawConfigOptions: AcpConfigOption[]): void {
      track.rawConfigOptions = rawConfigOptions;
      const mOpt = rawConfigOptions.find(isModelConfigOption);
      if (mOpt) track.currentModelValue = String(mOpt.currentValue);
      const modeOpt = rawConfigOptions.find(isModeConfigOption);
      if (modeOpt) {
         track.currentModeValue = String(modeOpt.currentValue);
         if (
            !track.yoloMode &&
            track.currentModeValue &&
            track.currentModeValue.toLowerCase() !== 'plan' &&
            !isYoloModeId(track.currentModeValue)
         ) {
            track.lastNonYoloModeValue = track.currentModeValue;
         }
      }
   }

   private async setUpstreamModeForTrack(
      track: SessionTrack,
      modeId: string,
      preferLegacyRpc = false
   ): Promise<void> {
      const modeOpt = track.rawConfigOptions.find(isModeConfigOption);
      if (modeOpt && !preferLegacyRpc) {
         const res = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
            'session/set_config_option',
            { sessionId: track.upstreamSessionId, configId: modeOpt.id, value: modeId }
         );
         if (Array.isArray(res?.configOptions)) {
            this.updateTrackConfig(track, res.configOptions);
         } else {
            modeOpt.currentValue = modeId;
            track.currentModeValue = modeId;
         }
         return;
      }

      if (track.legacyModes || preferLegacyRpc) {
         await this.requestUpstream('session/set_mode', {
            sessionId: track.upstreamSessionId,
            modeId,
         });
         if (track.legacyModes) {
            track.legacyModes = { ...track.legacyModes, currentModeId: modeId };
         }
         if (modeOpt) {
            modeOpt.currentValue = modeId;
         }
         track.currentModeValue = modeId;
         return;
      }

      if (modeOpt) {
         const res = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
            'session/set_config_option',
            { sessionId: track.upstreamSessionId, configId: modeOpt.id, value: modeId }
         );
         if (Array.isArray(res?.configOptions)) {
            this.updateTrackConfig(track, res.configOptions);
         } else {
            modeOpt.currentValue = modeId;
            track.currentModeValue = modeId;
         }
      }
   }

   private async applyModeToTrack(
      track: SessionTrack,
      modeId: string,
      persist: boolean,
      preferLegacyRpc = false
   ): Promise<void> {
      const target = resolveCanonicalModeId(
         modeId,
         track.rawConfigOptions,
         track.legacyModes?.availableModes
      );
      if (!target) return;

      if (isYoloModeId(target)) {
         const cur = track.currentModeValue;
         if (cur && cur.toLowerCase() !== 'plan' && !isYoloModeId(cur)) {
            track.lastNonYoloModeValue = cur;
         }
         track.yoloMode = true;
         const backing = resolveYoloBackingMode(
            track.rawConfigOptions,
            track.legacyModes?.availableModes
         );
         if (backing && track.currentModeValue !== backing) {
            await this.setUpstreamModeForTrack(track, backing, preferLegacyRpc);
         }
         if (persist) {
            saveDefaultMode(YOLO_MODE_ID);
         }
         return;
      }

      track.yoloMode = false;
      await this.setUpstreamModeForTrack(track, target, preferLegacyRpc);
      if (target.toLowerCase() !== 'plan') {
         track.lastNonYoloModeValue = target;
      }
      if (persist) {
         saveDefaultMode(target);
      }
   }

   private async handleSetConfigOption(
      clientId: JsonRpcId,
      params: Record<string, unknown>
   ): Promise<void> {
      const clientSid = String(params.sessionId ?? '');
      const configId = String(params.configId ?? '');
      const value = params.value;
      const track = this.sessionsByClient.get(clientSid);

      // 1. Proxy-managed Orchestrator Planner / Worker / Preset options
      if (
         track &&
         (configId === ORCH_PLANNER_CONFIG_ID ||
            configId === ORCH_EXECUTOR_CONFIG_ID ||
            configId === ORCH_PRESET_CONFIG_ID)
      ) {
         const orch = this.readOrchestratorConfigSafe();
         let switchModelId: string | undefined;

         if (configId === ORCH_PLANNER_CONFIG_ID && typeof value === 'string') {
            orch.planner = value;
         } else if (configId === ORCH_EXECUTOR_CONFIG_ID && typeof value === 'string') {
            orch.executor = value;
         } else if (configId === ORCH_PRESET_CONFIG_ID && typeof value === 'string') {
            const preset = ORCHESTRATOR_PRESETS.find(p => p.id === value);
            if (preset) {
               orch.planner = preset.planner;
               orch.executor = preset.executor;
               switchModelId = preset.orchestratorModelId;
            }
         }

         const writeRes = updateAgyCliSettings({ orchestrator: orch });
         if (!writeRes.ok) {
            this.sendToClient({
               jsonrpc: '2.0',
               id: clientId,
               error: { code: -32603, message: `Failed to save settings.json: ${writeRes.error}` },
            });
            return;
         }

         if (switchModelId && switchModelId !== track.currentModelValue) {
            const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
               'session/set_config_option',
               { sessionId: track.upstreamSessionId, configId: 'model', value: switchModelId }
            );
            if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
            this.persistActiveModelName(track);
         }

         const reload = await this.reloadWorkerTransparently(track);
         if (!reload.ok) {
            this.sendToClient({
               jsonrpc: '2.0',
               id: clientId,
               error: {
                  code: -32603,
                  message: reload.error ?? 'Worker reload failed',
               },
            });
            return;
         }

         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.sendToClient({
            jsonrpc: '2.0',
            id: clientId,
            result: { configOptions: enriched },
         });
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'config_option_update',
            configOptions: enriched,
         });
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'notice',
            severity: 'info',
            title: 'Orchestrator updated',
            description: `Planner: ${orch.planner} → Worker: ${orch.executor}`,
         });
         return;
      }

      // 2. Proxy-managed execution mode (virtual YOLO + defaultMode persistence)
      const modeOpt = track?.rawConfigOptions.find(isModeConfigOption);
      const isModeOption = Boolean(modeOpt ? configId === modeOpt.id : /^mode$/i.test(configId));

      if (track && isModeOption && typeof value === 'string') {
         const wasYolo = track.yoloMode;
         await this.applyModeToTrack(track, value, true);
         const orch = this.readOrchestratorConfigSafe();
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.sendToClient({
            jsonrpc: '2.0',
            id: clientId,
            result: { configOptions: enriched },
         });
         if (track.yoloMode !== wasYolo) {
            this.emitSessionUpdate(track.clientSessionId, {
               sessionUpdate: 'notice',
               severity: track.yoloMode ? 'warning' : 'info',
               title: track.yoloMode ? 'YOLO mode enabled' : 'YOLO mode disabled',
               description: track.yoloMode
                  ? 'Auto-approving all tool permission requests'
                  : `Switched to ${track.currentModeValue}`,
            });
         }
         return;
      }

      // 3. Upstream ACP config option (`model`, `thought_level`, etc.)
      const upstreamSid = track?.upstreamSessionId ?? clientSid;
      const res = await this.requestUpstream<Pick<AcpNewSessionResult, 'configOptions'>>(
         'session/set_config_option',
         {
            ...params,
            sessionId: upstreamSid,
         },
         clientId
      );

      if (track && Array.isArray(res?.configOptions)) {
         this.updateTrackConfig(track, res.configOptions as AcpConfigOption[]);
         if (configId === 'model' || configId === 'thought_level') {
            this.persistActiveModelName(track);
         }
         const orch = this.readOrchestratorConfigSafe();
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.sendToClient({
            jsonrpc: '2.0',
            id: clientId,
            result: { ...res, configOptions: enriched },
         });
         return;
      }

      this.sendToClient({ jsonrpc: '2.0', id: clientId, result: res });
   }

   private async handleSessionSetMode(
      clientId: JsonRpcId,
      params: Record<string, unknown>
   ): Promise<void> {
      const clientSid = String(params.sessionId ?? '');
      const modeId = String(params.modeId ?? '');
      const track = this.sessionsByClient.get(clientSid);

      if (!track) {
         const result = await this.requestUpstream('session/set_mode', params);
         this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
         return;
      }

      const wasYolo = track.yoloMode;
      await this.applyModeToTrack(track, modeId, true, true);

      const orch = this.readOrchestratorConfigSafe();
      const enriched = buildEnrichedConfigOptions(
         track.rawConfigOptions,
         track.legacyModels,
         orch,
         track.yoloMode
      );
      this.sendToClient({ jsonrpc: '2.0', id: clientId, result: {} });
      this.emitSessionUpdate(track.clientSessionId, {
         sessionUpdate: 'config_option_update',
         configOptions: enriched,
      });
      if (track.yoloMode !== wasYolo) {
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'notice',
            severity: track.yoloMode ? 'warning' : 'info',
            title: track.yoloMode ? 'YOLO mode enabled' : 'YOLO mode disabled',
            description: track.yoloMode
               ? 'Auto-approving all tool permission requests'
               : `Switched to ${track.currentModeValue}`,
         });
      }
   }

   private persistActiveModelName(track: SessionTrack): void {
      const mOpt = track.rawConfigOptions.find(o => o.category === 'model');
      const eOpt = track.rawConfigOptions.find(o => o.category === 'thought_level');
      if (!mOpt) return;
      const mName =
         flattenConfigOptions(mOpt.options).find(o => o.value === mOpt.currentValue)?.name ??
         String(mOpt.currentValue);
      const eName = eOpt
         ? (flattenConfigOptions(eOpt.options).find(o => o.value === eOpt.currentValue)?.name ??
           String(eOpt.currentValue))
         : null;
      const formatted = formatAgySettingsModelName(mName, eName);
      if (formatted) updateAgyCliSettings({ model: formatted });
   }

   /**
    * Transparently retires the old `agy acp` worker and boots a fresh worker that reads
    * the updated `~/.gemini/antigravity-cli/settings.json` (`orchestrator.planner`/`executor`)
    * without breaking Tern's open session tab.
    *
    * Reopens the same persistent session when it has history, preserving Tern's last
    * open parameters (MCP servers, additional directories, metadata). A failed reopen
    * is reported instead of silently substituting a blank session, and replay updates
    * from the internal `session/load` are not forwarded into Tern's live transcript.
    */
   private async reloadWorkerTransparently(track: SessionTrack): Promise<ReloadOutcome> {
      if (track.busy) {
         return { ok: false, error: 'Session is busy; cannot reload worker right now.' };
      }
      const oldUpstream = track.upstreamSessionId;
      const targetModel = track.currentModelValue;
      const wasYolo = track.yoloMode;
      const targetMode = wasYolo ? YOLO_MODE_ID : track.currentModeValue;
      const targetEffortOpt = track.rawConfigOptions.find(o => o.category === 'thought_level');
      const targetEffort = targetEffortOpt ? String(targetEffortOpt.currentValue) : undefined;
      const openBase = buildOpenRequestParams(track.openParams);

      try {
         await this.requestUpstream('session/close', { sessionId: oldUpstream }).catch(() => {});

         let newUpstream = oldUpstream;
         let res: Partial<AcpNewSessionResult> | null = null;

         if (track.hasTurns) {
            const reopenParams = { sessionId: oldUpstream, cwd: track.cwd, ...openBase };
            let lastError = '';
            this.replaySuppressedUpstreamIds.add(oldUpstream);
            try {
               try {
                  res = await this.requestUpstream<Partial<AcpNewSessionResult>>(
                     'session/load',
                     reopenParams
                  );
               } catch (loadErr) {
                  lastError = errorMessage(loadErr);
                  res = await this.requestUpstream<Partial<AcpNewSessionResult>>(
                     'session/resume',
                     reopenParams
                  );
                  lastError = '';
               }
            } catch (resumeErr) {
               lastError = errorMessage(resumeErr) || lastError;
            } finally {
               this.replaySuppressedUpstreamIds.delete(oldUpstream);
            }
            if (!res) {
               return {
                  ok: false,
                  error: `Failed to reopen session ${oldUpstream}: ${lastError || 'unknown error'}`,
               };
            }
         } else {
            res = await this.requestUpstream<AcpNewSessionResult>('session/new', {
               cwd: track.cwd,
               ...openBase,
            });
            newUpstream = String(res.sessionId);
         }

         this.clientIdByUpstream.delete(oldUpstream);
         track.upstreamSessionId = newUpstream;
         this.clientIdByUpstream.set(newUpstream, track.clientSessionId);

         if (Array.isArray(res.configOptions)) {
            this.updateTrackConfig(track, res.configOptions);
         }
         if (Array.isArray(res.models?.availableModels)) {
            track.legacyModels = res.models.availableModels;
         }
         if (res.modes && typeof res.modes === 'object') {
            track.legacyModes = res.modes as AcpSessionModeState;
         }

         if (targetModel && targetModel !== track.currentModelValue) {
            const modelConfigId = track.rawConfigOptions.find(isModelConfigOption)?.id ?? 'model';
            const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
               'session/set_config_option',
               { sessionId: newUpstream, configId: modelConfigId, value: targetModel }
            ).catch(() => null);
            if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
         }
         if (targetEffort) {
            const effOpt =
               track.rawConfigOptions.find(o => o.category === 'thought_level') ??
               track.rawConfigOptions.find(
                  o => /(effort|thought|reason)/i.test(o.id) && o.type === 'select'
               );
            if (effOpt && String(effOpt.currentValue) !== targetEffort) {
               const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
                  'session/set_config_option',
                  { sessionId: newUpstream, configId: effOpt.id, value: targetEffort }
               ).catch(() => null);
               if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
            }
         }
         if (
            targetMode &&
            (wasYolo || (targetMode !== 'default' && targetMode !== track.currentModeValue))
         ) {
            await this.applyModeToTrack(track, targetMode, false).catch(() => {});
         }
         this.publishAvailableCommands(track);
         return { ok: true };
      } catch (err) {
         return { ok: false, error: errorMessage(err) };
      }
   }

   private async handleSessionPrompt(
      clientId: JsonRpcId,
      params: Record<string, unknown>
   ): Promise<void> {
      const clientSid = String(params.sessionId ?? '');
      const track = this.sessionsByClient.get(clientSid);
      const blocks = Array.isArray(params.prompt) ? (params.prompt as AcpContentBlock[]) : [];

      if (!track) {
         const result = await this.requestUpstream('session/prompt', params, clientId);
         this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
         return;
      }

      let activePromptIds = this.activePromptIdsBySession.get(clientSid);
      if (!activePromptIds) {
         activePromptIds = new Set();
         this.activePromptIdsBySession.set(clientSid, activePromptIds);
      }
      activePromptIds.add(clientId);
      const isCancelled = () => this.cancelledClientRequests.has(clientId);
      const sendCancelled = () => {
         this.sendToClient({
            jsonrpc: '2.0',
            id: clientId,
            result: { stopReason: 'cancelled' },
         });
      };

      try {
         const rewritten = rewritePromptBlocks(blocks, track.registry);

         // Handle local `!cmd` / `!!cmd` shell escape
         if (rewritten.localShell) {
            const shellAbort = new AbortController();
            this.activeShellAborts.set(clientId, shellAbort);
            let shRes;
            try {
               shRes = await runLocalShell(
                  rewritten.localShell.command,
                  track.cwd,
                  undefined,
                  shellAbort.signal
               );
            } finally {
               this.activeShellAborts.delete(clientId);
            }
            if (isCancelled()) {
               sendCancelled();
               return;
            }
            if (rewritten.localShell.mode === 'local') {
               const md = [
                  `**Local shell** \`!${rewritten.localShell.command}\` · exit **${shRes.exitCode}** (${shRes.durationMs}ms)`,
                  '',
                  '```text',
                  shRes.output || '(no output)',
                  '```',
               ].join('\n');
               this.emitFormattedMarkdown(track, md);
               this.sendToClient({
                  jsonrpc: '2.0',
                  id: clientId,
                  result: { stopReason: 'end_turn' },
               });
               return;
            }
            const firstTxt = rewritten.blocks.findIndex(b => b.type === 'text');
            if (firstTxt !== -1) {
               rewritten.blocks[firstTxt] = {
                  type: 'text',
                  text: `Command \`${rewritten.localShell.command}\` exited with code ${shRes.exitCode} (${shRes.durationMs}ms):\n\`\`\`text\n${shRes.output || '(no output)'}\n\`\`\``,
               };
            }
         }

         // Handle proxy-local instant commands (`/orch`, `/skills`, `/usage`, `/signout`, `/restore`, `/btw`, `/export`, `/handoff`, `/stats`)
         if (rewritten.localCommand) {
            const replyMd = await this.runLocalProxyCommand(
               track,
               rewritten.localCommand.cmd,
               rewritten.localCommand.arg
            );
            if (isCancelled()) {
               sendCancelled();
               return;
            }
            this.emitFormattedMarkdown(track, replyMd);
            this.sendToClient({
               jsonrpc: '2.0',
               id: clientId,
               result: { stopReason: 'end_turn' },
            });
            return;
         }

         // Expand `/pick` or `/1` against the previous pending questions if present
         let finalBlocks = rewritten.blocks;
         if (rewritten.pickArg !== undefined) {
            const expandedPick = expandQuickPickCommand(rewritten.pickArg, track.lastQuestions);
            if (expandedPick) {
               const idx = finalBlocks.findIndex(b => b.type === 'text');
               if (idx !== -1) {
                  finalBlocks = [...finalBlocks];
                  finalBlocks[idx] = { ...finalBlocks[idx]!, text: expandedPick };
               }
            }
         }

         // Expand `@diff`, `@staged`, `@log`, `@status`, `@clipboard` smart mentions
         const txtIdx = finalBlocks.findIndex(b => b.type === 'text' && typeof b.text === 'string');
         let displayPromptText = '';
         if (txtIdx !== -1) {
            displayPromptText = finalBlocks[txtIdx]!.text ?? '';
            const mentionRes = await expandSmartMentions(displayPromptText, track.cwd);
            if (mentionRes.text !== displayPromptText) {
               finalBlocks = [...finalBlocks];
               finalBlocks[txtIdx] = { ...finalBlocks[txtIdx]!, text: mentionRes.text };
            }
         }
         if (isCancelled()) {
            sendCancelled();
            return;
         }

         await track.checkpoints
            .createSnapshot(displayPromptText || 'Prompt turn')
            .catch(() => null);
         if (isCancelled()) {
            sendCancelled();
            return;
         }

         let currentBlocks = finalBlocks;
         let currentDisplayPrompt = displayPromptText;
         let lastResult: unknown = { stopReason: 'end_turn' };

         for (let round = 0; round < 5; round++) {
            if (isCancelled()) {
               lastResult = { stopReason: 'cancelled' };
               break;
            }
            if (!track.activeTurn) {
               track.activeTurn = this.createActiveTurn(track);
            }
            track.busy = true;
            track.hasTurns = true;

            let result: unknown;
            track.inFlightPrompts.add(clientId);
            try {
               result = await this.requestUpstream(
                  'session/prompt',
                  {
                     ...params,
                     sessionId: track.upstreamSessionId,
                     prompt: currentBlocks,
                  },
                  clientId
               );
            } finally {
               track.inFlightPrompts.delete(clientId);
            }
            lastResult = result;

            // A steer prompt is still in flight: it owns the shared stream and will
            // flush/finish the turn when the last overlapping prompt completes.
            if (track.inFlightPrompts.size > 0) {
               this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
               return;
            }

            const turn = track.activeTurn;
            this.flushVisualStream(track);
            track.activeTurn = null;
            const stopReason = promptStopReason(result);
            if (isCancelled() || stopReason === 'cancelled') {
               track.lastQuestions = [];
               this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
               return;
            }

            if (turn) {
               const durationMs = Math.max(0, Date.now() - turn.turnStartedAt);
               const replyText = turn.currentReplyBuf;
               if (currentDisplayPrompt || replyText) {
                  track.turns.push({
                     prompt: currentDisplayPrompt,
                     reply: replyText,
                     at: turn.turnStartedAt,
                     durationMs,
                  });
               }
               this.stats.recordTurn({
                  sessionId: track.clientSessionId,
                  model: track.currentModelValue || 'Antigravity',
                  cwd: track.cwd,
                  durationMs,
                  charsOut: replyText.length,
                  tokPerSec:
                     durationMs > 0 && replyText.length > 0
                        ? replyText.length / 4 / Math.max(0.25, durationMs / 1000)
                        : 0,
                  toolCalls: turn.turnToolCalls,
                  source: 'acp-proxy',
               });

               const qs = extractInteractiveQuestions(replyText);
               track.lastQuestions = qs;
               if (qs.length > 0 && readProxyVisualSettings().questionPopup) {
                  const popupAnswer = await this.promptInteractiveQuestionsViaAcp(track, qs);
                  if (popupAnswer && !isCancelled()) {
                     const quoted = popupAnswer.replace(/\n/g, '\n> ');
                     this.emitSessionUpdate(track.clientSessionId, {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: `\n\n> **Selected:**\n> ${quoted}\n\n` },
                     });
                     currentBlocks = [{ type: 'text', text: popupAnswer }];
                     currentDisplayPrompt = popupAnswer;
                     track.lastQuestions = [];
                     continue;
                  }
               }

               if (qs.length > 0 && !isCancelled()) {
                  const hint =
                     qs.length === 1
                        ? '\n\n_Quick pick: reply with `/pick 1` or `/1`_'
                        : `\n\n_Quick pick: reply with \`/pick ${qs.map(() => '1').join(' ')}\`_`;
                  this.emitSessionUpdate(track.clientSessionId, {
                     sessionUpdate: 'agent_message_chunk',
                     content: { type: 'text', text: hint },
                  });
               }
            }

            this.sendToClient({ jsonrpc: '2.0', id: clientId, result });
            return;
         }

         this.sendToClient({ jsonrpc: '2.0', id: clientId, result: lastResult });
      } catch (err) {
         if (track.inFlightPrompts.size === 0) {
            this.flushVisualStream(track);
            track.activeTurn = null;
         }
         throw err;
      } finally {
         activePromptIds.delete(clientId);
         if (activePromptIds.size === 0) this.activePromptIdsBySession.delete(clientSid);
         this.cancelledClientRequests.delete(clientId);
         if (track.inFlightPrompts.size === 0) {
            track.busy = false;
            track.activeTurn = null;
         }
      }
   }

   private async runLocalProxyCommand(
      track: SessionTrack,
      cmd: string,
      arg: string
   ): Promise<string> {
      if (cmd === 'skills') {
         return formatSkillsMarkdown(track.registry, arg);
      }
      if (cmd === 'usage') {
         const snapshot = await fetchAgyUsage({ binary: this.agyBinary });
         return formatUsageMarkdown(snapshot, track.currentModelValue);
      }
      if (cmd === 'yolo') {
         const sub = arg.trim().toLowerCase();
         if (sub === 'status') {
            return track.yoloMode
               ? `**YOLO mode is ON** (backing mode: \`${track.currentModeValue}\`, saved default: \`${readSavedMode() ?? 'none'}\`).`
               : `**YOLO mode is OFF** (active mode: \`${track.currentModeValue}\`, saved default: \`${readSavedMode() ?? 'none'}\`).`;
         }

         let enable: boolean;
         if (sub === 'on' || sub === 'enable') {
            enable = true;
         } else if (sub === 'off' || sub === 'disable') {
            enable = false;
         } else if (!sub) {
            enable = !track.yoloMode;
         } else {
            return `Unknown \`/yolo\` option \`${arg.trim()}\`. Usage: \`/yolo [on | off | status]\`.`;
         }

         const target = enable
            ? YOLO_MODE_ID
            : track.lastNonYoloModeValue && !isYoloModeId(track.lastNonYoloModeValue)
              ? track.lastNonYoloModeValue
              : 'default';

         await this.applyModeToTrack(track, target, true);

         const orch = this.readOrchestratorConfigSafe();
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'config_option_update',
            configOptions: enriched,
         });
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'current_mode_update',
            currentModeId: track.yoloMode ? YOLO_MODE_ID : track.currentModeValue,
         });

         return track.yoloMode
            ? `**YOLO mode enabled** — auto-approving all tool permission requests (backing mode: \`${track.currentModeValue}\`).`
            : `**YOLO mode disabled** — restored mode \`${track.currentModeValue}\`.`;
      }
      if (cmd === 'login') {
         const sub = arg.trim().toLowerCase();
         if (sub === 'status' || sub === '--status') {
            const st = await checkAgyAuthStatus({ binary: this.agyBinary });
            return st.signedIn
               ? `**Antigravity Auth**: Signed in.\n\n${st.detail}`
               : `**Antigravity Auth**: Not signed in.\n\n${st.detail}`;
         }
         if (sub.includes('--no-browser')) {
            return 'Headless `--no-browser` code paste requires an interactive terminal. Run `agy-omp login --no-browser` (or `agy login --no-browser`) in a terminal.';
         }
         const res = await runAgyLogin({ binary: this.agyBinary });
         if (res.ok) {
            return `**Signed in to Antigravity.**\n\n${res.summary}\n\n_Open a new session or run \`/orch reload\` to use the updated account._`;
         }
         return `**Antigravity sign-in failed.**\n\n${res.summary}\n\n_For headless/SSH flow, run \`agy-omp login --no-browser\` in a terminal._`;
      }
      if (cmd === 'signout') {
         await this.requestUpstream('logout', {}).catch(() => {});
         const res = await runAgyLogout({ binary: this.agyBinary });
         return res.ok
            ? `**Signed out of Antigravity.**\n\n${res.summary}`
            : `**Sign-out finished with warnings.**\n\n${res.summary}`;
      }
      if (cmd === 'restore') {
         if (!arg.trim()) {
            return track.checkpoints.formatMarkdown();
         }
         if (track.busy) {
            return '**Restore refused:** wait for the current turn to finish (or press Esc) before rewinding.';
         }
         const res = await track.checkpoints.rewindTo(arg);
         return res.ok
            ? `**Checkpoint restored.**\n\n${res.message}`
            : `**Restore failed:** ${res.message}`;
      }
      if (cmd === 'btw') {
         if (!arg.trim()) return 'Usage: `/btw <question>`';
         const lastReply = track.turns[track.turns.length - 1]?.reply ?? '';
         const res = await runBtwQuestion({
            question: arg,
            cwd: track.cwd,
            recentContext: lastReply,
            agyBinary: this.agyBinary,
         });
         return `> _[/btw off-context · ${(res.durationMs / 1000).toFixed(1)}s]_\n\n${res.answer}`;
      }
      if (cmd === 'export') {
         const fmt = arg.trim().toLowerCase() === 'md' ? 'md' : 'html';
         const items = buildExportItemsFromTurns(track.turns);
         const out = await exportTranscript(
            items,
            {
               sessionId: track.clientSessionId,
               cwd: track.cwd,
               modelLabel: track.currentModelValue || 'Antigravity',
            },
            fmt
         );
         return `**Exported ${fmt.toUpperCase()} transcript:** \`${out.path}\` (${out.bytes} bytes)`;
      }
      if (cmd === 'handoff') {
         const items = buildExportItemsFromTurns(track.turns);
         return buildHandoffMarkdown(items, {
            sessionId: track.clientSessionId,
            cwd: track.cwd,
            modelLabel: track.currentModelValue || 'Antigravity',
         });
      }
      if (cmd === 'stats') {
         const clean = arg.trim().toLowerCase();
         const range: StatsRange = clean === '7d' || clean === 'all' ? clean : '30d';
         return this.stats.formatStatsMarkdown(range);
      }

      // `/orch` command
      const orch = this.readOrchestratorConfigSafe();
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? 'status').toLowerCase();
      const rest = parts.slice(1).join(' ').trim();

      if (sub === 'status' || !arg.trim()) {
         const presetLines = ORCHESTRATOR_PRESETS.map(
            p => `- \`/orch preset ${p.id}\` — **${p.label}** (${p.detail})`
         ).join('\n');
         return [
            '### Orchestrator Configuration',
            `- **Active Model**: \`${track.currentModelValue}\``,
            `- **Planner**: **${orch.planner}**`,
            `- **Worker (Executor)**: **${orch.executor}**`,
            '',
            '### Quick Commands',
            '- `/orch planner <model>` — e.g. `/orch planner neon high` or `/orch planner carbon high`',
            '- `/orch worker <model>` — e.g. `/orch worker hydrogen high` or `/orch worker neon high`',
            '- `/orch neon` / `/orch carbon` — Switch active model to Orchestrator (Neon) or Orchestrator (Carbon)',
            '- `/orch reload` — Reload ACP worker immediately to apply settings',
            '',
            '### Presets',
            presetLines,
         ].join('\n');
      }

      if (sub === 'neon' || sub === 'carbon' || sub === 'argon') {
         const targetId =
            sub === 'neon'
               ? 'gemini-pro-orchestrator-neon'
               : sub === 'carbon'
                 ? 'gemini-pro-orchestrator'
                 : 'gemini-pro-orchestrator-argon';
         const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
            'session/set_config_option',
            { sessionId: track.upstreamSessionId, configId: 'model', value: targetId }
         );
         if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
         this.persistActiveModelName(track);
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'config_option_update',
            configOptions: enriched,
         });
         return `Switched to **Orchestrator (${sub[0]!.toUpperCase() + sub.slice(1)})**.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**`;
      }

      if (
         sub === 'planner' ||
         sub === 'plan' ||
         sub === 'worker' ||
         sub === 'executor' ||
         sub === 'exec'
      ) {
         const isPlanner = sub === 'planner' || sub === 'plan';
         const resolved = resolveCandidateModelName(rest, track.legacyModels);
         if (!resolved) {
            const list = getOrchestratorWorkerCandidates(track.legacyModels)
               .map(c => `- \`${c.name}\``)
               .join('\n');
            return `Could not match model \`${rest || '(empty)'}\`.\n\nAvailable models:\n${list}`;
         }
         if (isPlanner) orch.planner = resolved;
         else orch.executor = resolved;
         updateAgyCliSettings({ orchestrator: orch });
         const reload = await this.reloadWorkerTransparently(track);
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'config_option_update',
            configOptions: enriched,
         });
         const reloadLine = reload.ok
            ? 'yes (active immediately)'
            : `failed (${reload.error ?? 'unknown error'}); saved and will apply on next reload`;
         return `Updated Orchestrator **${isPlanner ? 'Planner' : 'Worker'}** → **${resolved}**.\n- Active pair: **${orch.planner}** → **${orch.executor}**\n- Worker reloaded: ${reloadLine}`;
      }

      if (sub === 'preset') {
         const preset = ORCHESTRATOR_PRESETS.find(
            p =>
               p.id.toLowerCase() === rest.toLowerCase() ||
               p.label.toLowerCase().includes(rest.toLowerCase())
         );
         if (!preset) {
            return `Unknown preset \`${rest}\`. Available: ${ORCHESTRATOR_PRESETS.map(p => `\`${p.id}\``).join(', ')}.`;
         }
         orch.planner = preset.planner;
         orch.executor = preset.executor;
         updateAgyCliSettings({ orchestrator: orch });
         const sw = await this.requestUpstream<{ configOptions?: AcpConfigOption[] }>(
            'session/set_config_option',
            {
               sessionId: track.upstreamSessionId,
               configId: 'model',
               value: preset.orchestratorModelId,
            }
         );
         if (sw?.configOptions) this.updateTrackConfig(track, sw.configOptions);
         this.persistActiveModelName(track);
         const reload = await this.reloadWorkerTransparently(track);
         const enriched = buildEnrichedConfigOptions(
            track.rawConfigOptions,
            track.legacyModels,
            orch,
            track.yoloMode
         );
         this.emitSessionUpdate(track.clientSessionId, {
            sessionUpdate: 'config_option_update',
            configOptions: enriched,
         });
         return `Applied preset **${preset.label}**.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**${reload.ok ? '' : `\n- **Worker reload failed:** ${reload.error ?? 'unknown error'}`}`;
      }

      if (sub === 'reload') {
         const reload = await this.reloadWorkerTransparently(track);
         return reload.ok
            ? `Reloaded ACP worker.\n- Planner: **${orch.planner}**\n- Worker: **${orch.executor}**`
            : `Could not reload worker: ${reload.error ?? 'unknown error'}`;
      }

      return `Unknown \`/orch\` subcommand \`${sub}\`. Run \`/orch\` to see usage and presets.`;
   }

   // ---- Upstream (agy acp) -> Proxy -> Client (Tern) ----

   private async handleUpstreamLine(line: string): Promise<void> {
      let msg: RpcMessage;
      try {
         msg = JSON.parse(line);
      } catch {
         return;
      }

      // Response to a proxy-initiated upstream request
      if ('id' in msg && !('method' in msg)) {
         const pending = this.pendingUpstream.get(msg.id);
         if (pending) {
            this.pendingUpstream.delete(msg.id);
            if (msg.error) pending.reject(msg.error);
            else pending.resolve(msg.result);
            return;
         }
         // Otherwise forward response verbatim to Tern
         this.sendToClient(msg);
         return;
      }

      // Incoming notification from agy acp (e.g. session/update)
      if ('method' in msg && !('id' in msg)) {
         if (msg.method === 'session/update' && msg.params?.sessionId && msg.params?.update) {
            const upstreamSid = String(msg.params.sessionId);
            // A proxy-initiated `session/load` replays history; Tern did not ask
            // for it, so keep it out of the live transcript.
            if (this.replaySuppressedUpstreamIds.has(upstreamSid)) {
               return;
            }
            const clientSid = this.mapUpstreamToClientSessionId(upstreamSid);
            const track = this.sessionsByClient.get(clientSid);
            const update = msg.params.update as AcpSessionUpdate;

            if (track && update.sessionUpdate === 'available_commands_update') {
               track.rawAcpCommands = Array.isArray(update.availableCommands)
                  ? (update.availableCommands as AcpAvailableCommand[])
                  : [];
               track.registry.setAcpCommands(track.rawAcpCommands);
               this.publishAvailableCommands(track);
               return;
            }

            if (track && update.sessionUpdate === 'config_option_update') {
               const rawOpts = Array.isArray(update.configOptions)
                  ? (update.configOptions as AcpConfigOption[])
                  : [];
               this.updateTrackConfig(track, rawOpts);
               if (track.yoloMode && track.currentModeValue.toLowerCase() === 'plan') {
                  track.yoloMode = false;
               }
               const orch = this.readOrchestratorConfigSafe();
               this.emitSessionUpdate(clientSid, {
                  sessionUpdate: 'config_option_update',
                  configOptions: buildEnrichedConfigOptions(
                     rawOpts,
                     track.legacyModels,
                     orch,
                     track.yoloMode
                  ),
               });
               return;
            }

            if (track && update.sessionUpdate === 'current_mode_update') {
               const nextMode = String(update.currentModeId ?? '');
               if (nextMode) {
                  track.currentModeValue = nextMode;
                  if (track.legacyModes) {
                     track.legacyModes = { ...track.legacyModes, currentModeId: nextMode };
                  }
               }
               if (track.yoloMode) {
                  if (nextMode.toLowerCase() === 'plan') {
                     track.yoloMode = false;
                     this.emitSessionUpdate(clientSid, {
                        ...update,
                        currentModeId: nextMode,
                     });
                  } else {
                     this.emitSessionUpdate(clientSid, {
                        ...update,
                        currentModeId: YOLO_MODE_ID,
                     });
                  }
                  return;
               }
               if (nextMode && !isYoloModeId(nextMode) && nextMode.toLowerCase() !== 'plan') {
                  track.lastNonYoloModeValue = nextMode;
               }
               this.emitSessionUpdate(clientSid, update);
               return;
            }

            if (track && update.sessionUpdate === 'tool_call' && track.activeTurn) {
               track.activeTurn.turnToolCalls += 1;
            }

            if (
               update.sessionUpdate === 'agent_message_chunk' &&
               update.content?.type === 'text' &&
               typeof update.content.text === 'string'
            ) {
               // AcpContentBlock omits optional ACP annotations; inspect them as wire data.
               const annotated = update.content as AnnotatedContentBlock;
               if (isAssistantOnlyContent(update.content)) {
                  // Assistant-only chunks are not shown; forward untouched so Tern's
                  // own audience filtering suppresses them, and never record or
                  // question-detect them.
                  this.sendToClient({
                     ...msg,
                     params: {
                        ...msg.params,
                        sessionId: clientSid,
                     },
                  });
                  return;
               }
               const turn = track?.activeTurn;
               if (track && turn) {
                  turn.lastMessageId = update.messageId;
                  turn.currentReplyBuf += update.content.text;
                  turn.blockAnnotations = annotated.annotations;
                  const emitted = turn.visualStream.push(update.content.text);
                  if (emitted.length > 0) {
                     this.emitVisualBlocks(track, emitted, update.messageId, annotated.annotations);
                  }
                  return;
               }
               // No active turn owner: forward unchanged, keeping annotations intact.
               this.sendToClient({
                  ...msg,
                  params: {
                     ...msg.params,
                     sessionId: clientSid,
                  },
               });
               return;
            }

            if (track && update.sessionUpdate !== 'agent_message_chunk') {
               this.flushVisualStream(track);
            }

            // Default session/update passthrough with translated sessionId
            this.sendToClient({
               ...msg,
               params: {
                  ...msg.params,
                  sessionId: clientSid,
               },
            });
            return;
         }

         this.sendToClient(msg);
         return;
      }

      // Incoming request from agy acp to client (e.g. session/request_permission, fs/*)
      if ('method' in msg && 'id' in msg) {
         if (msg.method === 'session/request_permission') {
            const upstreamSid = String(msg.params?.sessionId ?? '');
            const clientSid = upstreamSid ? this.mapUpstreamToClientSessionId(upstreamSid) : '';
            const track = clientSid ? this.sessionsByClient.get(clientSid) : undefined;
            if (this.skipPermissions || track?.yoloMode) {
               const opts = Array.isArray(msg.params?.options) ? msg.params.options : [];
               const chosen = selectAutoApproveOption(opts);
               if (chosen) {
                  this.sendToUpstream({
                     jsonrpc: '2.0',
                     id: msg.id,
                     result: { outcome: { outcome: 'selected', optionId: chosen.optionId } },
                  });
                  return;
               }
            }
         }
         if (msg.params?.sessionId) {
            msg = {
               ...msg,
               params: {
                  ...msg.params,
                  sessionId: this.mapUpstreamToClientSessionId(String(msg.params.sessionId)),
               },
            };
         }
         this.sendToClient(msg);
      }
   }
}

if (import.meta.main) {
   const proxy = new AgyAcpProxy();
   await proxy.start();
}
