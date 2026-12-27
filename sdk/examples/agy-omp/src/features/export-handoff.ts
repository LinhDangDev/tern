import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AcpPlanEntry } from '../acp/types.ts';
import { escapeXml, splitReplyVisualSegments } from '../ui/svg-charts.ts';
import type { TranscriptItem } from '../ui/transcript.ts';

export interface ExportMeta {
   sessionId?: string | null;
   cwd: string;
   modelLabel: string;
   modeLabel?: string;
   effortLabel?: string | null;
   dark?: boolean;
   planEntries?: AcpPlanEntry[];
}

export interface RecordedProxyTurn {
   prompt: string;
   reply: string;
   at: number;
   durationMs?: number;
}

export function buildExportItemsFromTurns(turns: RecordedProxyTurn[]): TranscriptItem[] {
   const items: TranscriptItem[] = [];
   turns.forEach((t, idx) => {
      items.push({
         id: `p${idx + 1}`,
         kind: 'prompt',
         at: t.at,
         text: t.prompt,
      });
      if (t.reply.trim()) {
         items.push({
            id: `r${idx + 1}`,
            kind: 'reply',
            at: t.at + (t.durationMs ?? 0),
            text: t.reply,
            live: false,
            ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
         });
      }
   });
   return items;
}

function formatTimestampSlug(ts = Date.now()): string {
   const d = new Date(ts);
   const p = (n: number) => String(n).padStart(2, '0');
   return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function renderTranscriptMarkdown(items: TranscriptItem[], meta: ExportMeta): string {
   const lines: string[] = [
      '# Antigravity Session Export',
      '',
      `- **Session**: \`${meta.sessionId ?? 'unknown'}\``,
      `- **Workspace**: \`${meta.cwd}\``,
      `- **Model**: ${meta.modelLabel}${meta.effortLabel ? ` (${meta.effortLabel})` : ''}`,
      `- **Exported**: ${new Date().toISOString()}`,
      '',
      '---',
      '',
   ];

   for (const item of items) {
      if (item.kind === 'prompt') {
         lines.push(`## User`, '', item.text.trim() || '_(image)_', '');
      } else if (item.kind === 'reply') {
         lines.push(`## Assistant`, '', item.text.trim(), '');
      } else if (item.kind === 'tool') {
         lines.push(
            `> **Tool** \`${item.data.name}\` (${item.data.status}): ${item.data.title}`,
            ''
         );
      } else if (item.kind === 'notice') {
         lines.push(`> **${item.severity.toUpperCase()}**: ${item.text}`, '');
      } else if (item.kind === 'agent-notice') {
         lines.push(`> **${item.title}**: ${item.description ?? ''}`, '');
      }
   }

   return lines.join('\n');
}

function renderSimpleHtmlParagraphs(md: string): string {
   const escaped = escapeXml(md);
   return `<pre class="md-text">${escaped}</pre>`;
}

export function renderTranscriptHtml(items: TranscriptItem[], meta: ExportMeta): string {
   const dark = meta.dark !== false;
   const blocks: string[] = [];

   for (const item of items) {
      if (item.kind === 'prompt') {
         blocks.push(
            `<article class="card user"><header>User · ${new Date(item.at).toLocaleTimeString()}</header><div class="body">${renderSimpleHtmlParagraphs(item.text)}</div></article>`
         );
      } else if (item.kind === 'reply') {
         const segs = splitReplyVisualSegments(item.text, {
            renderSvg: true,
            renderMermaid: true,
            renderEmbeds: true,
            autoGraph: 'auto',
            dark,
            cwd: meta.cwd,
         });
         const inner = segs
            .map(seg => {
               if (seg.kind === 'svg') {
                  const dataBase64 = Buffer.from(seg.svg, 'utf8').toString('base64');
                  return `<figure class="svg-wrap"><div class="svg-tag">${escapeXml(seg.source.toUpperCase())} · ${escapeXml(seg.alt)}</div><img src="data:image/svg+xml;base64,${dataBase64}" alt="${escapeXml(seg.alt)}" style="max-width:100%;height:auto"/></figure>`;
               }
               if (seg.kind === 'image') {
                  return `<figure class="svg-wrap"><img src="data:${seg.mimeType};base64,${seg.dataBase64}" alt="${escapeXml(seg.alt)}" style="max-width:100%;height:auto"/></figure>`;
               }
               return renderSimpleHtmlParagraphs(seg.text);
            })
            .join('\n');
         const dur =
            item.durationMs !== undefined ? ` · ${(item.durationMs / 1000).toFixed(1)}s` : '';
         blocks.push(
            `<article class="card assistant"><header>Assistant${dur}</header><div class="body">${inner}</div></article>`
         );
      } else if (item.kind === 'thought') {
         blocks.push(
            `<details class="thought"><summary>Thought</summary><pre class="md-text">${escapeXml(item.data.text)}</pre></details>`
         );
      } else if (item.kind === 'tool') {
         blocks.push(
            `<details class="tool"><summary>${escapeXml(item.data.name)} · ${escapeXml(item.data.title)} (${escapeXml(item.data.status)})</summary></details>`
         );
      } else if (item.kind === 'notice' || item.kind === 'agent-notice') {
         const txt =
            item.kind === 'notice' ? item.text : `${item.title}: ${item.description ?? ''}`;
         blocks.push(`<div class="notice">${escapeXml(txt)}</div>`);
      }
   }

   return `<!doctype html>
<html lang="en" data-theme="${dark ? 'dark' : 'light'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Antigravity Session Export</title>
<style>
  :root[data-theme="dark"] { --bg:#0d1117; --surface:#161b22; --fg:#e6edf3; --muted:#8b949e; --border:#30363d; --accent:#38bdf8; }
  :root[data-theme="light"] { --bg:#f8fafc; --surface:#ffffff; --fg:#0f172a; --muted:#64748b; --border:#cbd5e1; --accent:#0284c7; }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg); font-family:system-ui,-apple-system,Segoe UI,sans-serif; line-height:1.55; }
  .wrap { max-width:960px; margin:0 auto; display:flex; flex-direction:column; gap:14px; }
  .top { display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border); padding-bottom:12px; }
  .meta { font-size:13px; color:var(--muted); }
  button { background:var(--surface); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:6px 12px; cursor:pointer; }
  .card { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }
  .card header { font-size:12px; font-weight:700; color:var(--muted); margin-bottom:8px; text-transform:uppercase; letter-spacing:.04em; }
  .md-text { margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  .svg-wrap { margin:12px 0; padding:12px; border:1px solid var(--border); border-radius:10px; background:rgba(128,128,128,0.04); overflow-x:auto; }
  .svg-tag { font-size:11px; color:var(--muted); margin-bottom:6px; font-weight:600; }
  details { border:1px solid var(--border); border-radius:8px; padding:8px 12px; color:var(--muted); font-size:13px; }
  .notice { font-size:12.5px; color:var(--muted); padding:6px 10px; border-left:2px solid var(--border); }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h2 style="margin:0">Antigravity Transcript Export</h2>
      <div class="meta">${escapeXml(meta.modelLabel)} · ${escapeXml(meta.cwd)} · Session ${escapeXml(meta.sessionId ?? 'local')}</div>
    </div>
    <button onclick="document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'">Toggle Theme</button>
  </div>
  ${blocks.join('\n')}
</div>
</body>
</html>`;
}

export async function exportTranscript(
   items: TranscriptItem[],
   meta: ExportMeta,
   format: 'html' | 'md' = 'html',
   outDir?: string
): Promise<{ path: string; bytes: number }> {
   const dir = outDir ?? join(meta.cwd, '.agy-omp', 'exports');
   mkdirSync(dir, { recursive: true });
   const ext = format === 'md' ? 'md' : 'html';
   const filePath = join(dir, `session-${formatTimestampSlug()}.${ext}`);
   const content =
      format === 'md' ? renderTranscriptMarkdown(items, meta) : renderTranscriptHtml(items, meta);
   writeFileSync(filePath, content, 'utf8');
   return { path: filePath, bytes: Buffer.byteLength(content, 'utf8') };
}

/**
 * Generates a concise session handoff Markdown summary (OMP `/handoff` parity) for
 * continuing cleanly in a fresh session with low token overhead.
 */
export function buildHandoffMarkdown(items: TranscriptItem[], meta: ExportMeta): string {
   const prompts = items.filter(
      (it): it is Extract<TranscriptItem, { kind: 'prompt' }> => it.kind === 'prompt'
   );
   const replies = items.filter(
      (it): it is Extract<TranscriptItem, { kind: 'reply' }> => it.kind === 'reply'
   );

   const touchedFiles = new Set<string>();
   for (const it of items) {
      if (it.kind !== 'tool') continue;
      for (const loc of it.data.locations) {
         if (loc.path) touchedFiles.add(loc.path);
      }
      for (const part of it.data.content) {
         if (part.type === 'diff' && part.path) touchedFiles.add(part.path);
      }
   }

   const lines: string[] = [
      '### Session Handoff Summary',
      '',
      `- **Workspace**: \`${meta.cwd}\``,
      `- **Model**: ${meta.modelLabel}${meta.effortLabel ? ` (${meta.effortLabel})` : ''}`,
      `- **Turns**: ${prompts.length}`,
      '',
      '#### User Objectives',
   ];

   if (prompts.length === 0) {
      lines.push('- _(No user prompts yet)_');
   } else {
      const sample = prompts.length <= 4 ? prompts : [prompts[0]!, ...prompts.slice(-3)];
      for (const p of sample) {
         const compact = p.text.replace(/\s+/g, ' ').trim().slice(0, 180);
         lines.push(`- ${compact}`);
      }
   }

   if (touchedFiles.size > 0) {
      lines.push('', '#### Files Touched');
      for (const f of [...touchedFiles].slice(0, 20)) {
         lines.push(`- \`${f}\``);
      }
   }

   const planEntries = meta.planEntries ?? [];
   if (planEntries.length > 0) {
      lines.push('', '#### Plan / Checklist State');
      for (const e of planEntries) {
         const mark = e.status === 'completed' ? 'x' : e.status === 'in_progress' ? '~' : ' ';
         lines.push(`- [${mark}] ${e.content}`);
      }
   }

   const lastReply = replies[replies.length - 1];
   if (lastReply?.text.trim()) {
      const tail = lastReply.text.trim().slice(0, 600);
      lines.push('', '#### Latest Status / Assistant Output', '', tail);
   }

   lines.push(
      '',
      '_Tip: Paste this handoff into `/new` or run `/copy` to put it on your clipboard._'
   );
   return lines.join('\n');
}
