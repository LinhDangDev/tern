import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAgyPrintResponse, runBtwQuestion } from '../src/features/btw.ts';
import { CheckpointManager } from '../src/features/checkpoints.ts';
import {
   buildExportItemsFromTurns,
   buildHandoffMarkdown,
   exportTranscript,
} from '../src/features/export-handoff.ts';
import {
   expandSmartMentions,
   getGitWorkspaceStatus,
   parseShellEscape,
   runLocalShell,
} from '../src/features/shell-mentions.ts';
import { StatsStore } from '../src/features/stats.ts';
import { predictFollowUp } from '../src/features/text-predict.ts';

function safeCleanup(target: string): void {
   try {
      rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
   } catch {
      // Windows may hold transient locks on freshly closed SQLite / git handles
   }
}

describe('OMP Parity Features (Checkpoints, /btw, /export, /handoff, !cmd, @diff, /stats, text-predict)', () => {
   test('CheckpointManager creates isolated snapshots and rewinds modified files safely', async () => {
      const dir = join(tmpdir(), `agy-omp-cp-test-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
         Bun.spawnSync(['git', 'init'], { cwd: dir, stdout: 'ignore', stderr: 'ignore' });
         Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], { cwd: dir });
         Bun.spawnSync(['git', 'config', 'user.name', 'Test'], { cwd: dir });
         Bun.spawnSync(['git', 'config', 'core.autocrlf', 'false'], { cwd: dir });

         const file = join(dir, 'app.ts');
         writeFileSync(file, 'export const v = 1;\n', 'utf8');
         Bun.spawnSync(['git', 'add', '.'], { cwd: dir });
         Bun.spawnSync(['git', 'commit', '-m', 'init'], {
            cwd: dir,
            stdout: 'ignore',
            stderr: 'ignore',
         });

         // Modify file before turn 1
         writeFileSync(file, 'export const v = 2;\n', 'utf8');
         const cp = new CheckpointManager(dir);
         const snap1 = await cp.createSnapshot('Before refactor');
         expect(snap1).not.toBeNull();
         expect(snap1!.dirtyFiles).toBe(1);

         // Simulate agent breaking the file and creating a new untracked file
         writeFileSync(file, 'export const v = 999;\n', 'utf8');
         writeFileSync(join(dir, 'agent-created.txt'), 'new after snapshot\n', 'utf8');
         const snapshot = cp.createSnapshot.bind(cp);
         cp.createSnapshot = async () => null;
         expect((await cp.rewindTo(snap1!.id)).ok).toBe(false);
         expect(readFileSync(file, 'utf8')).toBe('export const v = 999;\n');
         cp.createSnapshot = snapshot;
         const res = await cp.rewindTo(snap1!.id);
         expect(res.ok).toBe(true);
         expect(readFileSync(file, 'utf8')).toBe('export const v = 2;\n');
         expect(existsSync(join(dir, 'agent-created.txt'))).toBe(false);

         // Pre-rewind backup allows restoring back to v=999
         expect(res.backupId).toBeDefined();
         expect(cp.count()).toBe(2);
         const st = getGitWorkspaceStatus(dir);
         expect(st?.branch).toBeTruthy();
         expect(st!.dirty).toBe(1);

         // Identifier validation, exact-match priority, and ambiguous hash rejection
         expect((await cp.rewindTo('')).ok).toBe(false);
         expect((await cp.rewindTo(' # ')).ok).toBe(false);
         const dup = await cp.createSnapshot('Duplicate tree');
         expect(dup?.treeHash).toBe(snap1!.treeHash);
         const ambiguous = await cp.rewindTo(snap1!.treeHash);
         expect(ambiguous.ok).toBe(false);
         expect(ambiguous.message).toContain('ambiguous');
         const byId = await cp.rewindTo(snap1!.id);
         expect(byId.ok).toBe(true);
         expect(byId.target?.id).toBe(snap1!.id);
         expect((await cp.rewindTo('#1')).ok).toBe(true);
      } finally {
         safeCleanup(dir);
      }
   });

   test('parseShellEscape, runLocalShell, and expandSmartMentions handle !cmd, !!cmd, @diff, @log, and @clipboard', async () => {
      expect(parseShellEscape('!git status')).toEqual({ mode: 'local', command: 'git status' });
      expect(parseShellEscape('!!bun test')).toEqual({ mode: 'inject', command: 'bun test' });
      expect(parseShellEscape('hello !world')).toBeNull();

      const dir = join(tmpdir(), `agy-omp-mention-test-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
         Bun.spawnSync(['git', 'init'], { cwd: dir, stdout: 'ignore', stderr: 'ignore' });
         Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], { cwd: dir });
         Bun.spawnSync(['git', 'config', 'user.name', 'Test'], { cwd: dir });
         Bun.spawnSync(['git', 'config', 'core.autocrlf', 'false'], { cwd: dir });
         writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');
         Bun.spawnSync(['git', 'add', '.'], { cwd: dir });
         Bun.spawnSync(['git', 'commit', '-m', 'init commit'], {
            cwd: dir,
            stdout: 'ignore',
            stderr: 'ignore',
         });
         writeFileSync(join(dir, 'a.txt'), 'hello world\n', 'utf8');

         const sh = await runLocalShell('echo shell-ok', dir);
         expect(sh.exitCode).toBe(0);
         expect(sh.output).toContain('shell-ok');

         const startedAt = Date.now();
         const timed = await runLocalShell('sleep 5; echo hi', dir, 300);
         expect(timed.exitCode).toBe(124);
         expect(timed.output).toContain('timed out');
         expect(Date.now() - startedAt).toBeLessThan(3000);

         const controller = new AbortController();
         const cancelledPromise = runLocalShell('sleep 5', dir, 10_000, controller.signal);
         setTimeout(() => controller.abort(), 150);
         const cancelled = await cancelledPromise;
         expect(cancelled.exitCode).toBe(130);
         expect(cancelled.output).toContain('cancelled');

         const exp = await expandSmartMentions(
            'Review @diff and @log and @clipboard (ignore user@diff.com)',
            dir,
            async () => 'CLIPBOARD_SAMPLE'
         );
         expect(exp.expanded).toEqual(['@diff', '@log', '@clipboard']);
         expect(exp.text).toContain('hello world');
         expect(exp.text).toContain('init commit');
         expect(exp.text).toContain('CLIPBOARD_SAMPLE');
      } finally {
         safeCleanup(dir);
      }
   });

   test('exportTranscript writes self-contained HTML with SVG charts and buildHandoffMarkdown summarizes turns', async () => {
      const dir = join(tmpdir(), `agy-omp-export-test-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
         const items = buildExportItemsFromTurns([
            {
               prompt: 'Compare Helium and Neon',
               reply: '| Model | AA |\n| --- | --- |\n| Helium | 55 |\n| Neon | 59 |\n',
               at: Date.now() - 5000,
               durationMs: 1200,
            },
         ]);

         const htmlRes = await exportTranscript(
            items,
            { sessionId: 'sess-12345678', cwd: dir, modelLabel: 'Gemini 4 Neon', dark: true },
            'html'
         );
         expect(existsSync(htmlRes.path)).toBe(true);
         const html = readFileSync(htmlRes.path, 'utf8');
         expect(html).toContain('<img src="data:image/svg+xml;base64,');
         expect(html).not.toContain('<svg xmlns=');
         expect(html).toContain('Toggle Theme');

         const mdRes = await exportTranscript(
            items,
            { sessionId: 'sess-12345678', cwd: dir, modelLabel: 'Gemini 4 Neon' },
            'md'
         );
         expect(existsSync(mdRes.path)).toBe(true);

         const handoff = buildHandoffMarkdown(items, {
            sessionId: 'sess-12345678',
            cwd: dir,
            modelLabel: 'Gemini 4 Neon',
         });
         expect(handoff).toContain('Compare Helium and Neon');
         expect(handoff).toContain('Gemini 4 Neon');
      } finally {
         safeCleanup(dir);
      }
   });

   test('StatsStore persists turn telemetry and formats AutoGraph-ready markdown table', () => {
      const dbPath = join(tmpdir(), `agy-omp-stats-${Date.now()}.db`);
      const store = new StatsStore(dbPath);
      try {
         store.recordTurn({
            sessionId: 's1',
            model: 'Gemini Helium',
            cwd: '/repo',
            durationMs: 2400,
            charsOut: 800,
            tokPerSec: 83.3,
            toolCalls: 2,
            source: 'tsp',
         });
         store.recordTurn({
            sessionId: 's1',
            model: 'Gemini 4 Neon',
            cwd: '/repo',
            durationMs: 6000,
            charsOut: 1200,
            tokPerSec: 50.0,
            toolCalls: 5,
            source: 'acp-proxy',
         });

         const md = store.formatStatsMarkdown('30d');
         expect(md).toContain('| Gemini Helium | 1 | 83.3 | 2.4s | 2 |');
         expect(md).toContain('| Gemini 4 Neon | 1 | 50 | 6s | 5 |');
      } finally {
         store.close();
         safeCleanup(dbPath);
      }
   });

   test('runBtwQuestion parses mock agy --print JSON and predictFollowUp recommends next prompt', async () => {
      expect(parseAgyPrintResponse('{"response":"Quick answer"}')).toBe('Quick answer');

      const dir = join(tmpdir(), `agy-omp-btw-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
         const mockScript = join(dir, 'mock-agy.js');
         writeFileSync(
            mockScript,
            `if (process.argv[2] !== "--print" || !process.argv[3]?.includes("What is 2+2?")) process.exit(1);
console.log(JSON.stringify({ response: "BTW_OK" }));\n`,
            'utf8'
         );
         const res = await runBtwQuestion({
            question: 'What is 2+2?',
            cwd: dir,
            agyBinary: mockScript,
         });
         expect(res.ok).toBe(true);
         expect(res.answer).toBe('BTW_OK');
      } finally {
         safeCleanup(dir);
      }

      expect(
         predictFollowUp({
            lastReply: 'Choose 1 or 2',
            lastToolNames: [],
            lastToolHadError: false,
            hasPendingQuestions: true,
            hasEditsSinceTest: false,
            hasTables: false,
         })
      ).toBe('/answer');

      expect(
         predictFollowUp({
            lastReply: 'Edited file.',
            lastToolNames: ['edit'],
            lastToolHadError: false,
            hasPendingQuestions: false,
            hasEditsSinceTest: true,
            hasTables: false,
         })
      ).toBe('Run tests and verify the changes');
   });
});
