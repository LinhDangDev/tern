import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAcpProxy, type ActiveTurnStream, type SessionTrack } from '../src/acp-proxy.ts';
import { DEFAULT_AGY_SETTINGS_PATH } from '../src/acp/agy-settings.ts';
import type { AcpConfigOption } from '../src/acp/types.ts';

interface Deferred<T> {
   promise: Promise<T>;
   resolve: (value: T | PromiseLike<T>) => void;
   reject: (reason?: unknown) => void;
}

interface UpstreamCall {
   method: string;
   params?: unknown;
   clientRequestId?: unknown;
}

interface ProxyInternals {
   sendToClient: (msg: unknown) => void;
   sendToUpstream: (msg: unknown) => void;
   requestUpstream: (
      method: string,
      params?: unknown,
      clientRequestId?: unknown
   ) => Promise<unknown>;
   handleClientLine: (line: string) => Promise<void>;
   handleUpstreamLine: (line: string) => Promise<void>;
   reloadWorkerTransparently: (track: SessionTrack) => Promise<{ ok: boolean; error?: string }>;
   readSavedModel: () => string | undefined;
   createActiveTurn: (track: SessionTrack) => ActiveTurnStream;
   flushVisualStream: (track: SessionTrack) => void;
   runLocalProxyCommand: (track: SessionTrack, cmd: string, arg: string) => Promise<string>;
   sessionsByClient: Map<string, SessionTrack>;
}

const CWD_A = mkdtempSync(join(tmpdir(), 'agy-omp-review-a-'));
const CWD_B = mkdtempSync(join(tmpdir(), 'agy-omp-review-b-'));

function configOptions(modelValue = 'gemini-4-neon', thoughtValue = 'low'): AcpConfigOption[] {
   return [
      {
         id: 'model',
         name: 'Model',
         category: 'model',
         type: 'select',
         currentValue: modelValue,
         options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
         ],
      },
      {
         id: 'thought_level',
         name: 'Thinking Level',
         category: 'thought_level',
         type: 'select',
         currentValue: thoughtValue,
         options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
         ],
      },
      {
         id: 'mode',
         name: 'Mode',
         category: 'mode',
         type: 'select',
         currentValue: 'default',
         options: [],
      },
   ];
}

function createProxy() {
   const proxy = new AgyAcpProxy();
   const toClient: Record<string, unknown>[] = [];
   const toUpstream: Record<string, unknown>[] = [];
   const internals = proxy as unknown as ProxyInternals;
   internals.sendToClient = msg => {
      toClient.push(msg as Record<string, unknown>);
   };
   internals.sendToUpstream = msg => {
      toUpstream.push(msg as Record<string, unknown>);
   };
   internals.readSavedModel = () => undefined;
   return { proxy, internals, toClient, toUpstream };
}

function sessionUpdate(sessionId: string, update: Record<string, unknown>): string {
   return JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
   });
}

async function openSession(
   internals: ProxyInternals,
   opts: { sid?: string; cwd?: string; params?: Record<string, unknown> } = {}
): Promise<SessionTrack> {
   const sid = opts.sid ?? 'sess-1';
   const cwd = opts.cwd ?? CWD_A;
   const calls: UpstreamCall[] = [];
   internals.requestUpstream = async (method, params) => {
      calls.push({ method, params });
      if (method === 'session/new') {
         return { sessionId: sid, configOptions: configOptions() };
      }
      return {};
   };
   await internals.handleClientLine(
      JSON.stringify({
         jsonrpc: '2.0',
         id: 1,
         method: 'session/new',
         params: { cwd, mcpServers: [], ...opts.params },
      })
   );
   const track = internals.sessionsByClient.get(sid);
   if (!track) throw new Error('session was not registered');
   return track;
}

function stubSnapshot(track: SessionTrack): void {
   track.checkpoints.createSnapshot = async () => null;
}

describe('AgyAcpProxy review regressions', () => {
   test('failed worker reload surfaces an error instead of opening a blank session', async () => {
      const { internals } = createProxy();
      const track = await openSession(internals);
      track.hasTurns = true;

      const calls: UpstreamCall[] = [];
      internals.requestUpstream = async (method, params) => {
         calls.push({ method, params });
         if (method === 'session/close') return {};
         if (method === 'session/load') throw { code: -32000, message: 'load unavailable' };
         if (method === 'session/resume') throw { code: -32000, message: 'resume unavailable' };
         if (method === 'session/new') return { sessionId: 'blank-session' };
         return {};
      };

      const outcome = await internals.reloadWorkerTransparently(track);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('Failed to reopen');
      expect(outcome.error).toContain('resume unavailable');
      expect(calls.map(c => c.method)).not.toContain('session/new');
      expect(track.upstreamSessionId).toBe('sess-1');
      expect(internals.sessionsByClient.get('sess-1')).toBe(track);

      internals.requestUpstream = async (method, params) => {
         calls.push({ method, params });
         if (method === 'session/close') return {};
         if (method === 'session/load') throw { code: -32000, message: 'still broken' };
         if (method === 'session/resume') throw { code: -32000, message: 'still broken' };
         return {};
      };
      const message = await internals.runLocalProxyCommand(track, 'orch', 'reload');
      expect(message).toContain('Could not reload worker');
      expect(message).toContain('still broken');
   });

   test('worker reload preserves last open params (mcpServers, additionalDirectories, metadata)', async () => {
      const { internals } = createProxy();
      const open = {
         mcpServers: [{ name: 'workspace-tools', command: 'node', args: ['server.js'], env: [] }],
         additionalDirectories: ['/extra/libs'],
         _meta: { 'tern/session': { id: 'abc' } },
      };
      const track = await openSession(internals, { params: open });
      track.hasTurns = true;

      const calls: UpstreamCall[] = [];
      internals.requestUpstream = async (method, params) => {
         calls.push({ method, params });
         if (method === 'session/load') return { configOptions: configOptions() };
         return {};
      };
      const outcome = await internals.reloadWorkerTransparently(track);
      expect(outcome.ok).toBe(true);
      const load = calls.find(c => c.method === 'session/load');
      expect(load?.params).toMatchObject({
         sessionId: 'sess-1',
         cwd: CWD_A,
         mcpServers: open.mcpServers,
         additionalDirectories: open.additionalDirectories,
         _meta: open._meta,
      });

      // A session without transcript history still carries the open params into session/new.
      track.hasTurns = false;
      calls.length = 0;
      internals.requestUpstream = async (method, params) => {
         calls.push({ method, params });
         if (method === 'session/new') {
            return { sessionId: 'sess-1b', configOptions: configOptions() };
         }
         return {};
      };
      const newOutcome = await internals.reloadWorkerTransparently(track);
      expect(newOutcome.ok).toBe(true);
      const created = calls.find(c => c.method === 'session/new');
      expect(created?.params).toMatchObject({
         cwd: CWD_A,
         mcpServers: open.mcpServers,
         additionalDirectories: open.additionalDirectories,
         _meta: open._meta,
      });
      expect(track.upstreamSessionId).toBe('sess-1b');
   });

   test('internal worker reload does not replay history into the live transcript', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals);
      track.hasTurns = true;

      const loadStarted = Promise.withResolvers<void>();
      const loadGate = Promise.withResolvers<{ configOptions: AcpConfigOption[] }>();
      internals.requestUpstream = async method => {
         if (method === 'session/close') return {};
         if (method === 'session/load') {
            loadStarted.resolve();
            return loadGate.promise;
         }
         return {};
      };

      const reloading = internals.reloadWorkerTransparently(track);
      await loadStarted.promise;
      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'OLD REPLAYED HISTORY' },
         })
      );
      loadGate.resolve({ configOptions: configOptions() });
      const outcome = await reloading;
      expect(outcome.ok).toBe(true);
      expect(JSON.stringify(toClient)).not.toContain('OLD REPLAYED HISTORY');

      // Live updates after the reload still reach Tern.
      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'LIVE AFTER RELOAD' },
         })
      );
      expect(JSON.stringify(toClient)).toContain('LIVE AFTER RELOAD');
   });

   test('cancel before prompt dispatch prevents upstream prompt work', async () => {
      const { internals, toClient, toUpstream } = createProxy();
      const track = await openSession(internals);
      const snapshotStarted = Promise.withResolvers<void>();
      const snapshotGate = Promise.withResolvers<null>();
      track.checkpoints.createSnapshot = async () => {
         snapshotStarted.resolve();
         return snapshotGate.promise;
      };

      const promptCalls: UpstreamCall[] = [];
      internals.requestUpstream = async (method, params) => {
         promptCalls.push({ method, params });
         return {};
      };

      const prompting = internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 77,
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'do work' }] },
         })
      );
      await snapshotStarted.promise;
      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: 'sess-1' },
         })
      );
      snapshotGate.resolve(null);
      await prompting;

      expect(promptCalls.filter(c => c.method === 'session/prompt')).toHaveLength(0);
      expect(
         toClient.some(
            m =>
               m.id === 77 &&
               typeof m.result === 'object' &&
               m.result !== null &&
               'stopReason' in m.result &&
               m.result.stopReason === 'cancelled'
         )
      ).toBe(true);
      expect(toUpstream.some(m => m.method === 'session/cancel')).toBe(true);
   });

   test('cancel before dispatch via $/cancel_request also prevents upstream prompt', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals);
      const snapshotStarted = Promise.withResolvers<void>();
      const snapshotGate = Promise.withResolvers<null>();
      track.checkpoints.createSnapshot = async () => {
         snapshotStarted.resolve();
         return snapshotGate.promise;
      };
      const promptCalls: UpstreamCall[] = [];
      internals.requestUpstream = async (method, params) => {
         promptCalls.push({ method, params });
         return {};
      };

      const prompting = internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 'client-prompt-1',
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'do work' }] },
         })
      );
      await snapshotStarted.promise;
      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            method: '$/cancel_request',
            params: { requestId: 'client-prompt-1' },
         })
      );
      snapshotGate.resolve(null);
      await prompting;

      expect(promptCalls).toHaveLength(0);
      expect(
         toClient.some(
            m =>
               m.id === 'client-prompt-1' &&
               typeof m.result === 'object' &&
               m.result !== null &&
               'stopReason' in m.result &&
               m.result.stopReason === 'cancelled'
         )
      ).toBe(true);
   });

   test('cancelled prompt response does not open a question popup', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals);
      stubSnapshot(track);
      const questionText = [
         'Bạn muốn mỗi Org hỗ trợ các kiểu tính tiền điện Việt Nam nào?',
         '• [1] (Recommended) Đầy đủ 3 biểu giá EVN',
         '• [2] Gọn: Chỉ 1 giá cố định',
      ].join('\n');

      internals.requestUpstream = async (method, _params) => {
         if (method === 'session/prompt') {
            await internals.handleUpstreamLine(
               sessionUpdate('sess-1', {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: questionText },
               })
            );
            return { stopReason: 'cancelled' };
         }
         return {};
      };

      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 90,
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'go' }] },
         })
      );

      expect(toClient.some(m => m.method === 'session/request_permission')).toBe(false);
      expect(track.lastQuestions).toEqual([]);
      expect(
         toClient.some(
            m =>
               m.id === 90 &&
               typeof m.result === 'object' &&
               m.result !== null &&
               'stopReason' in m.result &&
               m.result.stopReason === 'cancelled'
         )
      ).toBe(true);
   });

   test('cancel translates client JSON-RPC request IDs to the upstream IDs', async () => {
      const { internals, toClient, toUpstream } = createProxy();
      const request = internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 'tern-req-9',
            method: 'session/load',
            params: { sessionId: 'up-1', cwd: CWD_A, mcpServers: [] },
         })
      );
      // The primary upstream request is sent synchronously.
      const upstreamLoad = toUpstream.find(m => m.method === 'session/load');
      expect(upstreamLoad).toBeDefined();
      expect(upstreamLoad?.id).not.toBe('tern-req-9');

      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            method: '$/cancel_request',
            params: { requestId: 'tern-req-9' },
         })
      );
      const cancel = toUpstream.find(m => m.method === '$/cancel_request');
      expect(cancel?.params).toEqual({ requestId: upstreamLoad?.id });

      // Settle the upstream request and answer Tern under its own ID.
      await internals.handleUpstreamLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: upstreamLoad?.id,
            result: { configOptions: configOptions() },
         })
      );
      await request;
      expect(toClient.some(m => m.id === 'tern-req-9')).toBe(true);
   });

   test('moved session rebinds CheckpointManager cwd and discards old workspace checkpoints', async () => {
      const { internals } = createProxy();
      const track = await openSession(internals, { sid: 'sess-move', cwd: CWD_A });
      const oldCheckpoints = track.checkpoints;
      const oldInternals = oldCheckpoints as unknown as { entries: unknown[] };
      oldInternals.entries.push({
         id: 'cp-1',
         seq: 1,
         treeHash: 'abc',
         label: 'old repo',
         at: 1,
         dirtyFiles: 0,
      });
      expect(oldCheckpoints.list()).toHaveLength(1);

      internals.requestUpstream = async (method, params) => {
         if (method === 'session/load') {
            return { configOptions: configOptions() };
         }
         return { method, params };
      };
      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 12,
            method: 'session/load',
            params: { sessionId: 'sess-move', cwd: CWD_B, mcpServers: [] },
         })
      );

      expect(track.cwd).toBe(CWD_B);
      expect(track.checkpoints).not.toBe(oldCheckpoints);
      expect(track.checkpoints.list()).toHaveLength(0);
      const rebind = track.checkpoints as unknown as { cwd: string };
      expect(rebind.cwd).toBe(CWD_B);
   });

   test('applies saved effort even when the model already matches', async () => {
      const { internals } = createProxy();
      internals.readSavedModel = () => 'Gemini 4 Neon (High)';
      const calls: UpstreamCall[] = [];
      internals.requestUpstream = async (method, params) => {
         calls.push({ method, params });
         if (method === 'session/new') {
            return { sessionId: 'sess-eff', configOptions: configOptions('gemini-4-neon', 'low') };
         }
         if (method === 'session/set_config_option') {
            const p = params as { configId?: string; value?: unknown };
            const nextThought = p.configId === 'thought_level' ? String(p.value) : 'low';
            return { configOptions: configOptions('gemini-4-neon', nextThought) };
         }
         return {};
      };
      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'session/new',
            params: { cwd: CWD_A, mcpServers: [] },
         })
      );

      const setCalls = calls
         .filter(c => c.method === 'session/set_config_option')
         .map(c => c.params as { configId?: string; value?: unknown });
      expect(setCalls.some(c => c.configId === 'model')).toBe(false);
      expect(setCalls.some(c => c.configId === 'thought_level' && c.value === 'high')).toBe(true);
      const track = internals.sessionsByClient.get('sess-eff');
      expect(track?.currentModelValue).toBe('gemini-4-neon');
   });

   test('preserves audience annotations and excludes assistant-only chunks from question detection', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals);
      track.activeTurn = internals.createActiveTurn(track);

      const assistantOnly = {
         type: 'text',
         text: 'secret',
         annotations: { audience: ['assistant'] },
      };
      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: assistantOnly,
            messageId: 'm-1',
         })
      );
      expect(track.activeTurn.currentReplyBuf).toBe('');
      const forwarded = toClient.filter(
         m =>
            m.method === 'session/update' &&
            (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
               'agent_message_chunk'
      );
      expect(forwarded).toHaveLength(1);
      const forwardedUpdate = forwarded[0]?.params as {
         update?: { content?: { annotations?: unknown } };
      };
      expect(forwardedUpdate.update?.content?.annotations).toEqual({ audience: ['assistant'] });

      const visibleAnnotations = { audience: ['user', 'assistant'] };
      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'visible answer\n', annotations: visibleAnnotations },
            messageId: 'm-2',
         })
      );
      internals.flushVisualStream(track);
      expect(track.activeTurn.currentReplyBuf).toBe('visible answer\n');
      const chunks = toClient.filter(
         m =>
            m.method === 'session/update' &&
            (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
               'agent_message_chunk'
      );
      expect(chunks.length).toBeGreaterThan(1);
      const emitted = chunks.slice(1);
      for (const msg of emitted) {
         const update = (msg.params as { update?: { content?: { annotations?: unknown } } }).update;
         expect(update?.content?.annotations).toEqual(visibleAnnotations);
      }

      // An assistant-only question chunk never becomes a popup or pending question.
      stubSnapshot(track);
      const questionText = [
         'Bạn muốn mỗi Org hỗ trợ các kiểu tính tiền điện Việt Nam nào?',
         '• [1] (Recommended) Đầy đủ 3 biểu giá EVN',
         '• [2] Gọn: Chỉ 1 giá cố định',
      ].join('\n');
      track.activeTurn = null;
      internals.requestUpstream = async method => {
         if (method === 'session/prompt') {
            await internals.handleUpstreamLine(
               sessionUpdate('sess-1', {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                     type: 'text',
                     text: questionText,
                     annotations: { audience: ['assistant'] },
                  },
               })
            );
            return { stopReason: 'end_turn' };
         }
         return {};
      };
      await internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 33,
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'go' }] },
         })
      );
      expect(
         toClient.some(
            m => m.method === 'session/request_permission' && (m as { id?: unknown }).id !== 33
         )
      ).toBe(false);
      expect(track.lastQuestions).toEqual([]);
   });

   test('publishes local commands when upstream advertises none, then merges upstream commands', async () => {
      const { internals, toClient } = createProxy();
      await openSession(internals);

      const commandUpdates = () =>
         toClient
            .filter(
               m =>
                  m.method === 'session/update' &&
                  (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
                     'available_commands_update'
            )
            .map(
               m =>
                  (m.params as { update?: { availableCommands?: Array<{ name: string }> } }).update
                     ?.availableCommands ?? []
            );
      const initial = commandUpdates();
      expect(initial.length).toBeGreaterThan(0);
      const names = initial[initial.length - 1]!.map(c => c.name);
      expect(names).toContain('orch');
      expect(names).toContain('skills');
      expect(names).toContain('signout');
      expect(names).toContain('restore');
      expect(names).not.toContain('logout');
      expect(names).not.toContain('rewind');

      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'upstream-only', description: 'From agy' }],
         })
      );
      const merged = commandUpdates();
      const mergedNames = merged[merged.length - 1]!.map(c => c.name);
      expect(mergedNames).toContain('upstream-only');
      expect(mergedNames).toContain('signout');
      expect(mergedNames).toContain('restore');
   });

   test('overlapping steer prompt keeps the active turn stream and busy state until the last prompt settles', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals);
      stubSnapshot(track);

      const pendingPrompts: Array<{ params: Record<string, unknown>; d: Deferred<unknown> }> = [];
      let promptArrived: (() => void) | null = null;
      internals.requestUpstream = (method, params) => {
         if (method === 'session/prompt') {
            const d = Promise.withResolvers<unknown>();
            pendingPrompts.push({ params: params as Record<string, unknown>, d });
            promptArrived?.();
            promptArrived = null;
            return d.promise;
         }
         return Promise.resolve({});
      };

      const firstArrived = Promise.withResolvers<void>();
      promptArrived = firstArrived.resolve;
      const promptA = internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 'pa',
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'first prompt' }] },
         })
      );
      await firstArrived.promise;
      const ownedTurn = track.activeTurn;
      expect(ownedTurn).not.toBeNull();

      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'A1 ' },
         })
      );
      expect(ownedTurn?.currentReplyBuf).toBe('A1 ');
      expect(track.busy).toBe(true);

      const secondArrived = Promise.withResolvers<void>();
      promptArrived = secondArrived.resolve;
      const promptB = internals.handleClientLine(
         JSON.stringify({
            jsonrpc: '2.0',
            id: 'pb',
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'steer prompt' }] },
         })
      );
      await secondArrived.promise;
      expect(track.activeTurn).toBe(ownedTurn);
      expect(ownedTurn?.currentReplyBuf).toBe('A1 ');

      await internals.handleUpstreamLine(
         sessionUpdate('sess-1', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'B1' },
         })
      );
      expect(ownedTurn?.currentReplyBuf).toBe('A1 B1');

      pendingPrompts[0]!.d.resolve({ stopReason: 'end_turn' });
      await promptA;
      expect(track.busy).toBe(true);
      expect(track.activeTurn).toBe(ownedTurn);
      expect(track.turns).toHaveLength(0);

      pendingPrompts[1]!.d.resolve({ stopReason: 'end_turn' });
      await promptB;
      expect(track.busy).toBe(false);
      expect(track.activeTurn).toBeNull();
      expect(track.turns).toHaveLength(1);
      expect(track.turns[0]?.reply).toBe('A1 B1');

      const results = toClient.filter(m => m.id === 'pa' || m.id === 'pb');
      expect(results).toHaveLength(2);
   });

   test('changing an orchestrator option while YOLO is on keeps YOLO as the visible mode', async () => {
      const { internals, toClient } = createProxy();
      const track = await openSession(internals, { sid: 'sess-yolo-orch' });
      track.yoloMode = true;
      internals.reloadWorkerTransparently = async () => ({ ok: true });

      const originalSettings = existsSync(DEFAULT_AGY_SETTINGS_PATH)
         ? readFileSync(DEFAULT_AGY_SETTINGS_PATH)
         : null;
      try {
         await internals.handleClientLine(
            JSON.stringify({
               jsonrpc: '2.0',
               id: 77,
               method: 'session/set_config_option',
               params: {
                  sessionId: 'sess-yolo-orch',
                  configId: 'orchestrator_planner',
                  value: 'Gemini 4 Hydrogen (High)',
               },
            })
         );
      } finally {
         if (originalSettings) writeFileSync(DEFAULT_AGY_SETTINGS_PATH, originalSettings);
         else rmSync(DEFAULT_AGY_SETTINGS_PATH, { force: true });
      }

      const modeFrom = (options: AcpConfigOption[] | undefined) =>
         options?.find(option => option.id === 'mode' || option.category === 'mode')?.currentValue;

      const response = toClient.find(m => m.id === 77) as
         | { result?: { configOptions?: AcpConfigOption[] } }
         | undefined;
      expect(modeFrom(response?.result?.configOptions)).toBe('yolo');

      const configUpdate = toClient.find(
         m =>
            m.method === 'session/update' &&
            (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
               'config_option_update'
      ) as { params?: { update?: { configOptions?: AcpConfigOption[] } } } | undefined;
      expect(modeFrom(configUpdate?.params?.update?.configOptions)).toBe('yolo');
      expect(track.yoloMode).toBe(true);
   });

   test('/restore refuses to rewind while a turn is running', async () => {
      const { internals } = createProxy();
      const track = await openSession(internals, { sid: 'sess-busy-restore' });
      track.busy = true;
      let rewindCalls = 0;
      track.checkpoints.rewindTo = async () => {
         rewindCalls += 1;
         return { ok: true, message: 'rewound' };
      };

      const refused = await internals.runLocalProxyCommand(track, 'restore', 'cp-1');
      expect(refused).toContain('Restore refused');
      expect(rewindCalls).toBe(0);

      track.busy = false;
      const accepted = await internals.runLocalProxyCommand(track, 'restore', 'cp-1');
      expect(accepted).toContain('Checkpoint restored');
      expect(rewindCalls).toBe(1);
   });
});
