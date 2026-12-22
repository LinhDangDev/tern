import { describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
   AcpVisualStreamTransformer,
   buildAutoGraphSvg,
   getOmpSvgPalette,
   parseMarkdownTable,
   parseNumericCell,
   prepareInlineSvg,
   splitReplyVisualSegments,
} from '../src/ui/svg-charts.ts';
import { buildMainRegion, type TranscriptItem, type UiSettings } from '../src/ui/transcript.ts';

describe('OMP-parity SVG rendering & AutoGraph', () => {
   test('prepareInlineSvg resolves OMP CSS tokens, strips unsafe markup, and normalizes dimensions', () => {
      const raw = `
      <svg viewBox="0 0 1200 600" onload="alert(1)">
        <title>Helium vs Neon</title>
        <script>evil()</script>
        <foreignObject><div>nope</div></foreignObject>
        <animate attributeName="x" from="0" to="10" />
        <a href="https://evil.example"><text fill="currentColor">Safe label</text></a>
        <rect x="0" y="0" width="100" height="20" fill="var(--c1)" stroke="var(--border)" onclick="x()" />
        <circle cx="50" cy="50" r="10" fill="var(--unknown-token, #abcdef)" />
      </svg>
    `;

      const dark = prepareInlineSvg(raw, true, 860);
      expect(dark).not.toBeNull();
      expect(dark!.width).toBe(860);
      expect(dark!.height).toBe(430);
      expect(dark!.alt).toBe('Helium vs Neon');
      expect(dark!.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(dark!.svg).toContain(`fill="${getOmpSvgPalette(true).c1}"`);
      expect(dark!.svg).toContain(`stroke="${getOmpSvgPalette(true).border}"`);
      expect(dark!.svg).toContain(`fill="${getOmpSvgPalette(true).fg}"`);
      expect(dark!.svg).toContain('fill="#abcdef"');
      expect(dark!.svg).not.toContain('<script');
      expect(dark!.svg).not.toContain('<foreignObject');
      expect(dark!.svg).not.toContain('<animate');
      expect(dark!.svg).not.toContain('onload=');
      expect(dark!.svg).not.toContain('onclick=');
      expect(dark!.svg).not.toContain('https://evil.example');

      const light = prepareInlineSvg(raw, false, 860);
      expect(light?.svg).toContain(`fill="${getOmpSvgPalette(false).c1}"`);
      expect(prepareInlineSvg('not an svg')).toBeNull();
   });

   test('parseNumericCell handles Vietnamese/benchmark metrics and rejects non-scalar cells', () => {
      expect(parseNumericCell('**55**')).toMatchObject({ value: 55 });
      expect(parseNumericCell('**1,343** *(Top 1)*')).toMatchObject({ value: 1343 });
      expect(parseNumericCell('~$1.25 *(-17% vs H)*')).toMatchObject({ value: 1.25, prefix: '$' });
      expect(parseNumericCell('3.9 phút')).toMatchObject({ value: 3.9, suffix: 'phút' });
      expect(parseNumericCell('39.0%')).toMatchObject({ value: 39, suffix: '%' });

      expect(parseNumericCell('—')).toBeNull();
      expect(parseNumericCell('$1.50 / $7.50')).toBeNull();
      expect(parseNumericCell('18.9% / 9.1%')).toBeNull();
      expect(parseNumericCell('1.5.30')).toBeNull();
      expect(parseNumericCell('2026-12-18')).toBeNull();
   });

   test('buildAutoGraphSvg renders bar dashboards, line charts, and Pareto scatter plots', () => {
      // 1. Multi-column bar dashboard
      const mdLines = [
         '| Model | AA Index v5.1 | Agent Arena (Elo) | Chi phí / Task | Giá API |',
         '| :--- | :---: | :---: | :---: | :---: |',
         '| **Gemini Helium** ★ | **55** | **1,284** | **~$1.25** | $1.50 / $7.50 |',
         '| **Gemini 4 Neon** ◆ | **59** | **1,343** | **$2.55** | $3.00 / $15.00 |',
         '| **Claude Fable 5.2** | **62** | **1,449** | **$11.01** | $8.00 / $40.00 |',
      ];
      const table = parseMarkdownTable(mdLines);
      const chart = buildAutoGraphSvg(table!, true);
      expect(chart).not.toBeNull();
      expect(chart!.svg).toContain('<svg xmlns=');
      expect(chart!.svg).toContain('Gemini Helium ★');
      expect(chart!.svg).toContain('1,449');
      expect(chart!.svg).toContain('$1.25');
      expect(chart!.svg).not.toContain('Giá API');

      // 2. Line chart for sequential/temporal labels
      const trend = parseMarkdownTable([
         '| Quarter | Score | Latency (ms) |',
         '| --- | --- | --- |',
         '| Q1 | 48 | 410 |',
         '| Q2 | 52 | 350 |',
         '| Q3 | 59 | 240 |',
      ]);
      const lineSvg = buildAutoGraphSvg(trend!, true);
      expect(lineSvg).not.toBeNull();
      expect(lineSvg!.svg).toContain('<polyline');

      // 3. Pareto scatter chart when 2 columns contrast price/latency vs score
      const pareto = parseMarkdownTable([
         '| Model | AA Index | Output Price |',
         '| --- | --- | --- |',
         '| Helium | 55 | $7.50 |',
         '| Neon | 59 | $15.00 |',
         '| Fable 5.2 | 62 | $40.00 |',
      ]);
      const paretoSvg = buildAutoGraphSvg(pareto!, true);
      expect(paretoSvg).not.toBeNull();
      expect(paretoSvg!.alt).toContain('Pareto:');
      expect(paretoSvg!.svg).toContain('<polyline');
      expect(paretoSvg!.svg).toContain('Helium');

      // 4. Non-numeric text tables return null
      const textTable = parseMarkdownTable([
         '| Feature | Status |',
         '| --- | --- |',
         '| SVG | Done |',
         '| AutoGraph | Done |',
      ]);
      expect(buildAutoGraphSvg(textTable!, true)).toBeNull();
   });

   test('splitReplyVisualSegments handles fenced svg, mermaid, local embeds (with traversal guard), and autoGraph', () => {
      const dir = join(tmpdir(), `agy-omp-embed-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
         const tinyPng = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z2lQAAAAASUVORK5CYII=',
            'base64'
         );
         writeFileSync(join(dir, 'chart.png'), tinyPng);
         writeFileSync(join(dir, '.env'), 'SECRET=123\n', 'utf8');

         const md = [
            'Intro text.',
            '',
            '| Model | Score |',
            '| --- | --- |',
            '| Helium | 55 |',
            '| Neon | 59 |',
            '',
            '```mermaid',
            'flowchart LR',
            '  A[Helium] --> B[Neon]',
            '```',
            '',
            '![Result](./chart.png)',
            '![Unsafe](../../outside.png)',
         ].join('\n');

         const segs = splitReplyVisualSegments(md, {
            renderSvg: true,
            renderMermaid: true,
            renderEmbeds: true,
            autoGraph: 'auto',
            dark: true,
            cwd: dir,
         });

         expect(segs.some(s => s.kind === 'svg' && s.source === 'autograph')).toBe(true);
         expect(segs.some(s => s.kind === 'svg' && s.source === 'mermaid')).toBe(true);
         const embeds = segs.filter(s => s.kind === 'image');
         expect(embeds).toHaveLength(1);
         expect(embeds[0]?.kind === 'image' && embeds[0].mimeType).toBe('image/png');
         // Traversal link stays harmlessly as plain markdown text, never embedded
         const mdCombined = segs
            .filter(s => s.kind === 'md')
            .map(s => s.text)
            .join('\n');
         expect(mdCombined).toContain('../../outside.png');
      } finally {
         rmSync(dir, { recursive: true, force: true });
      }
   });

   test('AcpVisualStreamTransformer converts streamed svg, mermaid, and tables into ACP image blocks', () => {
      const tx = new AcpVisualStreamTransformer({
         renderSvg: true,
         renderMermaid: true,
         autoGraph: 'auto',
         dark: true,
      });
      const fullReply = [
         'Here is the comparison:\n\n',
         '| Model | AA v5.1 |\n',
         '| --- | --- |\n',
         '| Helium | 55 |\n',
         '| Neon | 59 |\n\n',
         '```mermaid\n',
         'sequenceDiagram\n  User->>Agent: Hi\n',
         '```\n\n',
         '```svg\n',
         '<svg viewBox="0 0 320 120"><text x="10" y="40" fill="var(--accent)">Hi</text></svg>\n',
         '```\n',
         'Done.',
      ].join('');

      const blocks = [];
      for (let i = 0; i < fullReply.length; i += 7) {
         blocks.push(...tx.push(fullReply.slice(i, i + 7)));
      }
      blocks.push(...tx.flush());

      const images = blocks.filter(b => b.type === 'image');
      expect(images).toHaveLength(3);
      expect(images.every(img => img.mimeType === 'image/svg+xml')).toBe(true);
   });

   test('buildMainRegion renders interactive Chart Cards with Copy/Code/Open controls and raw toggle', () => {
      const uploaded: string[] = [];
      const registered: Record<string, string> = {};
      const settings: UiSettings = {
         diffMode: 'auto',
         foldThinking: false,
         toolPreviewLines: 6,
         showRate: true,
         showUsage: true,
         renderSvg: true,
         renderMermaid: true,
         autoGraph: 'always',
      };

      const items: TranscriptItem[] = [
         {
            id: 'r1',
            kind: 'reply',
            at: 1000,
            live: false,
            text: [
               '| Model | Score |',
               '| --- | --- |',
               '| Helium | 55 |',
               '| Neon | 59 |',
               '',
               '```svg',
               '<svg viewBox="0 0 300 100"><rect width="120" height="20" fill="var(--c2)"/></svg>',
               '```',
            ].join('\n'),
         },
      ];

      const main = buildMainRegion({
         agentName: 'Antigravity',
         agentVersion: '1.5.30',
         cwd: '/workspace',
         modelLabel: 'Gemini 4 Neon',
         modeLabel: 'Default',
         effortLabel: 'High',
         connecting: false,
         connectionError: null,
         items,
         settings,
         dark: true,
         uploadSvgBlob: svg => {
            uploaded.push(svg);
            return `blob-${uploaded.length}`;
         },
         svgViewRawKeys: new Set(['r1:1']),
         registerChartSource: (k, d) => {
            registered[k] = d.rawSource;
         },
         now: 2000,
      });

      const reply = main.c?.find(n => n.id === 'main.r1');
      const cards = (reply?.c ?? []).filter(n => n.k === 'card' && n.p?.role === 'omp.chart.card');
      expect(cards).toHaveLength(2);
      expect(cards[0]?.c?.some(n => n.k === 'image' && n.p?.blob === 'blob-1')).toBe(true);
      // Second card toggled to raw source mode (`r1:1` in svgViewRawKeys)
      expect(cards[1]?.c?.some(n => n.k === 'code' && n.p?.lang === 'xml')).toBe(true);
      expect(Object.keys(registered)).toEqual(['r1:0', 'r1:1']);

      // In "auto" mode, an explicit ```svg right below a table suppresses duplicate AutoGraph
      const autoMain = buildMainRegion({
         agentName: 'Antigravity',
         agentVersion: '1.5.30',
         cwd: '/workspace',
         modelLabel: 'Gemini 4 Neon',
         modeLabel: 'Default',
         effortLabel: 'High',
         connecting: false,
         connectionError: null,
         items,
         settings: { ...settings, autoGraph: 'auto' },
         dark: true,
         uploadSvgBlob: () => 'blob-auto',
         now: 2000,
      });
      const autoReply = autoMain.c?.find(n => n.id === 'main.r1');
      const autoCards = (autoReply?.c ?? []).filter(
         n => n.k === 'card' && n.p?.role === 'omp.chart.card'
      );
      expect(autoCards).toHaveLength(1);
   });
});
