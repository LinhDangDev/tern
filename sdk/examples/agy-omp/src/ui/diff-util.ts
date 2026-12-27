export interface UnifiedDiffResult {
   text: string;
   added: number;
   removed: number;
}

export interface DiffHunk {
   oldStart: number;
   newStart: number;
   lines: string[];
}

export interface StructuredDiffResult {
   hunks: DiffHunk[];
   added: number;
   removed: number;
}

/**
 * Computes structured diff hunks (`oldStart`, `newStart`, `lines`) for Tern's `diff` node
 * along with `+added / -removed` line counts.
 */
export function buildDiffHunks(
   oldText: string | null | undefined,
   newText: string,
   contextLines = 3
): StructuredDiffResult {
   const oldLines = oldText == null || oldText === '' ? [] : splitLines(oldText);
   const newLines = newText === '' ? [] : splitLines(newText);

   if (oldLines.length === 0 && newLines.length > 0) {
      return {
         hunks: [{ oldStart: 0, newStart: 1, lines: newLines.map(l => `+${l}`) }],
         added: newLines.length,
         removed: 0,
      };
   }

   if (newLines.length === 0 && oldLines.length > 0) {
      return {
         hunks: [{ oldStart: 1, newStart: 0, lines: oldLines.map(l => `-${l}`) }],
         added: 0,
         removed: oldLines.length,
      };
   }

   const edits = computeLineEdits(oldLines, newLines);
   return groupEditsIntoHunks(edits, contextLines);
}

/**
 * Generates a compact unified diff with context hunks from `oldText` and `newText`,
 * plus `+added / -removed` line counts for OMP's tool meta stats and Fold Work summary.
 */
export function buildUnifiedDiff(
   oldText: string | null | undefined,
   newText: string,
   contextLines = 3
): UnifiedDiffResult {
   const { hunks, added, removed } = buildDiffHunks(oldText, newText, contextLines);
   if (hunks.length === 0) {
      return { text: '', added: 0, removed: 0 };
   }

   const text = hunks
      .map(h => {
         const oldCount = h.lines.filter(l => !l.startsWith('+')).length;
         const newCount = h.lines.filter(l => !l.startsWith('-')).length;
         return `@@ -${h.oldStart},${oldCount} +${h.newStart},${newCount} @@\n${h.lines.join('\n')}`;
      })
      .join('\n');

   return { text, added, removed };
}

function groupEditsIntoHunks(edits: LineEdit[], contextLines: number): StructuredDiffResult {
   let added = 0;
   let removed = 0;
   for (const e of edits) {
      if (e.kind === '+') added++;
      else if (e.kind === '-') removed++;
   }

   if (added === 0 && removed === 0) {
      return { hunks: [], added: 0, removed: 0 };
   }

   const hunks: DiffHunk[] = [];
   let i = 0;
   while (i < edits.length) {
      while (i < edits.length && edits[i]!.kind === ' ') i++;
      if (i >= edits.length) break;

      const start = Math.max(0, i - contextLines);
      let end = i;
      let unchangedRun = 0;
      while (end < edits.length) {
         if (edits[end]!.kind === ' ') {
            unchangedRun++;
            if (unchangedRun > contextLines * 2) {
               end -= unchangedRun - contextLines;
               break;
            }
         } else {
            unchangedRun = 0;
         }
         end++;
      }
      end = Math.min(edits.length, end);

      const slice = edits.slice(start, end);
      const oldStart = (slice.find(e => e.oldIdx >= 0)?.oldIdx ?? 0) + 1;
      const newStart = (slice.find(e => e.newIdx >= 0)?.newIdx ?? 0) + 1;
      hunks.push({
         oldStart,
         newStart,
         lines: slice.map(e => `${e.kind}${e.line}`),
      });
      i = end;
   }

   return { hunks, added, removed };
}

interface LineEdit {
   kind: ' ' | '+' | '-';
   line: string;
   oldIdx: number;
   newIdx: number;
}

function splitLines(text: string): string[] {
   const normalized = text.replace(/\r\n/g, '\n');
   const lines = normalized.split('\n');
   if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
   }
   return lines;
}

function computeLineEdits(a: string[], b: string[]): LineEdit[] {
   // Trim common prefix and suffix to keep DP matrix tiny on typical edits
   let prefix = 0;
   const minLen = Math.min(a.length, b.length);
   while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

   let suffix = 0;
   while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
      suffix++;
   }

   const midA = a.slice(prefix, a.length - suffix);
   const midB = b.slice(prefix, b.length - suffix);

   const edits: LineEdit[] = [];
   for (let i = 0; i < prefix; i++) {
      edits.push({ kind: ' ', line: a[i]!, oldIdx: i, newIdx: i });
   }

   // If the changed middle region is very large, avoid O(n*m) memory blowup
   if (midA.length * midB.length > 160_000) {
      for (let i = 0; i < midA.length; i++) {
         edits.push({ kind: '-', line: midA[i]!, oldIdx: prefix + i, newIdx: -1 });
      }
      for (let j = 0; j < midB.length; j++) {
         edits.push({ kind: '+', line: midB[j]!, oldIdx: -1, newIdx: prefix + j });
      }
   } else {
      const n = midA.length;
      const m = midB.length;
      const dp = new Int32Array((n + 1) * (m + 1));
      const stride = m + 1;
      for (let i = n - 1; i >= 0; i--) {
         for (let j = m - 1; j >= 0; j--) {
            if (midA[i] === midB[j]) {
               dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
            } else {
               const d1 = dp[(i + 1) * stride + j]!;
               const d2 = dp[i * stride + (j + 1)]!;
               dp[i * stride + j] = d1 >= d2 ? d1 : d2;
            }
         }
      }

      let i = 0;
      let j = 0;
      while (i < n && j < m) {
         if (midA[i] === midB[j]) {
            edits.push({ kind: ' ', line: midA[i]!, oldIdx: prefix + i, newIdx: prefix + j });
            i++;
            j++;
         } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
            edits.push({ kind: '-', line: midA[i]!, oldIdx: prefix + i, newIdx: -1 });
            i++;
         } else {
            edits.push({ kind: '+', line: midB[j]!, oldIdx: -1, newIdx: prefix + j });
            j++;
         }
      }
      while (i < n) {
         edits.push({ kind: '-', line: midA[i]!, oldIdx: prefix + i, newIdx: -1 });
         i++;
      }
      while (j < m) {
         edits.push({ kind: '+', line: midB[j]!, oldIdx: -1, newIdx: prefix + j });
         j++;
      }
   }

   for (let s = 0; s < suffix; s++) {
      const oi = a.length - suffix + s;
      const ni = b.length - suffix + s;
      edits.push({ kind: ' ', line: a[oi]!, oldIdx: oi, newIdx: ni });
   }

   return edits;
}

export function formatDiffStat(added: number, removed: number): string | null {
   if (added === 0 && removed === 0) return null;
   if (added > 0 && removed > 0) return `+${added} −${removed}`;
   if (added > 0) return `+${added}`;
   return `−${removed}`;
}
