import { describe, expect, test } from 'bun:test';
import { buildDiffHunks, buildUnifiedDiff, formatDiffStat } from '../src/ui/diff-util.ts';

describe('diff-util', () => {
   test('computes unified diff and +N/-M stats', () => {
      const oldText = 'line1\nline2\nline3\n';
      const newText = 'line1\nline2-edited\nline3\nline4\n';
      const res = buildUnifiedDiff(oldText, newText);
      expect(res.added).toBe(2);
      expect(res.removed).toBe(1);
      expect(res.text).toContain('-line2');
      expect(res.text).toContain('+line2-edited');
      expect(res.text).toContain('+line4');
      expect(formatDiffStat(res.added, res.removed)).toBe('+2 −1');
   });

   test('handles brand new files cleanly', () => {
      const res = buildUnifiedDiff(null, 'a\nb\n');
      expect(res.added).toBe(2);
      expect(res.removed).toBe(0);
      expect(res.text).toContain('@@ -0,0 +1,2 @@');
   });

   test('builds structured diff hunks for Tern diff nodes', () => {
      const res = buildDiffHunks('a\nb\nc\n', 'a\nb2\nc\n');
      expect(res.added).toBe(1);
      expect(res.removed).toBe(1);
      expect(res.hunks).toHaveLength(1);
      expect(res.hunks[0]?.oldStart).toBe(1);
      expect(res.hunks[0]?.newStart).toBe(1);
      expect(res.hunks[0]?.lines).toEqual([' a', '-b', '+b2', ' c']);
   });
});
