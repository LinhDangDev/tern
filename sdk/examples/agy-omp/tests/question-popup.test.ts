import { describe, expect, test } from 'bun:test';
import { buildLayerRegion } from '../src/ui/overlays.ts';
import {
   applyQuestionOptionAction,
   commitCustomQuestionAnswer,
   createQuestionPopupState,
   expandQuickPickCommand,
   extractInteractiveQuestions,
   formatQuestionAnswers,
} from '../src/ui/question-popup.ts';

describe('OMP / Claude-style Interactive Question Popup', () => {
   test('parses multi-question Vietnamese EVN options matching Antigravity output', () => {
      const reply = [
         'Bạn muốn mỗi Org hỗ trợ các kiểu tính tiền điện Việt Nam nào?',
         '• [1] (Recommended) Đầy đủ 3 biểu giá EVN (1 giá cố định + 3 khung giờ TOU + Bậc thang 6 bậc) & VAT tùy chỉnh',
         '• [2] Gọn: Chỉ 1 giá cố định (Chiếu sáng/Tự nhập) + 3 khung giờ TOU (Sản xuất/Kinh doanh) & VAT',
         '',
         'Bạn muốn chế độ điện 1 pha / 3 pha áp dụng vào công thức tính điện năng như thế nào?',
         '• [1] (Recommended) Ưu tiên P thực đo, fallback công thức 1 pha / 3 pha từ U·I·cosφ + tùy chọn hệ số đại diện 3 pha khi cần',
         '• [2] Chỉ dùng P thực đo + fallback U·I·cosφ theo chế độ 1 pha / 3 pha (không có hệ số nhân thủ công)',
      ].join('\n');

      const qs = extractInteractiveQuestions(reply);
      expect(qs).toHaveLength(2);
      expect(qs[0]?.options).toHaveLength(2);
      expect(qs[0]?.options[0]?.recommended).toBe(true);
      expect(qs[0]?.options[0]?.label).toContain('Đầy đủ 3 biểu giá EVN');
      expect(qs[0]?.options[1]?.recommended).toBe(false);
      expect(qs[1]?.options[0]?.recommended).toBe(true);
      expect(qs[1]?.multiSelect).toBe(false);
   });

   test('extracts structured ask_question tool inputs and ignores code fences', () => {
      const fencedReply = [
         '```markdown',
         'Example question?',
         '- [1] Option A',
         '- [2] Option B',
         '```',
      ].join('\n');
      expect(extractInteractiveQuestions(fencedReply)).toEqual([]);

      const fromTool = extractInteractiveQuestions('Done.', [
         {
            name: 'ask_question',
            rawInput: {
               questions: [
                  {
                     question: 'Which targets to deploy?',
                     is_multi_select: true,
                     options: ['(Recommended) Web App', 'CLI Binary'],
                  },
               ],
            },
         },
      ]);
      expect(fromTool).toHaveLength(1);
      expect(fromTool[0]?.multiSelect).toBe(true);
      expect(fromTool[0]?.options[0]?.recommended).toBe(true);
      expect(fromTool[0]?.options[0]?.label).toBe('Web App');
   });

   test('handles single-select advance/submit, multi-select toggle, custom Other answer, and /pick expansion', () => {
      const qs = extractInteractiveQuestions(
         [
            'Pick UI framework?',
            '- [1] (Recommended) React',
            '- [2] Vue',
            '',
            'Select plugins (choose multiple)?',
            '- [1] Auth',
            '- [2] Charts',
         ].join('\n')
      );

      expect(qs).toHaveLength(2);
      expect(qs[1]?.multiSelect).toBe(true);

      let state = createQuestionPopupState(qs);
      // Picking option 1 on Q1 advances to Q2 without submitting yet
      const r1 = applyQuestionOptionAction(state, 1);
      expect(r1.submitNow).toBe(false);
      expect(r1.state.activeIndex).toBe(1);

      // Multi-select toggles on Q2 without auto-submitting
      const r2 = applyQuestionOptionAction(r1.state, 0);
      expect(r2.submitNow).toBe(false);
      const r3 = applyQuestionOptionAction(r2.state, 1);
      expect(r3.state.answers[1]?.selected).toEqual([0, 1]);

      const formatted = formatQuestionAnswers(r3.state);
      expect(formatted).toContain('[2] Vue');
      expect(formatted).toContain('[1] Auth; [2] Charts');

      // Test "Other" custom text submission on single question
      const single = createQuestionPopupState([qs[0]!]);
      const editOther = applyQuestionOptionAction(single, qs[0]!.options.length);
      expect(editOther.state.editingCustom).toBe(true);
      editOther.state.customDraft = 'Use Svelte 5';
      const committed = commitCustomQuestionAnswer(editOther.state);
      expect(committed.submitNow).toBe(true);
      expect(formatQuestionAnswers(committed.state)).toBe('Use Svelte 5');

      // Quick pick command expansion for ACP proxy
      expect(expandQuickPickCommand('2 1', qs)).toContain('[2] Vue');
      expect(expandQuickPickCommand('1', [qs[0]!])).toBe('[1] React');
   });

   test('buildLayerRegion renders omp.overlay.question modal when question overlay is active', () => {
      const qs = extractInteractiveQuestions(
         ['Which DB?', '• [1] (Recommended) Postgres', '• [2] SQLite'].join('\n')
      );
      const state = createQuestionPopupState(qs);
      const layer = buildLayerRegion({
         overlay: { type: 'question', state },
         completion: null,
         permission: null,
      });
      const modal = layer.c?.[0];
      expect(modal?.id).toBe('layer.question');
      expect(modal?.k).toBe('overlay');
      expect(modal?.p?.role).toBe('omp.overlay.question');
   });
});
