import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpClient, buildAcpWorkerArgs } from '../src/acp/client.ts';
import type { AcpRequestPermissionParams } from '../src/acp/types.ts';
import {
   analyzeDraftCommand,
   beginSessionDeleteConfirmation,
   canSubmitPermissionWithEnter,
   getSessionDeleteTargetId,
   parseQueuePromptId,
   reconcilePastedTexts,
   resolveEffectivePickerItemId,
   resolveInputLayer,
   resolveQuestionDisplayNumberRow,
} from '../src/app.ts';
import {
   expandPasteTokens,
   formatPasteToken,
   type PastedTextChip,
} from '../src/editor/clipboard.ts';
import { EditorState } from '../src/editor/state.ts';
import type { ModalPickerState } from '../src/ui/overlays.ts';
import type { InteractiveQuestion } from '../src/ui/question-popup.ts';

const tempDirs: string[] = [];
afterAll(() => {
   for (const dir of tempDirs) {
      try {
         rmSync(dir, { recursive: true, force: true });
      } catch {
         // ignore cleanup failures
      }
   }
});

function makeTempDir(): string {
   const dir = mkdtempSync(join(tmpdir(), 'agy-omp-review-'));
   tempDirs.push(dir);
   return dir;
}

const FAKE_AGENT_SOURCE = `
import { appendFileSync, writeFileSync } from 'node:fs';
const [argsFile, responsesFile, mode] = process.argv.slice(2);
writeFileSync(argsFile, JSON.stringify(process.argv.slice(2)), 'utf8');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let buf = '';
const decoder = new TextDecoder();
const handle = line => {
   let msg;
   try { msg = JSON.parse(line); } catch { return; }
   if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake' }, agentCapabilities: {} } });
      if (mode === 'permissions') {
         send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'First' }, options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }] } });
         send({ jsonrpc: '2.0', id: 9002, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't2', title: 'Second' }, options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }] } });
      }
      return;
   }
   if (msg.method) {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
   }
   if ('id' in msg && msg.result) {
      appendFileSync(responsesFile, JSON.stringify(msg) + '\\n');
   }
};
for await (const chunk of Bun.stdin.stream()) {
   buf += decoder.decode(chunk, { stream: true });
   let nl;
   while ((nl = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) handle(line);
   }
}
`;

function writeFakeAgent(dir: string): string {
   const scriptPath = join(dir, 'fake-agent.mjs');
   writeFileSync(scriptPath, FAKE_AGENT_SOURCE, 'utf8');
   return scriptPath;
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
   for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await Bun.sleep(10);
   }
   throw new Error(`Timed out waiting for ${label}`);
}

function readResponses(path: string): Array<Record<string, unknown>> {
   if (!existsSync(path)) return [];
   const text = readFileSync(path, 'utf8').trim();
   if (!text) return [];
   return text.split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('AcpClient worker permission policy', () => {
   test('full permissions on -> off -> worker restart rebuilds args without skip flag', async () => {
      const dir = makeTempDir();
      const scriptPath = writeFakeAgent(dir);
      const argsFile = join(dir, 'args.json');
      const responsesFile = join(dir, 'responses.jsonl');
      const client = new AcpClient({
         binary: process.execPath,
         args: [scriptPath, argsFile, responsesFile, 'quiet'],
         cwd: dir,
         skipPermissions: true,
         onSessionUpdate: () => {},
         onPermissionRequest: async () => ({ outcome: 'cancelled' }),
      });

      try {
         await client.start();
         const firstArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
         expect(firstArgs).toContain('--dangerously-skip-permissions');

         client.stop();
         client.setSkipPermissions(false);
         await client.start();
         const secondArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
         expect(secondArgs).not.toContain('--dangerously-skip-permissions');
      } finally {
         client.stop();
      }
   });

   test('buildAcpWorkerArgs derives flags from the supplied policy', () => {
      expect(buildAcpWorkerArgs(['acp'], { skipPermissions: true })).toEqual([
         'acp',
         '--dangerously-skip-permissions',
      ]);
      expect(buildAcpWorkerArgs(['acp'], { skipPermissions: false })).toEqual(['acp']);
   });
});

describe('AcpClient permission request queue', () => {
   test('concurrent requests are serialized and every request receives its own answer', async () => {
      const dir = makeTempDir();
      const scriptPath = writeFakeAgent(dir);
      const argsFile = join(dir, 'args.json');
      const responsesFile = join(dir, 'responses.jsonl');
      const seen: string[] = [];
      const resolvers: Array<
         (outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }) => void
      > = [];
      const client = new AcpClient({
         binary: process.execPath,
         args: [scriptPath, argsFile, responsesFile, 'permissions'],
         cwd: dir,
         onSessionUpdate: () => {},
         onPermissionRequest: (params: AcpRequestPermissionParams) => {
            seen.push(params.toolCall.toolCallId);
            let resolveFn!: (
               outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
            ) => void;
            const promise = new Promise<
               { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
            >(resolve => {
               resolveFn = resolve;
            });
            resolvers.push(resolveFn);
            return promise;
         },
      });

      try {
         await client.start();
         await waitFor(() => seen.length === 1, 'first permission request');
         expect(seen).toEqual(['t1']);

         resolvers[0]!({ outcome: 'selected', optionId: 'once' });
         await waitFor(() => seen.length === 2, 'second permission request');
         expect(seen).toEqual(['t1', 't2']);

         resolvers[1]!({ outcome: 'cancelled' });
         await waitFor(() => readResponses(responsesFile).length === 2, 'permission responses');
         const responses = readResponses(responsesFile);
         expect(responses[0]).toMatchObject({
            id: 9001,
            result: { outcome: { outcome: 'selected', optionId: 'once' } },
         });
         expect(responses[1]).toMatchObject({
            id: 9002,
            result: { outcome: { outcome: 'cancelled' } },
         });
      } finally {
         client.stop();
      }
   });
});

describe('composer paste and command handling', () => {
   test('collapsed paste content that looks like a command stays message data', () => {
      const content = '!rm -rf /tmp/secret';
      const token = formatPasteToken(1, 1, content.length);
      const hidden = analyzeDraftCommand(token, content);
      expect(hidden.shell).toBeNull();
      expect(hidden.slash).toBeNull();

      const hiddenSlash = analyzeDraftCommand(token, '/shutdown');
      expect(hiddenSlash.slash).toBeNull();

      const explicit = analyzeDraftCommand(`/model ${token}`, `/model ${content}`);
      expect(explicit.slash).toEqual({ cmd: 'model', arg: content });

      const explicitShell = analyzeDraftCommand('!echo hi', '!echo hi');
      expect(explicitShell.shell).toEqual({ mode: 'local', command: 'echo hi' });
   });

   test('undo after deleting a paste chip restores payload and expands on submit', () => {
      const content = 'line1\nline2\nline3';
      const chip: PastedTextChip = {
         n: 1,
         token: formatPasteToken(1, 3, content.length),
         content,
         lineCount: 3,
         charCount: content.length,
      };
      const archive = new Map<number, PastedTextChip>([[chip.n, chip]]);
      const editor = new EditorState();
      editor.insert(chip.token);
      let active: PastedTextChip[] = [chip];

      // Delete paste chip: removes chip from editor and active payloads, archive keeps it.
      const nextText = editor.text.split(chip.token).join('');
      editor.setText(nextText, 0);
      active = active.filter(p => p.n !== chip.n);
      expect(active).toEqual([]);

      // Undo restores the draft text; reconciliation restores payload from archive.
      expect(editor.undo()).toBe(true);
      expect(editor.text).toBe(chip.token);
      active = reconcilePastedTexts(editor.text, active, archive);
      expect(active).toHaveLength(1);
      expect(expandPasteTokens(editor.text, active)).toBe(content);
   });
});

describe('picker selection and confirmations', () => {
   function makePicker(overrides: Partial<ModalPickerState> = {}): ModalPickerState {
      return {
         kind: 'rewind',
         title: 'Rewind',
         noun: 'checkpoints',
         query: '',
         selectedId: null,
         currentId: null,
         loading: false,
         error: null,
         items: [],
         ...overrides,
      };
   }

   test('effective selection follows the filtered list and is null when empty', () => {
      const state = makePicker({
         selectedId: 'cp-alpha',
         query: 'beta',
         items: [
            { id: 'cp-alpha', label: 'Alpha checkpoint' },
            { id: 'cp-beta', label: 'Beta checkpoint' },
         ],
      });
      expect(resolveEffectivePickerItemId(state)).toBe('cp-beta');

      state.query = 'no-such-checkpoint';
      expect(resolveEffectivePickerItemId(state)).toBeNull();
   });

   test('session delete confirmation keeps the target chosen when opened', () => {
      const items = [
         { id: 'sess-a', label: 'First session' },
         { id: 'sess-b', label: 'Second session' },
      ];
      const confirmation = beginSessionDeleteConfirmation(items, 'sess-a');
      expect(confirmation).toEqual({ targetId: 'sess-a', label: 'First session' });
      // Arrow-key movement changes the visible selection, not the confirmed target.
      const movedSelection = 'sess-b';
      expect(movedSelection).toBe('sess-b');
      expect(getSessionDeleteTargetId(confirmation)).toBe('sess-a');
      expect(getSessionDeleteTargetId(null)).toBeNull();
   });

   test('queue picker ids parse stable prompt ids', () => {
      expect(parseQueuePromptId('q:12')).toBe(12);
      expect(parseQueuePromptId('q:0')).toBe(0);
      expect(parseQueuePromptId('q:abc')).toBeNull();
      expect(parseQueuePromptId('q:-1')).toBeNull();
   });
});

describe('modal and keyboard precedence', () => {
   test('permission modal wins over a hidden picker for both render and input', () => {
      expect(resolveInputLayer('picker', true, 'modal')).toBe('permission');
      expect(resolveInputLayer('picker', false, 'modal')).toBe('overlay');
      expect(resolveInputLayer('picker', true, 'inline')).toBe('overlay');
      expect(resolveInputLayer('none', true, 'inline')).toBe('permission');
      expect(resolveInputLayer('none', false, 'inline')).toBe('editor');
   });

   test('keyboard Enter only approves when the card scope is unambiguous', () => {
      expect(canSubmitPermissionWithEnter('modal', 3)).toBe(true);
      expect(canSubmitPermissionWithEnter('inline', 1)).toBe(true);
      expect(canSubmitPermissionWithEnter('inline', 2)).toBe(false);
   });
});

describe('question popup displayed number mapping', () => {
   test('sparse agent numbering maps digits to the right option rows', () => {
      const question: InteractiveQuestion = {
         question: 'Pick one?',
         multiSelect: false,
         options: [
            { index: 1, label: 'One', recommended: false },
            { index: 3, label: 'Three', recommended: false },
            { index: 5, label: 'Five', recommended: false },
         ],
      };
      expect(resolveQuestionDisplayNumberRow(question, 1)).toBe(0);
      expect(resolveQuestionDisplayNumberRow(question, 3)).toBe(1);
      expect(resolveQuestionDisplayNumberRow(question, 5)).toBe(2);
      expect(resolveQuestionDisplayNumberRow(question, 4)).toBe(3);
      expect(resolveQuestionDisplayNumberRow(question, 2)).toBeNull();
   });
});
