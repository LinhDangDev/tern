import { escapeXml, getOmpSvgPalette, type PreparedSvg } from './svg-charts.ts';

type FlowDirection = 'TD' | 'LR' | 'RL' | 'BT';
type FlowShape = 'rect' | 'round' | 'diamond' | 'circle';

interface FlowNode {
   id: string;
   label: string;
   shape: FlowShape;
}

interface FlowEdge {
   from: string;
   to: string;
   label?: string;
   dashed?: boolean;
   thick?: boolean;
}

function stripQuotes(s: string): string {
   const t = s.trim();
   if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
   }
   return t;
}

function parseNodeToken(raw: string): FlowNode | null {
   const t = raw.trim();
   if (
      !t ||
      t === 'end' ||
      t.startsWith('subgraph') ||
      t.startsWith('classDef') ||
      t.startsWith('style')
   ) {
      return null;
   }

   let m = /^([A-Za-z0-9_.-]+)\(\(([\s\S]+)\)\)$/.exec(t);
   if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: 'circle' };

   m = /^([A-Za-z0-9_.-]+)\{([\s\S]+)\}$/.exec(t);
   if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: 'diamond' };

   m = /^([A-Za-z0-9_.-]+)\(\[([\s\S]+)\]\)$/.exec(t);
   if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: 'round' };

   m = /^([A-Za-z0-9_.-]+)\(([\s\S]+)\)$/.exec(t);
   if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: 'round' };

   m = /^([A-Za-z0-9_.-]+)\[([\s\S]+)\]$/.exec(t);
   if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: 'rect' };

   m = /^([A-Za-z0-9_.-]+)$/.exec(t);
   if (m) return { id: m[1]!, label: m[1]!, shape: 'rect' };

   return null;
}

function splitEdgeChain(
   line: string
): Array<{ from: string; to: string; label?: string; dashed?: boolean; thick?: boolean }> | null {
   // Support: A --> B, A -->|lbl| B, A -.-> B, A ==> B, A -- lbl --> B, chained A --> B --> C
   const edgeRe = /\s*(-\.->|-\.-|==>|--\s*([^->\n]+?)\s*-->|-->|---)\s*(?:\|([^|\n]+)\|)?\s*/g;
   const parts: Array<{ token: string }> = [];
   const connectors: Array<{ label?: string; dashed?: boolean; thick?: boolean }> = [];

   let lastIdx = 0;
   let m: RegExpExecArray | null;
   while ((m = edgeRe.exec(line)) !== null) {
      if (m.index === lastIdx && parts.length === 0) return null;
      parts.push({ token: line.slice(lastIdx, m.index).trim() });
      const rawOp = m[1]!;
      const inlineLabel = m[2]?.trim() || m[3]?.trim();
      connectors.push({
         ...(inlineLabel ? { label: stripQuotes(inlineLabel) } : {}),
         dashed: rawOp.includes('.'),
         thick: rawOp.includes('='),
      });
      lastIdx = m.index + m[0].length;
   }
   if (connectors.length === 0) return null;
   const tail = line.slice(lastIdx).trim();
   if (!tail) return null;
   parts.push({ token: tail });

   const out: Array<{
      from: string;
      to: string;
      label?: string;
      dashed?: boolean;
      thick?: boolean;
   }> = [];
   for (let i = 0; i < connectors.length; i++) {
      const from = parts[i]!.token;
      const to = parts[i + 1]!.token;
      if (!from || !to) return null;
      out.push({ from, to, ...connectors[i]! });
   }
   return out;
}

function renderFlowchart(lines: string[], dark: boolean, maxWidth: number): PreparedSvg | null {
   const headerMatch = /^(?:flowchart|graph)\s*(TD|TB|LR|RL|BT)?/i.exec(lines[0]!.trim());
   if (!headerMatch) return null;
   const rawDir = (headerMatch[1] ?? 'TD').toUpperCase();
   const dir: FlowDirection = rawDir === 'TB' ? 'TD' : (rawDir as FlowDirection);

   const nodes = new Map<string, FlowNode>();
   const edges: FlowEdge[] = [];

   const upsertNode = (tok: string): string | null => {
      const parsed = parseNodeToken(tok);
      if (!parsed) return null;
      const existing = nodes.get(parsed.id);
      if (!existing) {
         nodes.set(parsed.id, parsed);
      } else if (parsed.label !== parsed.id && existing.label === existing.id) {
         existing.label = parsed.label;
         existing.shape = parsed.shape;
      }
      return parsed.id;
   };

   for (let i = 1; i < lines.length; i++) {
      const raw = lines[i]!.replace(/%%.*$/, '').trim();
      if (
         !raw ||
         raw.startsWith('subgraph') ||
         raw === 'end' ||
         raw.startsWith('classDef') ||
         raw.startsWith('style') ||
         raw.startsWith('linkStyle') ||
         raw.startsWith('direction ')
      ) {
         continue;
      }
      // Split semicolon statements on same line
      for (const stmt of raw
         .split(';')
         .map(s => s.trim())
         .filter(Boolean)) {
         const chain = splitEdgeChain(stmt);
         if (chain) {
            for (const seg of chain) {
               const fromId = upsertNode(seg.from);
               const toId = upsertNode(seg.to);
               if (fromId && toId) {
                  edges.push({
                     from: fromId,
                     to: toId,
                     ...(seg.label ? { label: seg.label } : {}),
                     ...(seg.dashed ? { dashed: true } : {}),
                     ...(seg.thick ? { thick: true } : {}),
                  });
               }
            }
         } else {
            upsertNode(stmt);
         }
      }
   }

   if (nodes.size === 0) return null;

   // Assign ranks via topological/BFS relaxation (cycle-safe)
   const rank = new Map<string, number>();
   const inDegree = new Map<string, number>();
   for (const id of nodes.keys()) {
      rank.set(id, 0);
      inDegree.set(id, 0);
   }
   for (const e of edges) {
      if (e.from !== e.to) {
         inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
      }
   }

   const queue: string[] = [];
   for (const [id, deg] of inDegree) {
      if (deg === 0) queue.push(id);
   }
   if (queue.length === 0) {
      queue.push([...nodes.keys()][0]!);
   }

   const maxRankCap = Math.max(1, nodes.size);
   let steps = 0;
   while (queue.length > 0 && steps < nodes.size * nodes.size + 16) {
      steps++;
      const u = queue.shift()!;
      const ru = rank.get(u) ?? 0;
      for (const e of edges) {
         if (e.from !== u || e.to === u) continue;
         const nextR = Math.min(maxRankCap, ru + 1);
         if ((rank.get(e.to) ?? 0) < nextR) {
            rank.set(e.to, nextR);
            queue.push(e.to);
         }
      }
   }

   const layers = new Map<number, FlowNode[]>();
   for (const node of nodes.values()) {
      const r = rank.get(node.id) ?? 0;
      const arr = layers.get(r) ?? [];
      arr.push(node);
      layers.set(r, arr);
   }

   const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
   if (dir === 'RL' || dir === 'BT') {
      sortedRanks.reverse();
   }

   const isHorizontal = dir === 'LR' || dir === 'RL';
   const palette = getOmpSvgPalette(dark);
   const series = [palette.c1, palette.c2, palette.c3, palette.c4, palette.c5, palette.c6];

   const boxW = 148;
   const boxH = 44;
   const gapMain = isHorizontal ? 62 : 52;
   const gapCross = isHorizontal ? 26 : 30;
   const pad = 26;

   const maxLayerLen = Math.max(...sortedRanks.map(r => layers.get(r)!.length));
   const rawW = isHorizontal
      ? pad * 2 + sortedRanks.length * boxW + Math.max(0, sortedRanks.length - 1) * gapMain
      : pad * 2 + maxLayerLen * boxW + Math.max(0, maxLayerLen - 1) * gapCross;
   const rawH = isHorizontal
      ? pad * 2 + maxLayerLen * boxH + Math.max(0, maxLayerLen - 1) * gapCross
      : pad * 2 + sortedRanks.length * boxH + Math.max(0, sortedRanks.length - 1) * gapMain;

   const width = Math.max(360, rawW);
   const height = Math.max(160, rawH);

   const pos = new Map<string, { x: number; y: number; w: number; h: number; color: string }>();
   sortedRanks.forEach((rVal, rIdx) => {
      const layerNodes = layers.get(rVal)!;
      const layerSpan = isHorizontal
         ? layerNodes.length * boxH + (layerNodes.length - 1) * gapCross
         : layerNodes.length * boxW + (layerNodes.length - 1) * gapCross;

      layerNodes.forEach((node, idx) => {
         const x = isHorizontal
            ? pad + rIdx * (boxW + gapMain)
            : (width - layerSpan) / 2 + idx * (boxW + gapCross);
         const y = isHorizontal
            ? (height - layerSpan) / 2 + idx * (boxH + gapCross)
            : pad + rIdx * (boxH + gapMain);
         const w = Math.min(boxW, Math.max(108, node.label.length * 7.8 + 28));
         pos.set(node.id, {
            x: x + (boxW - w) / 2,
            y,
            w,
            h: boxH,
            color: series[(rIdx + idx) % series.length]!,
         });
      });
   });

   const viewBox = `0 0 ${Math.round(width)} ${Math.round(height)}`;
   const scale = width > maxWidth ? maxWidth / width : 1;
   const outW = Math.round(width * scale);
   const outH = Math.round(height * scale);

   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${outW}" height="${outH}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>Mermaid Flowchart</title>`,
      `  <defs>`,
      `    <marker id="mm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${palette.muted}"/>`,
      `    </marker>`,
      `  </defs>`,
   ];

   // Draw edges first
   for (const e of edges) {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) continue;

      let x1: number;
      let y1: number;
      let x2: number;
      let y2: number;
      if (e.from === e.to) {
         x1 = a.x + a.w;
         y1 = a.y + 10;
         x2 = a.x + a.w;
         y2 = a.y + a.h - 10;
         parts.push(
            `  <path d="M ${x1} ${y1} C ${x1 + 36} ${y1 - 12}, ${x2 + 36} ${y2 + 12}, ${x2} ${y2}" fill="none" stroke="${palette.muted}" stroke-width="${e.thick ? '2.4' : '1.5'}"${e.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#mm-arrow)"/>`
         );
         continue;
      }

      if (isHorizontal) {
         const goRight = a.x <= b.x;
         x1 = goRight ? a.x + a.w : a.x;
         y1 = a.y + a.h / 2;
         x2 = goRight ? b.x : b.x + b.w;
         y2 = b.y + b.h / 2;
         const mx = (x1 + x2) / 2;
         parts.push(
            `  <path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="${palette.muted}" stroke-width="${e.thick ? '2.4' : '1.5'}"${e.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#mm-arrow)"/>`
         );
      } else {
         const goDown = a.y <= b.y;
         x1 = a.x + a.w / 2;
         y1 = goDown ? a.y + a.h : a.y;
         x2 = b.x + b.w / 2;
         y2 = goDown ? b.y : b.y + b.h;
         const my = (y1 + y2) / 2;
         parts.push(
            `  <path d="M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}" fill="none" stroke="${palette.muted}" stroke-width="${e.thick ? '2.4' : '1.5'}"${e.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#mm-arrow)"/>`
         );
      }

      if (e.label) {
         const lx = (x1 + x2) / 2;
         const ly = (y1 + y2) / 2;
         const lw = Math.min(130, e.label.length * 6.8 + 14);
         parts.push(
            `  <rect x="${lx - lw / 2}" y="${ly - 10}" width="${lw}" height="18" rx="5" fill="${palette.surface}" stroke="${palette.border}" stroke-width="0.8"/>`,
            `  <text x="${lx}" y="${ly + 3}" font-size="11" text-anchor="middle" fill="${palette.fg}">${escapeXml(e.label.slice(0, 20))}</text>`
         );
      }
   }

   // Draw nodes
   for (const node of nodes.values()) {
      const p = pos.get(node.id)!;
      const cx = p.x + p.w / 2;
      const cy = p.y + p.h / 2;
      const label = node.label.length > 22 ? `${node.label.slice(0, 21)}…` : node.label;

      if (node.shape === 'diamond') {
         const hw = p.w / 2 + 6;
         const hh = p.h / 2 + 4;
         parts.push(
            `  <polygon points="${cx},${cy - hh} ${cx + hw},${cy} ${cx},${cy + hh} ${cx - hw},${cy}" fill="${p.color}" fill-opacity="0.16" stroke="${p.color}" stroke-width="1.6"/>`
         );
      } else if (node.shape === 'circle') {
         const rx = p.w / 2;
         const ry = p.h / 2 + 2;
         parts.push(
            `  <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${p.color}" fill-opacity="0.16" stroke="${p.color}" stroke-width="1.6"/>`
         );
      } else {
         const rx = node.shape === 'round' ? 18 : 8;
         parts.push(
            `  <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="${rx}" fill="${p.color}" fill-opacity="0.16" stroke="${p.color}" stroke-width="1.6"/>`
         );
      }

      parts.push(
         `  <text x="${cx}" y="${cy + 4}" font-size="12.5" font-weight="600" text-anchor="middle" fill="${palette.fg}">${escapeXml(label)}</text>`
      );
   }

   parts.push(`</svg>`);
   return { svg: parts.join('\n'), width: outW, height: outH, alt: 'Mermaid Flowchart' };
}

function renderSequenceDiagram(
   lines: string[],
   dark: boolean,
   maxWidth: number
): PreparedSvg | null {
   const participants: Array<{ id: string; label: string }> = [];
   const pIndex = new Map<string, number>();
   const messages: Array<{ from: number; to: number; label: string; dashed: boolean }> = [];

   const ensureParticipant = (rawId: string, alias?: string): number => {
      const id = rawId.trim();
      const existing = pIndex.get(id);
      if (existing !== undefined) return existing;
      const idx = participants.length;
      participants.push({ id, label: alias ? stripQuotes(alias) : id });
      pIndex.set(id, idx);
      return idx;
   };

   for (let i = 1; i < lines.length; i++) {
      const raw = lines[i]!.replace(/%%.*$/, '').trim();
      if (!raw) continue;

      const pDecl = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(raw);
      if (pDecl) {
         ensureParticipant(pDecl[1]!, pDecl[2]);
         continue;
      }

      const msgMatch =
         /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw);
      if (msgMatch) {
         const from = ensureParticipant(msgMatch[1]!);
         const to = ensureParticipant(msgMatch[3]!);
         const dashed = msgMatch[2]!.startsWith('--');
         messages.push({ from, to, label: msgMatch[4]!.trim(), dashed });
      }
   }

   if (participants.length < 2 || messages.length === 0) return null;

   const palette = getOmpSvgPalette(dark);
   const series = [palette.c1, palette.c2, palette.c3, palette.c4, palette.c5, palette.c6];
   const padX = 28;
   const colSpan = Math.min(
      200,
      Math.max(135, Math.floor((maxWidth - padX * 2) / participants.length))
   );
   const boxW = Math.min(130, colSpan - 18);
   const boxH = 34;
   const topY = 22;
   const msgStartY = 82;
   const rowH = 40;
   const width = Math.max(420, padX * 2 + (participants.length - 1) * colSpan + boxW);
   const height = msgStartY + messages.length * rowH + 34;

   const centers = participants.map((_, idx) => padX + boxW / 2 + idx * colSpan);
   const scale = width > maxWidth ? maxWidth / width : 1;
   const outW = Math.round(width * scale);
   const outH = Math.round(height * scale);

   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${outW}" height="${outH}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>Mermaid Sequence Diagram</title>`,
      `  <defs>`,
      `    <marker id="seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${palette.accent}"/>`,
      `    </marker>`,
      `  </defs>`,
   ];

   // Lifelines + participant headers
   participants.forEach((p, idx) => {
      const cx = centers[idx]!;
      const color = series[idx % series.length]!;
      parts.push(
         `  <line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${height - 18}" stroke="${palette.border}" stroke-dasharray="4 4" stroke-width="1.2"/>`,
         `  <rect x="${cx - boxW / 2}" y="${topY}" width="${boxW}" height="${boxH}" rx="7" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="1.5"/>`,
         `  <text x="${cx}" y="${topY + 21}" font-size="12.5" font-weight="600" text-anchor="middle" fill="${palette.fg}">${escapeXml(p.label.slice(0, 18))}</text>`
      );
   });

   // Messages
   messages.forEach((m, idx) => {
      const y = msgStartY + idx * rowH;
      const x1 = centers[m.from]!;
      const x2 = centers[m.to]!;
      const color = m.dashed ? palette.muted : palette.accent;

      if (m.from === m.to) {
         parts.push(
            `  <path d="M ${x1} ${y - 6} H ${x1 + 36} V ${y + 12} H ${x1 + 4}" fill="none" stroke="${color}" stroke-width="1.5"${m.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#seq-arrow)"/>`,
            `  <text x="${x1 + 42}" y="${y + 6}" font-size="11.5" fill="${palette.fg}">${escapeXml(m.label.slice(0, 28))}</text>`
         );
      } else {
         const mx = (x1 + x2) / 2;
         parts.push(
            `  <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.6"${m.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#seq-arrow)"/>`,
            `  <text x="${mx}" y="${y - 7}" font-size="11.5" text-anchor="middle" fill="${palette.fg}">${escapeXml(m.label.slice(0, 38))}</text>`
         );
      }
   });

   parts.push(`</svg>`);
   return { svg: parts.join('\n'), width: outW, height: outH, alt: 'Mermaid Sequence Diagram' };
}

function renderStateDiagram(lines: string[], dark: boolean, maxWidth: number): PreparedSvg | null {
   // Rewrite stateDiagram syntax into flowchart IR cleanly
   const rewritten: string[] = ['flowchart TD'];
   let edgeCount = 0;

   for (let i = 1; i < lines.length; i++) {
      const raw = lines[i]!.replace(/%%.*$/, '').trim();
      if (!raw || raw.startsWith('direction ')) continue;

      const trans =
         /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(raw);
      if (trans) {
         edgeCount++;
         const from = trans[1] === '[*]' ? '__start__((Start))' : `${trans[1]}(${trans[1]})`;
         const to = trans[2] === '[*]' ? '__end__((End))' : `${trans[2]}(${trans[2]})`;
         const label = trans[3]?.trim();
         rewritten.push(label ? `${from} -->|${label}| ${to}` : `${from} --> ${to}`);
         continue;
      }

      const stateDesc = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(raw);
      if (stateDesc) {
         rewritten.push(`${stateDesc[2]}(${stateDesc[1]})`);
      }
   }

   if (edgeCount === 0) return null;
   const flow = renderFlowchart(rewritten, dark, maxWidth);
   return flow ? { ...flow, alt: 'Mermaid State Diagram' } : null;
}

function parseNumberList(raw: string): number[] {
   return raw
      .split(',')
      .map(s => Number(s.trim()))
      .filter(n => Number.isFinite(n));
}

function parseQuotedList(raw: string): string[] {
   return raw
      .split(',')
      .map(s => stripQuotes(s))
      .filter(Boolean);
}

function renderXyChart(lines: string[], dark: boolean, maxWidth: number): PreparedSvg | null {
   let title = 'XY Chart';
   let xLabels: string[] = [];
   const bars: number[][] = [];
   const linesSeries: number[][] = [];

   for (let i = 1; i < lines.length; i++) {
      const raw = lines[i]!.trim();
      if (!raw) continue;
      const tMatch = /^title\s+(.+)$/i.exec(raw);
      if (tMatch) {
         title = stripQuotes(tMatch[1]!);
         continue;
      }
      const xMatch = /^x-axis\s+\[([^\]]+)\]/i.exec(raw);
      if (xMatch) {
         xLabels = parseQuotedList(xMatch[1]!);
         continue;
      }
      const bMatch = /^bar\s+\[([^\]]+)\]/i.exec(raw);
      if (bMatch) {
         bars.push(parseNumberList(bMatch[1]!));
         continue;
      }
      const lMatch = /^line\s+\[([^\]]+)\]/i.exec(raw);
      if (lMatch) {
         linesSeries.push(parseNumberList(lMatch[1]!));
      }
   }

   const allVals = [...bars.flat(), ...linesSeries.flat()];
   if (allVals.length < 2) return null;
   const count = Math.max(
      xLabels.length,
      ...bars.map(b => b.length),
      ...linesSeries.map(l => l.length)
   );
   if (count < 2) return null;
   if (xLabels.length === 0) {
      xLabels = Array.from({ length: count }, (_, idx) => String(idx + 1));
   }

   const palette = getOmpSvgPalette(dark);
   const series = [palette.c1, palette.c2, palette.c3, palette.c4];
   const width = Math.min(maxWidth, 760);
   const height = 280;
   const padL = 56;
   const padR = 24;
   const padT = 46;
   const padB = 46;
   const plotW = width - padL - padR;
   const plotH = height - padT - padB;

   const maxV = Math.max(...allVals, 1);
   const minV = Math.min(0, ...allVals);
   const span = maxV - minV || 1;
   const yFor = (v: number) => padT + plotH - ((v - minV) / span) * plotH;
   const zeroY = yFor(0);

   const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, sans-serif">`,
      `  <title>${escapeXml(title)}</title>`,
      `  <text x="${padL}" y="26" font-size="14.5" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
   ];

   // Gridlines
   for (let g = 0; g <= 4; g++) {
      const val = minV + (span * g) / 4;
      const gy = yFor(val);
      parts.push(
         `  <line x1="${padL}" y1="${gy.toFixed(1)}" x2="${width - padR}" y2="${gy.toFixed(1)}" stroke="${palette.border}" stroke-dasharray="3 4"/>`,
         `  <text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${palette.muted}">${Math.round(val)}</text>`
      );
   }

   const slotW = plotW / count;
   xLabels.slice(0, count).forEach((lbl, idx) => {
      const cx = padL + slotW * (idx + 0.5);
      parts.push(
         `  <text x="${cx.toFixed(1)}" y="${height - 18}" font-size="11" text-anchor="middle" fill="${palette.muted}">${escapeXml(lbl.slice(0, 12))}</text>`
      );
   });

   // Bars
   bars.forEach((bArr, bIdx) => {
      const color = series[bIdx % series.length]!;
      const bw = Math.min(36, Math.max(10, (slotW * 0.65) / bars.length));
      bArr.forEach((v, idx) => {
         const cx = padL + slotW * (idx + 0.5);
         const x = cx - (bars.length * bw) / 2 + bIdx * bw;
         const y = Math.min(yFor(v), zeroY);
         const bh = Math.max(2, Math.abs(yFor(v) - zeroY));
         parts.push(
            `  <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" fill="${color}" fill-opacity="0.88"/>`
         );
      });
   });

   // Lines
   linesSeries.forEach((lArr, lIdx) => {
      const color = series[(bars.length + lIdx) % series.length]!;
      const pts = lArr.map(
         (v, idx) => `${(padL + slotW * (idx + 0.5)).toFixed(1)},${yFor(v).toFixed(1)}`
      );
      parts.push(
         `  <polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="2.4"/>`
      );
      lArr.forEach((v, idx) => {
         const cx = padL + slotW * (idx + 0.5);
         const cy = yFor(v);
         parts.push(
            `  <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="${color}"/>`
         );
      });
   });

   parts.push(`</svg>`);
   return { svg: parts.join('\n'), width, height, alt: title };
}

/**
 * Pure-TS Mermaid -> OMP-themed SVG renderer supporting flowcharts/graphs,
 * sequence diagrams, state diagrams, and xychart-beta. Returns `null` for
 * unsupported diagram types so callers preserve the raw Mermaid block.
 */
export function renderMermaidToSvg(
   source: string,
   dark = true,
   maxWidth = 860
): PreparedSvg | null {
   const lines = source
      .split(/\r?\n/)
      .map(l => l.trimEnd())
      .filter((l, idx) => !(idx === 0 && !l.trim()));

   while (lines.length > 0 && (!lines[0]!.trim() || lines[0]!.trim().startsWith('%%'))) {
      lines.shift();
   }
   if (lines.length === 0) return null;

   const first = lines[0]!.trim().toLowerCase();
   if (first.startsWith('flowchart') || first.startsWith('graph')) {
      return renderFlowchart(lines, dark, maxWidth);
   }
   if (first.startsWith('sequencediagram')) {
      return renderSequenceDiagram(lines, dark, maxWidth);
   }
   if (first.startsWith('statediagram')) {
      return renderStateDiagram(lines, dark, maxWidth);
   }
   if (first.startsWith('xychart-beta') || first.startsWith('xychart')) {
      return renderXyChart(lines, dark, maxWidth);
   }
   return null;
}
