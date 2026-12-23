import {
   existsSync,
   mkdirSync,
   readFileSync,
   realpathSync,
   rmSync,
   statSync,
   writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AcpContentBlock } from '../acp/types.ts';
import {
   getImageDimensions,
   sniffImageMime,
   type SupportedImageMime,
} from '../editor/clipboard.ts';
import { renderMermaidToSvg } from './mermaid-svg.ts';

export type AutoGraphMode = 'auto' | 'always' | 'off';
export type SvgOutputFormat = 'svg' | 'png';

export interface OmpSvgPalette {
   fg: string;
   muted: string;
   border: string;
   surface: string;
   accent: string;
   success: string;
   warning: string;
   error: string;
   c1: string;
   c2: string;
   c3: string;
   c4: string;
   c5: string;
   c6: string;
}

const DARK_PALETTE: OmpSvgPalette = {
   fg: '#e6edf3',
   muted: '#94a3b8',
   border: '#334155',
   surface: '#1e2433',
   accent: '#38bdf8',
   success: '#34d399',
   warning: '#fbbf24',
   error: '#f87171',
   c1: '#38bdf8',
   c2: '#a78bfa',
   c3: '#34d399',
   c4: '#fbbf24',
   c5: '#f472b6',
   c6: '#fb923c',
};

const LIGHT_PALETTE: OmpSvgPalette = {
   fg: '#0f172a',
   muted: '#64748b',
   border: '#cbd5e1',
   surface: '#f8fafc',
   accent: '#0284c7',
   success: '#059669',
   warning: '#d97706',
   error: '#dc2626',
   c1: '#0284c7',
   c2: '#7c3aed',
   c3: '#059669',
   c4: '#d97706',
   c5: '#db2777',
   c6: '#ea580c',
};

export function getOmpSvgPalette(dark = true): OmpSvgPalette {
   return dark ? DARK_PALETTE : LIGHT_PALETTE;
}

export interface PreparedSvg {
   svg: string;
   width: number;
   height: number;
   alt: string;
}

export type ReplyVisualSegment =
   | { kind: 'md'; text: string }
   | {
        kind: 'svg';
        svg: string;
        width: number;
        height: number;
        alt: string;
        source: 'fenced' | 'autograph' | 'mermaid';
        rawSource?: string;
     }
   | {
        kind: 'image';
        mimeType: SupportedImageMime | 'image/svg+xml';
        dataBase64: string;
        width?: number;
        height?: number;
        alt: string;
        path: string;
     };

export interface ReplyVisualOptions {
   renderSvg?: boolean;
   renderMermaid?: boolean;
   renderEmbeds?: boolean;
   autoGraph?: AutoGraphMode;
   dark?: boolean;
   isLive?: boolean;
   maxWidth?: number;
   cwd?: string;
}

const MAX_LOCAL_EMBED_BYTES = 10 * 1024 * 1024;
const SECRET_EMBED_RE =
   /(?:^|[\\/])\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$|(?:^|[\\/])(?:credentials|secrets?)\.|(?:^|[\\/])(?:auth|agent)\.db$/i;

let cachedRasterizer: { cmd: string; kind: 'rsvg' | 'resvg' | 'magick' } | null | undefined;

function probePngRasterizer(): { cmd: string; kind: 'rsvg' | 'resvg' | 'magick' } | null {
   if (cachedRasterizer !== undefined) return cachedRasterizer;
   const candidates: Array<{ cmd: string; kind: 'rsvg' | 'resvg' | 'magick' }> = [
      { cmd: 'rsvg-convert', kind: 'rsvg' },
      { cmd: 'resvg', kind: 'resvg' },
      { cmd: 'magick', kind: 'magick' },
   ];
   for (const c of candidates) {
      try {
         const probeCmd = process.platform === 'win32' ? 'where.exe' : 'which';
         const res = Bun.spawnSync([probeCmd, c.cmd], { stdout: 'pipe', stderr: 'ignore' });
         if (res.exitCode === 0 && res.stdout.toString().trim().length > 0) {
            cachedRasterizer = c;
            return cachedRasterizer;
         }
      } catch {
         // continue probing
      }
   }
   cachedRasterizer = null;
   return null;
}

/**
 * Best-effort PNG rasterization for hosts/renderers that require `image/png` instead of
 * `image/svg+xml`. Returns `null` when no CLI rasterizer (`rsvg-convert`, `resvg`, `magick`)
 * is installed on `PATH`.
 */
export function rasterizeSvgToPng(svg: string): Uint8Array | null {
   const tool = probePngRasterizer();
   if (!tool) return null;

   const workDir = join(
      tmpdir(),
      `agy-omp-svg-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
   );
   const inSvg = join(workDir, 'in.svg');
   const outPng = join(workDir, 'out.png');
   try {
      mkdirSync(workDir, { recursive: true });
      writeFileSync(inSvg, svg, 'utf8');
      const args =
         tool.kind === 'rsvg'
            ? [tool.cmd, '-o', outPng, inSvg]
            : tool.kind === 'resvg'
              ? [tool.cmd, inSvg, outPng]
              : [tool.cmd, '-background', 'none', inSvg, outPng];
      const run = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'ignore' });
      if (run.exitCode !== 0 || !existsSync(outPng)) return null;
      return new Uint8Array(readFileSync(outPng));
   } catch {
      return null;
   } finally {
      try {
         rmSync(workDir, { recursive: true, force: true });
      } catch {
         // ignore temp cleanup failure
      }
   }
}

export function encodeVisualContentBlock(
   prepared: PreparedSvg,
   format: SvgOutputFormat = 'svg'
): AcpContentBlock {
   if (format === 'png') {
      const png = rasterizeSvgToPng(prepared.svg);
      if (png && png.byteLength > 0) {
         return {
            type: 'image',
            mimeType: 'image/png',
            data: Buffer.from(png).toString('base64'),
            name: prepared.alt,
         };
      }
   }
   return {
      type: 'image',
      mimeType: 'image/svg+xml',
      data: Buffer.from(prepared.svg, 'utf8').toString('base64'),
      name: prepared.alt,
   };
}

function resolveLocalImageEmbed(
   line: string,
   cwd: string | undefined,
   dark: boolean,
   maxWidth: number
): Extract<ReplyVisualSegment, { kind: 'image' }> | null {
   if (!cwd) return null;
   const m = /^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/.exec(line);
   if (!m) return null;

   const alt = m[1]?.trim() || 'Image';
   const rawTarget = m[2]!.trim().replace(/^<|>$/g, '');
   if (!rawTarget || /^[a-z]+:/i.test(rawTarget)) return null;

   const cleanTarget = rawTarget.split(/[?#]/)[0]!;
   const ext = extname(cleanTarget).toLowerCase();
   if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) return null;

   const resolvedCwd = resolve(cwd);
   const lexicalTarget = isAbsolute(cleanTarget)
      ? resolve(cleanTarget)
      : resolve(resolvedCwd, cleanTarget);
   const lexicalRel = relative(resolvedCwd, lexicalTarget);
   if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) return null;
   if (SECRET_EMBED_RE.test(lexicalTarget)) return null;

   try {
      // Follow symlinks first: containment and sensitive-path policy apply to the
      // real target so a workspace link cannot pull an outside file into an export.
      const realCwd = realpathSync(resolvedCwd);
      const resolvedTarget = realpathSync(lexicalTarget);
      const rel = relative(realCwd, resolvedTarget);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
      if (SECRET_EMBED_RE.test(resolvedTarget) || SECRET_EMBED_RE.test(rel)) return null;

      const st = statSync(resolvedTarget);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_EMBED_BYTES) return null;

      if (ext === '.svg') {
         const svgRaw = readFileSync(resolvedTarget, 'utf8');
         const prepared = prepareInlineSvg(svgRaw, dark, maxWidth);
         if (!prepared) return null;
         return {
            kind: 'image',
            mimeType: 'image/svg+xml',
            dataBase64: Buffer.from(prepared.svg, 'utf8').toString('base64'),
            width: prepared.width,
            height: prepared.height,
            alt: alt || prepared.alt,
            path: resolvedTarget,
         };
      }

      const bytes = new Uint8Array(readFileSync(resolvedTarget));
      const mime = sniffImageMime(bytes);
      if (!mime || mime === 'image/bmp') return null;
      const dims = getImageDimensions(bytes, mime);
      return {
         kind: 'image',
         mimeType: mime,
         dataBase64: Buffer.from(bytes).toString('base64'),
         ...(dims ? { width: dims.width, height: dims.height } : {}),
         alt: alt || basename(resolvedTarget),
         path: resolvedTarget,
      };
   } catch {
      return null;
   }
}

const DEFAULT_MAX_WIDTH = 860;
const MIN_SVG_DIM = 24;
const MAX_SVG_HEIGHT = 1200;

export function escapeXml(text: string): string {
   return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
}

function resolveCssVarToken(token: string, palette: OmpSvgPalette): string | undefined {
   const map: Record<string, string> = {
      '--fg': palette.fg,
      '--text': palette.fg,
      '--ink': palette.fg,
      '--muted': palette.muted,
      '--dim': palette.muted,
      '--border': palette.border,
      '--line': palette.border,
      '--surface': palette.surface,
      '--bg': palette.surface,
      '--accent': palette.accent,
      '--accent-ink': palette.accent,
      '--success': palette.success,
      '--warning': palette.warning,
      '--error': palette.error,
      '--danger': palette.error,
      '--c1': palette.c1,
      '--c2': palette.c2,
      '--c3': palette.c3,
      '--c4': palette.c4,
      '--c5': palette.c5,
      '--c6': palette.c6,
   };
   return map[token.toLowerCase()];
}

function parseNumericDim(raw: string | undefined): number | null {
   if (!raw) return null;
   const trimmed = raw.trim();
   if (trimmed.endsWith('%')) return null;
   const m = /^([0-9]+(?:\.[0-9]+)?)(?:px)?$/i.exec(trimmed);
   if (!m) return null;
   const n = Number(m[1]);
   return Number.isFinite(n) && n > 0 ? n : null;
}

function extractSvgDimensions(
   openTag: string,
   maxWidth: number
): { width: number; height: number; viewBox: string } {
   const vbMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(openTag);
   const wMatch = /\bwidth\s*=\s*["']([^"']+)["']/i.exec(openTag);
   const hMatch = /\bheight\s*=\s*["']([^"']+)["']/i.exec(openTag);

   let vbW: number | null = null;
   let vbH: number | null = null;
   let viewBox = vbMatch?.[1]?.trim() ?? '';

   if (viewBox) {
      const nums = viewBox
         .split(/[\s,]+/)
         .map(s => Number(s))
         .filter(n => Number.isFinite(n));
      if (nums.length === 4 && nums[2]! > 0 && nums[3]! > 0) {
         vbW = nums[2]!;
         vbH = nums[3]!;
      } else {
         viewBox = '';
      }
   }

   const attrW = parseNumericDim(wMatch?.[1]);
   const attrH = parseNumericDim(hMatch?.[1]);

   let width = attrW ?? vbW ?? 760;
   let height = attrH ?? vbH ?? 340;

   if (!viewBox) {
      viewBox = `0 0 ${Math.round(width)} ${Math.round(height)}`;
   }

   if (width > maxWidth) {
      const ratio = maxWidth / width;
      width = maxWidth;
      height = Math.round(height * ratio);
   }
   if (height > MAX_SVG_HEIGHT) {
      const ratio = MAX_SVG_HEIGHT / height;
      height = MAX_SVG_HEIGHT;
      width = Math.round(width * ratio);
   }

   width = Math.max(MIN_SVG_DIM, Math.round(width));
   height = Math.max(MIN_SVG_DIM, Math.round(height));

   return { width, height, viewBox };
}

function extractSvgTitle(svg: string): string {
   const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(svg);
   if (titleMatch?.[1]?.trim()) {
      return titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 80);
   }
   const textMatch = /<text[^>]*>([\s\S]*?)<\/text>/i.exec(svg);
   if (textMatch?.[1]?.trim()) {
      const plain = textMatch[1]
         .replace(/<[^>]+>/g, '')
         .replace(/\s+/g, ' ')
         .trim();
      if (plain) return plain.slice(0, 80);
   }
   return 'SVG diagram';
}

/**
 * Sanitizes a fenced SVG block, resolves OMP CSS theme tokens (`var(--c1)`..`var(--c6)`,
 * `var(--fg)`, `currentColor`, etc.) for standalone `image/svg+xml` rendering, and ensures
 * explicit `xmlns`, `viewBox`, `width`, and `height`.
 */
export function prepareInlineSvg(
   rawSvg: string,
   dark = true,
   maxWidth = DEFAULT_MAX_WIDTH
): PreparedSvg | null {
   const cleaned = rawSvg
      .replace(/^\uFEFF/, '')
      .replace(/<\?xml[\s\S]*?\?>/gi, '')
      .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
      .trim();

   const startIdx = cleaned.search(/<svg\b/i);
   const endIdx = cleaned.search(/<\/svg\s*>/i);
   if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      return null;
   }

   const endTagClose = cleaned.indexOf('>', endIdx);
   if (endTagClose === -1) return null;

   let svg = cleaned.slice(startIdx, endTagClose + 1);

   // Strip unsafe active elements and event handlers (OMP static SVG contract)
   svg = svg
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
      .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
      .replace(/<animate(?:Transform|Motion|Color)?\b[^>]*\/?>/gi, '')
      .replace(/<\/animate(?:Transform|Motion|Color)>/gi, '')
      .replace(/<set\b[^>]*\/?>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(
         /\s(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|javascript:|data:)[^"]*"|'\s*(?:https?:|javascript:|data:)[^']*')/gi,
         ''
      );

   const palette = getOmpSvgPalette(dark);

   // Resolve CSS custom property references (`var(--token)` or `var(--token, fallback)`)
   svg = svg.replace(
      /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)/g,
      (_match, token: string, fallback?: string) => {
         const mapped = resolveCssVarToken(token, palette);
         if (mapped) return mapped;
         if (fallback?.trim()) return fallback.trim();
         return palette.fg;
      }
   );

   // Resolve `currentColor` into concrete theme foreground so isolated SVG blobs stay legible
   svg = svg.replace(/\bcurrentColor\b/g, palette.fg);

   const openTagMatch = /^<svg\b[^>]*>/i.exec(svg);
   if (!openTagMatch) return null;
   const openTag = openTagMatch[0];
   const { width, height, viewBox } = extractSvgDimensions(openTag, maxWidth);

   let nextOpenTag = openTag;
   if (!/\bxmlns\s*=/i.test(nextOpenTag)) {
      nextOpenTag = nextOpenTag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
   }
   if (!/\bviewBox\s*=/i.test(nextOpenTag)) {
      nextOpenTag = nextOpenTag.replace(/>$/, ` viewBox="${viewBox}">`);
   }
   if (/\bwidth\s*=\s*["'][^"']*["']/i.test(nextOpenTag)) {
      nextOpenTag = nextOpenTag.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${width}"`);
   } else {
      nextOpenTag = nextOpenTag.replace(/>$/, ` width="${width}">`);
   }
   if (/\bheight\s*=\s*["'][^"']*["']/i.test(nextOpenTag)) {
      nextOpenTag = nextOpenTag.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${height}"`);
   } else {
      nextOpenTag = nextOpenTag.replace(/>$/, ` height="${height}">`);
   }

   svg = nextOpenTag + svg.slice(openTag.length);
   const alt = extractSvgTitle(svg);

   return { svg, width, height, alt };
}

// ---- Markdown Table Parser & OMP-style AutoGraph Generator ----

export interface ParsedMarkdownTable {
   headers: string[];
   rows: string[][];
}

export interface ParsedNumericValue {
   value: number;
   prefix: string;
   suffix: string;
   decimals: number;
}

function stripMarkdownInline(raw: string): string {
   return raw
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
}

function splitTableRow(line: string): string[] | null {
   const trimmed = line.trim();
   if (!trimmed.includes('|')) return null;
   let inner = trimmed;
   if (inner.startsWith('|')) inner = inner.slice(1);
   if (inner.endsWith('|')) inner = inner.slice(0, -1);

   const cells: string[] = [];
   let cur = '';
   for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === '\\' && inner[i + 1] === '|') {
         cur += '|';
         i++;
         continue;
      }
      if (ch === '|') {
         cells.push(cur.trim());
         cur = '';
         continue;
      }
      cur += ch;
   }
   cells.push(cur.trim());
   return cells.length >= 2 ? cells : null;
}

function isTableSeparatorLine(line: string, expectedCols?: number): boolean {
   const cells = splitTableRow(line);
   if (!cells || cells.length < 2) return false;
   if (expectedCols !== undefined && cells.length !== expectedCols) return false;
   return cells.every(c => /^:?-{2,}:?$/.test(c.trim()));
}

export function isMarkdownTableLine(line: string): boolean {
   const trimmed = line.trim();
   return (
      trimmed.length > 0 &&
      trimmed.includes('|') &&
      (trimmed.startsWith('|') || /\|.*\|/.test(trimmed))
   );
}

export function parseMarkdownTable(lines: string[]): ParsedMarkdownTable | null {
   const nonEmpty = lines.map(l => l.trim()).filter(Boolean);
   if (nonEmpty.length < 4) return null;

   const headers = splitTableRow(nonEmpty[0]!);
   if (!headers || headers.length < 2) return null;
   if (!isTableSeparatorLine(nonEmpty[1]!, headers.length)) return null;

   const rows: string[][] = [];
   for (let i = 2; i < nonEmpty.length; i++) {
      const row = splitTableRow(nonEmpty[i]!);
      if (!row) return null;
      const normalized = Array.from({ length: headers.length }, (_, idx) => row[idx] ?? '');
      rows.push(normalized);
   }

   if (rows.length < 2) return null;
   return {
      headers: headers.map(stripMarkdownInline),
      rows: rows.map(r => r.map(stripMarkdownInline)),
   };
}

const KNOWN_SUFFIX_RE =
   /^(%|ms|s|sec|secs|m|min|mins|h|hr|hrs|phút|giây|giờ|elo|pts|pt|tok\/s|t\/s|kb|mb|gb|tb|x|×|k|m|b)?$/i;

export function parseNumericCell(raw: string): ParsedNumericValue | null {
   const cleaned = stripMarkdownInline(raw)
      // Remove trailing parenthetical annotations like "(Top 1)", "(-17% vs H)"
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

   if (!cleaned) return null;
   if (/^(?:—|–|-|n\/a|na|none|null|tbd|\?)$/i.test(cleaned)) return null;

   // Reject multi-value slash/range cells like "$1.50 / $7.50", "18.9% / 9.1%", "1,740–1,818"
   if (/\d\s*\/\s*[$€£~≈+-]?\d/.test(cleaned)) return null;
   if (/\d\s*[–—-]\s*[$€£]?\d/.test(cleaned)) return null;
   // Reject semantic versions or ISO dates like "1.5.30", "2026-12-18"
   if (/^\d+\.\d+\.\d+/.test(cleaned) || /^\d{4}-\d{2}-\d{2}/.test(cleaned)) return null;

   const m =
      /^([~≈<>≤≥+]?\s*)([$€£]?)\s*([+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)\s*([a-zA-Z%/×\u00C0-\u024F\u1E00-\u1EFF]*)\s*([+★◆•]?)$/.exec(
         cleaned
      );
   if (!m) return null;

   const approxPrefix = m[1]?.trim() ?? '';
   const currency = m[2] ?? '';
   const numToken = m[3] ?? '';
   const unit = m[4] ?? '';
   if (!KNOWN_SUFFIX_RE.test(unit)) return null;

   const rawNum = Number(numToken.replace(/,/g, ''));
   if (!Number.isFinite(rawNum)) return null;

   let value = rawNum;
   let suffix = unit;
   const lowerUnit = unit.toLowerCase();
   if (lowerUnit === 'k') {
      value = rawNum * 1_000;
   } else if (lowerUnit === 'm' && !currency) {
      // Keep "m" (minutes) vs "M" (millions) distinct by case
      if (unit === 'M') value = rawNum * 1_000_000;
   } else if (lowerUnit === 'b') {
      value = rawNum * 1_000_000_000;
   }

   const dotIdx = numToken.indexOf('.');
   const decimals = dotIdx >= 0 ? Math.min(2, numToken.length - dotIdx - 1) : 0;

   return {
      value,
      prefix: currency || (approxPrefix === '~' ? '~' : ''),
      suffix,
      decimals,
   };
}

function isNonMetricHeader(header: string): boolean {
   return /^(?:#|no\.?|id|rank|stt|year|năm|version|ver|date|ngày|status|trạng thái)$/i.test(
      header.trim()
   );
}

function isLowerBetterHeader(header: string): boolean {
   return /(cost|price|giá|chi phí|latency|time|thời gian|tốc độ|delay|duration|error|loss|fail|memory|ram|size|phút|ms\b)/i.test(
      header
   );
}

function formatChartValue(v: number, sample: ParsedNumericValue): string {
   const lowerSuffix = sample.suffix.toLowerCase();
   let display = v;
   let suffix = sample.suffix;
   if (lowerSuffix === 'k') display = v / 1_000;
   else if (sample.suffix === 'M') display = v / 1_000_000;
   else if (lowerSuffix === 'b') display = v / 1_000_000_000;

   const hasFrac = sample.decimals > 0 || (Math.abs(display) < 100 && !Number.isInteger(display));
   const formatted = hasFrac
      ? display.toLocaleString('en-US', {
           minimumFractionDigits: Math.min(2, Math.max(1, sample.decimals)),
           maximumFractionDigits: 2,
        })
      : Math.round(display).toLocaleString('en-US');

   const prefix =
      sample.prefix === '$' || sample.prefix === '€' || sample.prefix === '£' ? sample.prefix : '';
   const space = suffix && !/^(%|x|×|k|M|B)$/i.test(suffix) ? ' ' : '';
   return `${prefix}${formatted}${space}${suffix}`;
}

function truncateLabel(text: string, maxChars: number): string {
   const clean = text.replace(/\s+/g, ' ').trim();
   if (clean.length <= maxChars) return clean;
   return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface MetricColumn {
   colIndex: number;
   header: string;
   values: Array<ParsedNumericValue | null>;
   validCount: number;
   min: number;
   max: number;
   lowerBetter: boolean;
   sample: ParsedNumericValue;
}

function isSequentialLabelColumn(labels: string[]): boolean {
   if (labels.length < 3) return false;
   const seqRe =
      /^(?:\d{4}-\d{2}(?:-\d{2})?|\d{4}|Q[1-4](?:\s+\d{4})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?:\s+\d{2,4})?|(?:Tháng|T)\s?\d{1,2}(?:\/\d{2,4})?|v\d+(?:\.\d+)+|(?:Step|Turn|Round|Epoch|Iter)\s*#?\d+)$/i;
   const hits = labels.filter(l => seqRe.test(l.trim())).length;
   return hits / labels.length >= 0.8;
}

function buildLineAutoGraphSvg(
   rows: string[][],
   labels: string[],
   selected: MetricColumn[],
   xAxisTitle: string,
   dark: boolean,
   maxWidth: number
): PreparedSvg {
   const palette = getOmpSvgPalette(dark);
   const seriesColors = [palette.c1, palette.c2, palette.c3, palette.c4, palette.c5, palette.c6];
   const width = Math.min(maxWidth, 820);
   const height = 290;
   const padL = 62;
   const padR = 26;
   const padT = 56;
   const padB = 52;
   const plotW = width - padL - padR;
   const plotH = height - padT - padB;

   const allVals = selected.flatMap(m =>
      m.values.filter((v): v is ParsedNumericValue => v !== null).map(v => v.value)
   );
   const rawMin = Math.min(...allVals);
   const rawMax = Math.max(...allVals);
   const minV = rawMin > 0 && rawMin / rawMax < 0.5 ? 0 : rawMin - (rawMax - rawMin) * 0.1;
   const maxV = rawMax + (rawMax - rawMin) * 0.08;
   const span = maxV - minV || 1;
   const yFor = (v: number) => padT + plotH - ((v - minV) / span) * plotH;
   const xFor = (idx: number) =>
      rows.length === 1 ? padL + plotW / 2 : padL + (idx / (rows.length - 1)) * plotW;

   const titleText = `${xAxisTitle} · ${selected.map(m => truncateLabel(m.header, 22)).join(' · ')}`;
   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>${escapeXml(titleText)}</title>`,
      `  <text x="16" y="25" font-size="14.5" font-weight="700" fill="${palette.fg}">${escapeXml(truncateLabel(titleText, 84))}</text>`,
   ];

   // Legend top-right
   let legX = 16;
   selected.forEach((m, idx) => {
      const color = seriesColors[idx % seriesColors.length]!;
      const lbl = truncateLabel(m.header, 20);
      parts.push(
         `  <circle cx="${legX + 5}" cy="40" r="4.5" fill="${color}"/>`,
         `  <text x="${legX + 14}" y="44" font-size="11" fill="${palette.muted}">${escapeXml(lbl)}</text>`
      );
      legX += lbl.length * 6.4 + 32;
   });

   // Gridlines
   for (let g = 0; g <= 4; g++) {
      const v = minV + (span * g) / 4;
      const gy = yFor(v);
      parts.push(
         `  <line x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}" stroke="${palette.border}" stroke-dasharray="3 4"/>`,
         `  <text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${palette.muted}">${escapeXml(formatChartValue(v, selected[0]!.sample))}</text>`
      );
   }

   parts.push(
      `  <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="${palette.border}" stroke-width="1.2"/>`
   );

   // X ticks
   labels.forEach((lbl, idx) => {
      const x = xFor(idx);
      parts.push(
         `  <text x="${x.toFixed(1)}" y="${height - 20}" font-size="11" text-anchor="middle" fill="${palette.muted}">${escapeXml(truncateLabel(lbl, 12))}</text>`
      );
   });

   // Series lines & dots
   selected.forEach((metric, mIdx) => {
      const color = seriesColors[mIdx % seriesColors.length]!;
      const pts: Array<{ x: number; y: number; val: ParsedNumericValue }> = [];
      metric.values.forEach((cell, rIdx) => {
         if (!cell) return;
         pts.push({ x: xFor(rIdx), y: yFor(cell.value), val: cell });
      });
      if (pts.length >= 2) {
         parts.push(
            `  <polyline points="${pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2.4"/>`
         );
      }
      pts.forEach(p => {
         parts.push(
            `  <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" fill="${color}" stroke="${palette.surface}" stroke-width="1.5"/>`,
            `  <text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" font-size="10.5" font-weight="600" text-anchor="middle" fill="${color}">${escapeXml(formatChartValue(p.val.value, p.val))}</text>`
         );
      });
   });

   parts.push(`</svg>`);
   return { svg: parts.join('\n'), width, height, alt: titleText };
}

function buildScatterParetoAutoGraphSvg(
   rows: string[][],
   labels: string[],
   costMetric: MetricColumn,
   perfMetric: MetricColumn,
   dark: boolean,
   maxWidth: number
): PreparedSvg {
   const palette = getOmpSvgPalette(dark);
   const seriesColors = [palette.c1, palette.c2, palette.c3, palette.c4, palette.c5, palette.c6];
   const width = Math.min(maxWidth, 820);
   const height = 310;
   const padL = 72;
   const padR = 34;
   const padT = 56;
   const padB = 54;
   const plotW = width - padL - padR;
   const plotH = height - padT - padB;

   const points: Array<{
      label: string;
      xVal: number;
      yVal: number;
      xCell: ParsedNumericValue;
      yCell: ParsedNumericValue;
      idx: number;
   }> = [];
   for (let i = 0; i < rows.length; i++) {
      const xv = costMetric.values[i];
      const yv = perfMetric.values[i];
      if (!xv || !yv) continue;
      points.push({
         label: labels[i]!,
         xVal: xv.value,
         yVal: yv.value,
         xCell: xv,
         yCell: yv,
         idx: i,
      });
   }

   const xMin = Math.min(...points.map(p => p.xVal));
   const xMax = Math.max(...points.map(p => p.xVal));
   const yMin = Math.min(...points.map(p => p.yVal));
   const yMax = Math.max(...points.map(p => p.yVal));
   const xPad = (xMax - xMin || 1) * 0.14;
   const yPad = (yMax - yMin || 1) * 0.16;
   const x0 = Math.max(0, xMin - xPad * 0.5);
   const x1 = xMax + xPad;
   const y0 = Math.max(0, yMin - yPad);
   const y1 = yMax + yPad;

   const pxFor = (v: number) => padL + ((v - x0) / (x1 - x0 || 1)) * plotW;
   const pyFor = (v: number) => padT + plotH - ((v - y0) / (y1 - y0 || 1)) * plotH;

   // Compute non-dominated Pareto frontier (min xVal, max yVal)
   const sorted = [...points].sort((a, b) => a.xVal - b.xVal || b.yVal - a.yVal);
   const pareto: typeof points = [];
   let bestY = -Infinity;
   for (const pt of sorted) {
      if (pt.yVal > bestY) {
         pareto.push(pt);
         bestY = pt.yVal;
      }
   }
   const paretoSet = new Set(pareto.map(p => p.idx));

   const titleText = `Pareto: ${truncateLabel(perfMetric.header, 28)} vs. ${truncateLabel(costMetric.header, 28)}`;
   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>${escapeXml(titleText)}</title>`,
      `  <text x="16" y="25" font-size="14.5" font-weight="700" fill="${palette.fg}">${escapeXml(titleText)}</text>`,
      `  <text x="16" y="42" font-size="11.5" fill="${palette.muted}">Góc trên-trái tối ưu hơn (hiệu năng cao, chi phí/thời gian thấp)</text>`,
   ];

   for (let g = 0; g <= 4; g++) {
      const yVal = y0 + ((y1 - y0) * g) / 4;
      const gy = pyFor(yVal);
      parts.push(
         `  <line x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}" stroke="${palette.border}" stroke-dasharray="3 4"/>`,
         `  <text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${palette.muted}">${escapeXml(formatChartValue(yVal, perfMetric.sample))}</text>`
      );
      const xVal = x0 + ((x1 - x0) * g) / 4;
      const gx = pxFor(xVal);
      parts.push(
         `  <line x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${padT + plotH}" stroke="${palette.border}" stroke-dasharray="3 4"/>`,
         `  <text x="${gx.toFixed(1)}" y="${padT + plotH + 18}" font-size="11" text-anchor="middle" fill="${palette.muted}">${escapeXml(formatChartValue(xVal, costMetric.sample))}</text>`
      );
   }

   parts.push(
      `  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="${palette.border}" stroke-width="1.2"/>`,
      `  <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="${palette.border}" stroke-width="1.2"/>`,
      `  <text x="${padL + plotW / 2}" y="${height - 12}" font-size="11.5" text-anchor="middle" fill="${palette.muted}">${escapeXml(costMetric.header)}</text>`
   );

   if (pareto.length >= 2) {
      parts.push(
         `  <polyline points="${pareto.map(p => `${pxFor(p.xVal).toFixed(1)},${pyFor(p.yVal).toFixed(1)}`).join(' ')}" fill="none" stroke="${palette.success}" stroke-width="2" stroke-dasharray="6 4" stroke-opacity="0.8"/>`
      );
   }

   for (const pt of points) {
      const px = pxFor(pt.xVal);
      const py = pyFor(pt.yVal);
      const isPareto = paretoSet.has(pt.idx);
      const color = isPareto ? palette.accent : seriesColors[pt.idx % seriesColors.length]!;
      const anchorEnd = px > padL + plotW * 0.68;
      const tx = anchorEnd ? px - 10 : px + 10;
      parts.push(
         isPareto
            ? `  <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="10" fill="${color}" fill-opacity="0.22"/>`
            : '',
         `  <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="6" fill="${color}"/>`,
         `  <text x="${tx.toFixed(1)}" y="${(py + 4).toFixed(1)}" font-size="11.5" font-weight="${isPareto ? '700' : '500'}" text-anchor="${anchorEnd ? 'end' : 'start'}" fill="${color}">${escapeXml(truncateLabel(pt.label, 22))}</text>`
      );
   }

   parts.push(`</svg>`);
   return { svg: parts.filter(Boolean).join('\n'), width, height, alt: titleText };
}

/**
 * Generates an OMP-styled SVG chart from a numeric Markdown table:
 * - Line chart for temporal/sequential label columns (>=3 rows)
 * - Pareto scatter chart when 2 columns contrast cost/latency vs performance (>=3 rows)
 * - Multi-column horizontal bar dashboard otherwise
 */
export function buildAutoGraphSvg(
   table: ParsedMarkdownTable,
   dark = true,
   maxWidth = DEFAULT_MAX_WIDTH
): PreparedSvg | null {
   if (table.rows.length < 2 || table.headers.length < 2) return null;

   const rowLimit = Math.min(table.rows.length, 12);
   const rows = table.rows.slice(0, rowLimit);

   // Pick label column: first column that is predominantly non-numeric and not an ID/rank column
   let labelCol = 0;
   for (let c = 0; c < table.headers.length; c++) {
      if (isNonMetricHeader(table.headers[c]!)) continue;
      const numCount = rows.filter(r => parseNumericCell(r[c] ?? '') !== null).length;
      if (numCount < rows.length * 0.5) {
         labelCol = c;
         break;
      }
   }

   // Collect chartable numeric columns
   const metrics: MetricColumn[] = [];
   for (let c = 0; c < table.headers.length; c++) {
      if (c === labelCol) continue;
      const header = table.headers[c]!;
      if (isNonMetricHeader(header)) continue;

      const parsed = rows.map(r => parseNumericCell(r[c] ?? ''));
      const valid = parsed.filter((v): v is ParsedNumericValue => v !== null);
      if (valid.length < 2 || valid.length < Math.ceil(rows.length * 0.45)) continue;

      const nums = valid.map(v => v.value);
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      if (max <= 0 && min >= 0) continue;
      if (Math.abs(max - min) < 1e-9) continue; // Constant column adds no visual info

      metrics.push({
         colIndex: c,
         header,
         values: parsed,
         validCount: valid.length,
         min,
         max,
         lowerBetter: isLowerBetterHeader(header),
         sample: valid[0]!,
      });
   }

   if (metrics.length === 0) return null;

   // Keep up to 3 most informative columns for crisp legibility at terminal width
   const selected = metrics.slice(0, 3);
   const labels = rows.map(r =>
      truncateLabel(r[labelCol] || `Row`, selected.length === 3 ? 21 : 25)
   );

   if (rows.length >= 3 && isSequentialLabelColumn(rows.map(r => r[labelCol] || ''))) {
      return buildLineAutoGraphSvg(
         rows,
         rows.map(r => r[labelCol] || ''),
         selected,
         table.headers[labelCol] || 'Trend',
         dark,
         maxWidth
      );
   }

   if (
      rows.length >= 3 &&
      selected.length === 2 &&
      selected[0]!.lowerBetter !== selected[1]!.lowerBetter
   ) {
      const costMetric = selected[0]!.lowerBetter ? selected[0]! : selected[1]!;
      const perfMetric = selected[0]!.lowerBetter ? selected[1]! : selected[0]!;
      return buildScatterParetoAutoGraphSvg(rows, labels, costMetric, perfMetric, dark, maxWidth);
   }

   const palette = getOmpSvgPalette(dark);
   const seriesColors = [palette.c1, palette.c2, palette.c3, palette.c4, palette.c5, palette.c6];

   const width = Math.min(maxWidth, selected.length === 1 ? 760 : 860);
   const padX = 16;
   const labelW = selected.length === 1 ? 210 : selected.length === 2 ? 190 : 176;
   const rowH = 32;
   const headerTop = 26;
   const colHeaderY = 58;
   const dividerY = 67;
   const rowsTop = 76;
   const footerGap = 14;
   const height = rowsTop + rows.length * rowH + footerGap;

   const usableW = width - padX * 2 - labelW;
   const colGap = 18;
   const colW = Math.floor((usableW - colGap * (selected.length - 1)) / selected.length);
   const valueLabelW = 64;
   const barTrackW = Math.max(68, colW - valueLabelW - 8);

   const titleText =
      selected.length === 1
         ? `${table.headers[labelCol] || 'Comparison'} — ${selected[0]!.header}`
         : `${table.headers[labelCol] || 'Comparison'} · ${selected.map(m => truncateLabel(m.header, 22)).join(' · ')}`;

   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>${escapeXml(titleText)}</title>`,
      `  <text x="${padX}" y="${headerTop}" font-size="14.5" font-weight="700" fill="${palette.fg}">${escapeXml(truncateLabel(titleText, 84))}</text>`,
      `  <text x="${padX}" y="${colHeaderY}" font-size="11" font-weight="600" fill="${palette.muted}">${escapeXml(truncateLabel(table.headers[labelCol] || 'ITEM', 24).toUpperCase())}</text>`,
   ];

   // Column headers & scales
   const colSpecs = selected.map((metric, mIdx) => {
      const x = padX + labelW + mIdx * (colW + colGap);
      const useZoom = metric.min > 0 && metric.min / metric.max >= 0.72;
      const span = metric.max - metric.min;
      const baseline = useZoom ? Math.max(0, Math.floor((metric.min - span * 0.25) / 10) * 10) : 0;
      const ceiling = metric.max === baseline ? baseline + 1 : metric.max;
      const color = metric.lowerBetter
         ? palette.success
         : seriesColors[mIdx % seriesColors.length]!;
      const bestVal = metric.lowerBetter ? metric.min : metric.max;

      const headerLabel = useZoom
         ? `${truncateLabel(metric.header, 19)} (${Math.round(baseline)}–${Math.round(ceiling)})`
         : truncateLabel(metric.header, 26);

      parts.push(
         `  <text x="${x}" y="${colHeaderY}" font-size="11" font-weight="600" fill="${palette.muted}">${escapeXml(headerLabel)}</text>`
      );

      return { metric, x, baseline, ceiling, color, bestVal };
   });

   parts.push(
      `  <line x1="${padX}" y1="${dividerY}" x2="${width - padX}" y2="${dividerY}" stroke="${palette.border}" stroke-opacity="0.7" stroke-width="1"/>`
   );

   // Subtle zebra striping + bars
   for (let r = 0; r < rows.length; r++) {
      const y = rowsTop + r * rowH;
      const barY = y + 8;
      const textY = y + 20;

      if (r % 2 === 1) {
         parts.push(
            `  <rect x="${padX - 4}" y="${y + 1}" width="${width - (padX - 4) * 2}" height="${rowH - 2}" rx="5" fill="${palette.fg}" fill-opacity="0.035"/>`
         );
      }

      const isSingleBest =
         selected.length === 1 &&
         colSpecs[0]!.metric.values[r] !== null &&
         Math.abs(colSpecs[0]!.metric.values[r]!.value - colSpecs[0]!.bestVal) < 1e-9;

      parts.push(
         `  <text x="${padX}" y="${textY}" font-size="12.5" font-weight="${isSingleBest ? '700' : '500'}" fill="${isSingleBest ? palette.accent : palette.fg}">${escapeXml(labels[r]!)}</text>`
      );

      for (let mIdx = 0; mIdx < colSpecs.length; mIdx++) {
         const spec = colSpecs[mIdx]!;
         const cell = spec.metric.values[r];
         const trackX = spec.x;
         const valX = trackX + barTrackW + 8;

         parts.push(
            `  <rect x="${trackX}" y="${barY}" width="${barTrackW}" height="14" rx="4" fill="${palette.border}" fill-opacity="0.45"/>`
         );

         if (cell === null) {
            parts.push(
               `  <text x="${valX}" y="${textY}" font-size="11.5" fill="${palette.muted}">—</text>`
            );
            continue;
         }

         const norm = Math.max(
            0.04,
            Math.min(1, (cell.value - spec.baseline) / (spec.ceiling - spec.baseline))
         );
         const barW = Math.max(6, Math.round(norm * barTrackW));
         const isBest = Math.abs(cell.value - spec.bestVal) < 1e-9;
         const barColor =
            selected.length === 1
               ? seriesColors[r % seriesColors.length]!
               : spec.metric.lowerBetter && !isBest && cell.value >= spec.metric.max * 0.85
                 ? palette.error
                 : spec.color;

         parts.push(
            `  <rect x="${trackX}" y="${barY}" width="${barW}" height="14" rx="4" fill="${barColor}" fill-opacity="${isBest ? '1' : '0.86'}"/>`
         );
         parts.push(
            `  <text x="${valX}" y="${textY}" font-size="12" font-weight="${isBest ? '700' : '500'}" fill="${isBest ? barColor : palette.fg}">${escapeXml(formatChartValue(cell.value, cell))}</text>`
         );
      }
   }

   parts.push(`</svg>`);
   return {
      svg: parts.join('\n'),
      width,
      height,
      alt: titleText,
   };
}

// ---- Full Markdown Visual Segment Splitter (for `agy-omp` TSP UI) ----

function isFenceStart(line: string): { marker: string; lang: string } | null {
   const m = /^\s*(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)\s*$/.exec(line);
   if (!m) return null;
   return { marker: m[1]!, lang: (m[2] ?? '').toLowerCase() };
}

function isFenceEnd(line: string, marker: string): boolean {
   const ch = marker[0]!;
   const re = new RegExp(`^\\s*${ch}{${marker.length},}\\s*$`);
   return re.test(line);
}

function hasUpcomingVisualFence(lines: string[], startIdx: number): boolean {
   for (let i = startIdx; i < Math.min(lines.length, startIdx + 6); i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      const f = isFenceStart(trimmed);
      return Boolean(f && f.lang === 'svg');
   }
   return false;
}

/**
 * Splits a markdown reply into interleaved Markdown (`md`), themed SVG (`svg`), and local
 * image embed (`image`) segments for `agy-omp` TSP rendering and HTML export.
 */
export function splitReplyVisualSegments(
   markdown: string,
   opts: ReplyVisualOptions = {}
): ReplyVisualSegment[] {
   const renderSvg = opts.renderSvg !== false;
   const renderMermaid = opts.renderMermaid !== false;
   const renderEmbeds = opts.renderEmbeds !== false;
   const autoGraph: AutoGraphMode = opts.autoGraph ?? 'auto';
   const dark = opts.dark !== false;
   const isLive = Boolean(opts.isLive);
   const maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH;

   if (!markdown) return [];
   if (!renderSvg && !renderMermaid && !renderEmbeds && autoGraph === 'off') {
      return [{ kind: 'md', text: markdown }];
   }

   const lines = markdown.split(/\r?\n/);
   const segments: ReplyVisualSegment[] = [];
   let mdBuf: string[] = [];

   const flushMd = () => {
      const text = mdBuf.join('\n').replace(/^\n+|\n+$/g, '');
      if (text.length > 0) {
         segments.push({ kind: 'md', text });
      }
      mdBuf = [];
   };

   let i = 0;
   while (i < lines.length) {
      const line = lines[i]!;
      const fence = isFenceStart(line);

      if (fence) {
         const start = i;
         i++;
         const body: string[] = [];
         let closed = false;
         while (i < lines.length) {
            if (isFenceEnd(lines[i]!, fence.marker)) {
               closed = true;
               i++;
               break;
            }
            body.push(lines[i]!);
            i++;
         }

         if (renderSvg && fence.lang === 'svg' && closed) {
            const rawSource = body.join('\n');
            const prepared = prepareInlineSvg(rawSource, dark, maxWidth);
            if (prepared) {
               flushMd();
               segments.push({
                  kind: 'svg',
                  ...prepared,
                  source: 'fenced',
                  rawSource,
               });
               continue;
            }
         }

         if (renderMermaid && fence.lang === 'mermaid' && closed) {
            const rawSource = body.join('\n');
            const prepared = renderMermaidToSvg(rawSource, dark, maxWidth);
            if (prepared) {
               flushMd();
               segments.push({
                  kind: 'svg',
                  ...prepared,
                  source: 'mermaid',
                  rawSource,
               });
               continue;
            }
         }

         // Keep original fenced block in markdown (including while still streaming or non-svg)
         for (let k = start; k < i; k++) {
            mdBuf.push(lines[k]!);
         }
         continue;
      }

      // Standalone local image embed `![alt](path)`
      if (renderEmbeds && opts.cwd) {
         const embed = resolveLocalImageEmbed(line, opts.cwd, dark, maxWidth);
         if (embed) {
            flushMd();
            segments.push(embed);
            i++;
            continue;
         }
      }

      // Detect GFM Markdown table for OMP-style autoGraph
      if (
         autoGraph !== 'off' &&
         i + 2 < lines.length &&
         isMarkdownTableLine(line) &&
         isTableSeparatorLine(lines[i + 1]!)
      ) {
         const tableLines: string[] = [line, lines[i + 1]!];
         i += 2;
         while (i < lines.length && isMarkdownTableLine(lines[i]!)) {
            tableLines.push(lines[i]!);
            i++;
         }

         // Always keep the Markdown table itself in the transcript
         for (const tl of tableLines) {
            mdBuf.push(tl);
         }

         // Wait until table is finished (followed by another line or end of completed turn)
         const tableComplete = i < lines.length || !isLive;
         const skipBecauseExplicitSvg = autoGraph === 'auto' && hasUpcomingVisualFence(lines, i);

         if (tableComplete && !skipBecauseExplicitSvg) {
            const parsed = parseMarkdownTable(tableLines);
            if (parsed) {
               const chart = buildAutoGraphSvg(parsed, dark, maxWidth);
               if (chart) {
                  flushMd();
                  segments.push({
                     kind: 'svg',
                     ...chart,
                     source: 'autograph',
                     rawSource: chart.svg,
                  });
               }
            }
         }
         continue;
      }

      mdBuf.push(line);
      i++;
   }

   flushMd();

   if (segments.length === 0) {
      return [{ kind: 'md', text: markdown }];
   }
   return segments;
}

// ---- Streaming ACP Proxy Visual Transformer (for `agy-acp-omp`) ----

export interface AcpVisualTransformerOptions {
   renderSvg?: boolean;
   renderMermaid?: boolean;
   renderEmbeds?: boolean;
   autoGraph?: AutoGraphMode;
   dark?: boolean;
   maxWidth?: number;
   cwd?: string;
   svgFormat?: SvgOutputFormat;
}

/**
 * Stateful streaming transformer for `agy-acp-omp` (`agent_message_chunk` text streams).
 *
 * - Normal text streams line-by-line with minimal latency.
 * - Completed ```` ```svg ```` and ```` ```mermaid ```` fenced blocks are converted into
 *   ACP `image` blocks (`image/svg+xml` or PNG when `svgFormat === "png"` and rasterizer present).
 * - Standalone `![alt](local/path)` lines are embedded as ACP `image` blocks when inside `cwd`.
 * - Completed numeric Markdown tables keep their Markdown text and emit an AutoGraph block underneath.
 */
export class AcpVisualStreamTransformer {
   private renderSvg: boolean;
   private renderMermaid: boolean;
   private renderEmbeds: boolean;
   private autoGraph: AutoGraphMode;
   private dark: boolean;
   private maxWidth: number;
   private cwd?: string;
   private svgFormat: SvgOutputFormat;

   private lineCarry = '';
   private mode: 'normal' | 'other-fence' | 'svg-fence' | 'mermaid-fence' | 'table' = 'normal';
   private fenceMarker = '';
   private fenceOpenLine = '';
   private fenceBody: string[] = [];
   private tableLines: string[] = [];
   private pendingTableChart: PreparedSvg | null = null;
   private pendingBlankLines: string[] = [];

   constructor(opts: AcpVisualTransformerOptions = {}) {
      this.renderSvg = opts.renderSvg !== false;
      this.renderMermaid = opts.renderMermaid !== false;
      this.renderEmbeds = opts.renderEmbeds !== false;
      this.autoGraph = opts.autoGraph ?? 'auto';
      this.dark = opts.dark !== false;
      this.maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH;
      this.cwd = opts.cwd;
      this.svgFormat = opts.svgFormat ?? (process.env.AGY_OMP_SVG_PNG === '1' ? 'png' : 'svg');
   }

   push(chunk: string): AcpContentBlock[] {
      if (!chunk) return [];
      if (
         !this.renderSvg &&
         !this.renderMermaid &&
         !this.renderEmbeds &&
         this.autoGraph === 'off'
      ) {
         return [{ type: 'text', text: chunk }];
      }

      const out: AcpContentBlock[] = [];
      this.lineCarry += chunk;

      let nl = this.lineCarry.indexOf('\n');
      while (nl !== -1) {
         const line = this.lineCarry.slice(0, nl).replace(/\r$/, '');
         this.lineCarry = this.lineCarry.slice(nl + 1);
         this.processLine(line, true, out);
         nl = this.lineCarry.indexOf('\n');
      }

      // Stream plain text partials immediately when clearly not starting a fence, embed, or table
      if (
         this.mode === 'normal' &&
         !this.pendingTableChart &&
         this.lineCarry.length > 0 &&
         !this.couldStartBlock(this.lineCarry)
      ) {
         this.emitText(this.lineCarry, out);
         this.lineCarry = '';
      }

      return out;
   }

   flush(): AcpContentBlock[] {
      const out: AcpContentBlock[] = [];
      if (this.lineCarry.length > 0) {
         const tail = this.lineCarry.replace(/\r$/, '');
         this.lineCarry = '';
         this.processLine(tail, false, out);
      }

      if (this.mode === 'table') {
         this.finishTable(out, true);
      } else if (this.mode === 'svg-fence' || this.mode === 'mermaid-fence') {
         // Unclosed fence: emit raw fallback text so nothing is lost
         this.emitText(`${this.fenceOpenLine}\n${this.fenceBody.join('\n')}`, out);
         this.resetFence();
      } else if (this.mode === 'other-fence') {
         this.resetFence();
      }

      this.flushPendingTableChart(out, false);
      return out;
   }

   private couldStartBlock(partial: string): boolean {
      const trimmed = partial.trimStart();
      if (!trimmed) return true;
      if (trimmed.startsWith('`') || trimmed.startsWith('~')) return true;
      if (this.renderEmbeds && trimmed.startsWith('!')) return true;
      if (this.autoGraph !== 'off' && (trimmed.startsWith('|') || trimmed.includes('|')))
         return true;
      return false;
   }

   private processLine(line: string, hasNewline: boolean, out: AcpContentBlock[]): void {
      const nl = hasNewline ? '\n' : '';

      if (this.mode === 'svg-fence' || this.mode === 'mermaid-fence') {
         if (isFenceEnd(line, this.fenceMarker)) {
            const bodyText = this.fenceBody.join('\n');
            const prepared =
               this.mode === 'svg-fence'
                  ? prepareInlineSvg(bodyText, this.dark, this.maxWidth)
                  : renderMermaidToSvg(bodyText, this.dark, this.maxWidth);
            if (prepared) {
               this.emitImage(prepared, out);
            } else {
               this.emitText(`${this.fenceOpenLine}\n${bodyText}\n${line}${nl}`, out);
            }
            this.resetFence();
         } else {
            this.fenceBody.push(line);
         }
         return;
      }

      if (this.mode === 'other-fence') {
         this.emitText(`${line}${nl}`, out);
         if (isFenceEnd(line, this.fenceMarker)) {
            this.resetFence();
         }
         return;
      }

      if (this.mode === 'table') {
         if (this.tableLines.length === 1) {
            if (isTableSeparatorLine(line)) {
               this.tableLines.push(line);
               this.emitText(`${line}${nl}`, out);
               return;
            }
            this.tableLines = [];
            this.mode = 'normal';
         } else if (isMarkdownTableLine(line)) {
            this.tableLines.push(line);
            this.emitText(`${line}${nl}`, out);
            return;
         } else {
            this.finishTable(out, false);
         }
      }

      // Handle deferred autoGraph chart waiting to see if an explicit ```svg follows
      if (this.pendingTableChart) {
         if (!line.trim()) {
            this.pendingBlankLines.push(`${line}${nl}`);
            return;
         }
         const nextFence = isFenceStart(line);
         const isExplicitSvg = Boolean(nextFence && nextFence.lang === 'svg');
         this.flushPendingTableChart(out, this.autoGraph === 'auto' && isExplicitSvg);
      }

      const fence = isFenceStart(line);
      if (fence) {
         this.fenceMarker = fence.marker;
         this.fenceOpenLine = line;
         this.fenceBody = [];
         if (this.renderSvg && fence.lang === 'svg') {
            this.mode = 'svg-fence';
         } else if (this.renderMermaid && fence.lang === 'mermaid') {
            this.mode = 'mermaid-fence';
         } else {
            this.mode = 'other-fence';
            this.emitText(`${line}${nl}`, out);
         }
         return;
      }

      if (this.renderEmbeds && this.cwd) {
         const embed = resolveLocalImageEmbed(line, this.cwd, this.dark, this.maxWidth);
         if (embed) {
            out.push({
               type: 'image',
               mimeType: embed.mimeType,
               data: embed.dataBase64,
               name: embed.alt,
            });
            return;
         }
      }

      if (this.autoGraph !== 'off' && isMarkdownTableLine(line)) {
         this.mode = 'table';
         this.tableLines = [line];
         this.emitText(`${line}${nl}`, out);
         return;
      }

      this.emitText(`${line}${nl}`, out);
   }

   private finishTable(out: AcpContentBlock[], immediate: boolean): void {
      const parsed = parseMarkdownTable(this.tableLines);
      this.tableLines = [];
      this.mode = 'normal';
      if (!parsed) return;

      const chart = buildAutoGraphSvg(parsed, this.dark, this.maxWidth);
      if (!chart) return;

      if (immediate || this.autoGraph === 'always') {
         this.emitImage(chart, out);
      } else {
         this.pendingTableChart = chart;
         this.pendingBlankLines = [];
      }
   }

   private flushPendingTableChart(out: AcpContentBlock[], suppressChart: boolean): void {
      if (!this.pendingTableChart) return;
      const chart = this.pendingTableChart;
      const blanks = this.pendingBlankLines.join('');
      this.pendingTableChart = null;
      this.pendingBlankLines = [];

      if (!suppressChart) {
         this.emitImage(chart, out);
      }
      if (blanks) {
         this.emitText(blanks, out);
      }
   }

   private resetFence(): void {
      this.mode = 'normal';
      this.fenceMarker = '';
      this.fenceOpenLine = '';
      this.fenceBody = [];
   }

   private emitText(text: string, out: AcpContentBlock[]): void {
      if (!text) return;
      const last = out[out.length - 1];
      if (last && last.type === 'text' && typeof last.text === 'string') {
         last.text += text;
      } else {
         out.push({ type: 'text', text });
      }
   }

   private emitImage(prepared: PreparedSvg, out: AcpContentBlock[]): void {
      out.push(encodeVisualContentBlock(prepared, this.svgFormat));
   }
}
