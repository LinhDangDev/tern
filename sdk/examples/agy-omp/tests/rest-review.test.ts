import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
   readAgyCliSettings,
   readOrchestratorConfig,
   updateAgyCliSettings,
} from '../src/acp/agy-settings.ts';
import {
   formatQuotaResetLabel,
   formatUsageMarkdown,
   type AgyQuotaSnapshot,
} from '../src/acp/agy-usage.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import { decodeMacClipboardPngHex, pickLinuxClipboardImageMime } from '../src/editor/clipboard.ts';
import { CheckpointManager } from '../src/features/checkpoints.ts';
import { renderTranscriptHtml } from '../src/features/export-handoff.ts';
import { expandSmartMentions } from '../src/features/shell-mentions.ts';
import type { TspNode } from '../src/tsp/types.ts';
import { buildLayerRegion } from '../src/ui/overlays.ts';
import {
   buildAutoGraphSvg,
   parseMarkdownTable,
   parseNumericCell,
   splitReplyVisualSegments,
} from '../src/ui/svg-charts.ts';
import { buildMainRegion, type TranscriptItem, type UiSettings } from '../src/ui/transcript.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
   const dir = mkdtempSync(join(tmpdir(), prefix));
   tempDirs.push(dir);
   return dir;
}

const TINY_PNG = Buffer.from(
   'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z2lQAAAAASUVORK5CYII=',
   'base64'
);

const BASE_SETTINGS: UiSettings = {
   diffMode: 'auto',
   foldThinking: false,
   toolPreviewLines: 6,
   showRate: true,
   showUsage: true,
};

afterEach(() => {
   while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
         rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
         // Windows may briefly lock freshly created git files
      }
   }
});

function walkNodes(node: TspNode | undefined, out: TspNode[] = []): TspNode[] {
   if (!node) return out;
   out.push(node);
   for (const child of node.c ?? []) walkNodes(child, out);
   return out;
}

describe('PR #385 review fixes (rest files)', () => {
   test('export HTML embeds SVG segments as data-URI images and drops the user card stripe', () => {
      const dir = makeTempDir('agy-omp-export-review-');
      writeFileSync(
         join(dir, 'pic.svg'),
         '<svg viewBox="0 0 10 10"><text x="1" y="5">Hi</text></svg>',
         'utf8'
      );
      const items: TranscriptItem[] = [
         { id: 'p1', kind: 'prompt', at: 1000, text: 'Show chart' },
         {
            id: 'r1',
            kind: 'reply',
            at: 2000,
            live: false,
            text: [
               'Chart:',
               '```svg',
               '<svg viewBox="0 0 20 20"><script>alert(1)</script><text x="1" y="8">Safe</text></svg>',
               '```',
               '',
               '![External](./pic.svg)',
            ].join('\n'),
         },
      ];
      const html = renderTranscriptHtml(items, {
         cwd: dir,
         modelLabel: 'Gemini 4 Neon',
         dark: true,
      });
      const embeds = html.match(/<img src="data:image\/svg\+xml;base64,/g) ?? [];
      expect(embeds).toHaveLength(2);
      expect(html).not.toContain('<svg');
      expect(html).not.toContain('alert(1)');
      expect(html).not.toContain('.card.user');
      expect(html).not.toContain('border-left:3px solid var(--accent)');
   });

   test('checkpoints restore both staged index contents and unstaged worktree changes', async () => {
      const dir = makeTempDir('agy-omp-cp-staged-');
      const git = (args: string[]) => Bun.spawnSync(['git', ...args], { cwd: dir });
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'core.autocrlf', 'false']);

      const file = join(dir, 'app.ts');
      writeFileSync(file, 'v1\n', 'utf8');
      git(['add', '.']);
      git(['commit', '-m', 'init']);

      // Stage one version, then further modify the worktree without staging.
      writeFileSync(file, 'staged\n', 'utf8');
      git(['add', 'app.ts']);
      writeFileSync(file, 'worktree\n', 'utf8');

      const cp = new CheckpointManager(dir);
      const snap = await cp.createSnapshot('Staged + unstaged');
      expect(snap?.indexTreeHash).toBeTruthy();

      writeFileSync(file, 'broken\n', 'utf8');
      const res = await cp.rewindTo(snap!.id);
      expect(res.ok).toBe(true);

      expect(readFileSync(file, 'utf8')).toBe('worktree\n');
      const scripted = Bun.spawnSync(['git', 'show', ':app.ts'], {
         cwd: dir,
         stdout: 'pipe',
         stderr: 'pipe',
      });
      expect(scripted.exitCode).toBe(0);
      expect(scripted.stdout.toString()).toBe('staged\n');
   });

   test('expandSmartMentions ignores @clipboard inside inline and fenced code', async () => {
      const dir = makeTempDir('agy-omp-mention-code-');
      let clipboardReads = 0;
      const reader = async () => {
         clipboardReads++;
         return 'TOP_SECRET_CLIPBOARD';
      };

      const quoted = [
         'Example with `@clipboard` inline.',
         '```',
         '@clipboard',
         '```',
         '~~~text',
         '@clipboard',
         '~~~',
      ].join('\n');
      const noLive = await expandSmartMentions(quoted, dir, reader);
      expect(clipboardReads).toBe(0);
      expect(noLive.expanded).toEqual([]);
      expect(noLive.text).toBe(quoted);

      const mixed = await expandSmartMentions(
         'Literal `@clipboard` then real @clipboard',
         dir,
         reader
      );
      expect(clipboardReads).toBe(1);
      expect(mixed.expanded).toEqual(['@clipboard']);
      expect(mixed.text).toContain('TOP_SECRET_CLIPBOARD');
   });

   test('local image embeds follow symlinks and reject outside or secret real targets', () => {
      const root = makeTempDir('agy-omp-symlink-');
      const workspace = join(root, 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'inside.png'), TINY_PNG);
      writeFileSync(join(root, 'outside.png'), TINY_PNG);
      writeFileSync(join(workspace, '.env'), 'SECRET=1\n');

      let symlinksOk = true;
      try {
         symlinkSync(join(root, 'outside.png'), join(workspace, 'escape.png'), 'file');
         symlinkSync(join(workspace, '.env'), join(workspace, 'leak.png'), 'file');
      } catch {
         symlinksOk = false;
      }
      if (!symlinksOk) return;

      const segs = splitReplyVisualSegments(
         ['![Inside](./inside.png)', '![Escape](./escape.png)', '![Leak](./leak.png)'].join('\n'),
         {
            renderEmbeds: true,
            renderSvg: false,
            renderMermaid: false,
            autoGraph: 'off',
            cwd: workspace,
         }
      );
      const embeds = segs.filter(s => s.kind === 'image');
      expect(embeds).toHaveLength(1);
      expect(embeds[0]?.kind === 'image' && embeds[0].path).toBe(join(workspace, 'inside.png'));
      const md = segs
         .filter(s => s.kind === 'md')
         .map(s => (s.kind === 'md' ? s.text : ''))
         .join('\n');
      expect(md).toContain('./escape.png');
      expect(md).toContain('./leak.png');
   });

   test('negative numeric cells keep their sign and AutoGraph plots below zero', () => {
      expect(parseNumericCell('-10%')).toMatchObject({ value: -10, suffix: '%' });
      expect(parseNumericCell('~-17%')).toMatchObject({ value: -17, suffix: '%' });

      const table = parseMarkdownTable([
         '| Month | Delta |',
         '| --- | --- |',
         '| Jan | -10% |',
         '| Feb | 5% |',
         '| Mar | 15% |',
      ]);
      expect(table).not.toBeNull();
      const chart = buildAutoGraphSvg(table!, true);
      expect(chart).not.toBeNull();
      expect(chart!.svg).toContain('-10%');
   });

   test('settings read errors propagate and updates never overwrite unreadable files', () => {
      const dir = makeTempDir('agy-omp-settings-err-');
      const file = join(dir, 'settings.json');

      expect(readAgyCliSettings(file)).toEqual({});
      expect(readOrchestratorConfig(file).planner).toBe('Gemini 4 Neon (High)');

      // Missing file can still be created.
      const created = updateAgyCliSettings({ model: 'Gemini 4 Neon' }, file);
      expect(created.ok).toBe(true);

      // Corrupt JSON propagates on read and leaves the file byte-for-byte intact on update.
      const corrupt = '{ "model": "Keep", ';
      writeFileSync(file, corrupt, 'utf8');
      expect(() => readAgyCliSettings(file)).toThrow();
      const failed = updateAgyCliSettings({ model: 'Replacement' }, file);
      expect(failed.ok).toBe(false);
      expect(failed.error).toBeTruthy();
      expect(readFileSync(file, 'utf8')).toBe(corrupt);

      // Non-object JSON is rejected the same way rather than treated as empty.
      writeFileSync(file, '[]', 'utf8');
      expect(() => readAgyCliSettings(file)).toThrow();
      const failedArray = updateAgyCliSettings({ model: 'X' }, file);
      expect(failedArray.ok).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('[]');

      // Unreadable path (directory) also fails without writing.
      const asDir = join(dir, 'settings-dir');
      mkdirSync(asDir);
      const dirFail = updateAgyCliSettings({ model: 'X' }, asDir);
      expect(dirFail.ok).toBe(false);
      expect(() => readAgyCliSettings(asDir)).toThrow();
   });

   test('quota markdown shows Unknown reset for non-full buckets and Full only at 100%', () => {
      const now = Date.parse('2026-12-17T08:05:00Z');
      const snapshot: AgyQuotaSnapshot = {
         fetchedAt: now,
         groups: [
            {
               name: 'Gemini Models',
               buckets: [
                  {
                     id: 'low',
                     name: 'Five Hour Limit Remaining',
                     window: '5h',
                     remainingFraction: 0.08,
                     usedFraction: 0.92,
                     remainingPct: 8,
                     usedPct: 92,
                     resetTime: null,
                  },
                  {
                     id: 'past',
                     name: 'Weekly Limit Remaining',
                     window: 'weekly',
                     remainingFraction: 0.5,
                     usedFraction: 0.5,
                     remainingPct: 50,
                     usedPct: 50,
                     resetTime: '2026-12-17T08:00:00Z',
                  },
                  {
                     id: 'full',
                     name: 'Weekly Bonus',
                     window: 'weekly',
                     remainingFraction: 1,
                     usedFraction: 0,
                     remainingPct: 100,
                     usedPct: 0,
                     resetTime: null,
                  },
               ],
            },
         ],
      };

      const md = formatUsageMarkdown(snapshot, 'Gemini 4 Neon', now);
      expect(md).toContain('**8%** | Unknown |');
      expect(md).toContain('**50%** | Unknown |');
      expect(md).toContain('**100%** | Full |');
      expect(formatQuotaResetLabel({ resetTime: null, remainingPct: 99 }, now)).toBe('Unknown');
      expect(formatQuotaResetLabel({ resetTime: null, remainingPct: 100 }, now)).toBe('Full');
   });

   test('usage overlay renders failed quota fetches with valid TSP text nodes', () => {
      const now = 1000;
      const layer = buildLayerRegion({
         overlay: {
            type: 'usage',
            data: {
               snapshot: { fetchedAt: now, groups: [], error: 'quota fetch failed' },
               loading: false,
               activeModelLabel: 'Gemini 4 Neon',
               sessionUsage: null,
               turnCount: 0,
               now,
            },
         },
         completion: null,
         permission: null,
      });
      const overlay = layer.c?.find(n => n.id === 'layer.usage');
      expect(overlay?.k).toBe('overlay');
      const all = walkNodes(overlay);
      expect(all.every(n => n.k !== 'notice')).toBe(true);
      const errorNode = all.find(n => n.id === 'layer.usage.body.error');
      expect(errorNode?.k).toBe('col');
      expect(errorNode?.c?.map(n => n.k)).toEqual(['text', 'text']);
      const texts = (errorNode?.c ?? []).map(n => n.p?.text);
      expect(texts).toContain('Could not load quota usage');
      expect(texts).toContain('quota fetch failed');
   });

   test('composer completion anchor emits the query range as a [from, to] tuple', () => {
      const layer = buildLayerRegion({
         autocompleteStyle: 'bar',
         overlay: { type: 'none' },
         permission: null,
         completion: {
            trigger: { kind: 'slash', triggerStart: 0, queryStart: 1, queryEnd: 3, query: 'mo' },
            items: [{ id: 'model', label: '/model', detail: 'Switch model' }],
            selectedId: 'model',
         },
      });
      const complete = layer.c?.find(n => n.id === 'layer.complete');
      const anchor = complete?.p?.anchor as { caret?: string; query?: unknown } | undefined;
      expect(anchor?.query).toEqual([1, 3]);
   });

   test('completed thinking collapses from foldThinking preference while live thinking stays open', () => {
      const collapsedFor = (foldThinking: boolean, live: boolean): unknown => {
         const items: TranscriptItem[] = [
            {
               id: 'th1',
               kind: 'thought',
               at: 1100,
               data: {
                  id: 'th1',
                  text: 'Thinking it through',
                  startedAt: 1100,
                  endedAt: live ? undefined : 1600,
                  live,
               },
            },
         ];
         const main = buildMainRegion({
            agentName: 'Antigravity',
            agentVersion: '1.5.30',
            cwd: '/workspace',
            modelLabel: 'Gemini 4 Neon',
            modeLabel: 'Default',
            effortLabel: null,
            connecting: false,
            connectionError: null,
            items,
            settings: { ...BASE_SETTINGS, foldThinking },
            now: 2000,
         });
         const reply = main.c?.find(n => n.id === 'main.th1');
         return reply?.c?.[0]?.p?.collapsed;
      };

      expect(collapsedFor(false, false)).toBe(false);
      expect(collapsedFor(true, false)).toBe(true);
      expect(collapsedFor(false, true)).toBe(false);
      expect(collapsedFor(true, true)).toBe(false);
   });

   test('/skill:plan resolves only to the skill even when a native /plan command exists', () => {
      const reg = new CommandRegistry();
      reg.setAcpCommands([
         { name: 'plan', description: 'Native plan command' },
         { name: 'ck:plan', description: 'ClaudeKit planning skill' },
      ]);

      expect(reg.resolveSubmission('/skill:plan do it')).toEqual({
         text: '/ck:plan do it',
         invokedCommand: 'ck:plan',
      });
      expect(reg.resolveSubmission('please use /skill:plan now')).toEqual({
         text: 'please use /ck:plan now',
      });
      // Bare /plan still targets the native command.
      expect(reg.resolveSubmission('/plan do it')).toEqual({
         text: '/plan do it',
         invokedCommand: 'plan',
      });
   });

   test('POSIX clipboard image decoding helpers parse macOS hex and Linux targets', () => {
      const hex = TINY_PNG.toString('hex').toUpperCase();
      const decoded = decodeMacClipboardPngHex(`«data PNGf${hex}»`);
      expect(decoded).toEqual(new Uint8Array(TINY_PNG));
      expect(decodeMacClipboardPngHex('not clipboard data')).toBeNull();
      expect(decodeMacClipboardPngHex('«data PNGfABC»')).toBeNull();

      expect(pickLinuxClipboardImageMime('TARGETS\nUTF8_STRING\nimage/png')).toBe('image/png');
      expect(pickLinuxClipboardImageMime('chromium\nimage/webp\nimage/png')).toBe('image/png');
      expect(pickLinuxClipboardImageMime('text/plain\nUTF8_STRING')).toBeNull();
   });
});
