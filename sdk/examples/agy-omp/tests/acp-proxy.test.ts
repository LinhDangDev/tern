import { describe, expect, test } from 'bun:test';
import {
   buildAcpQuestionPermissionParams,
   buildEnrichedConfigOptions,
   buildTernAvailableCommands,
   ORCH_EXECUTOR_CONFIG_ID,
   ORCH_PLANNER_CONFIG_ID,
   ORCH_PRESET_CONFIG_ID,
   resolveCandidateModelName,
   rewritePromptBlocks,
} from '../src/acp-proxy.ts';
import type { AcpConfigOption, AcpLegacyModel } from '../src/acp/types.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import { extractInteractiveQuestions } from '../src/ui/question-popup.ts';

describe('AgyAcpProxy helpers for Tern native ACP', () => {
   const legacyModels: AcpLegacyModel[] = [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
   ];

   test('injects Orchestrator Planner, Worker, and Preset configOptions only when Orchestrator model is active', () => {
      const baseNonOrch: AcpConfigOption[] = [
         {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-neon',
            options: [
               { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
               { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
            ],
         },
         {
            id: 'thought_level',
            name: 'Thinking Level',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [],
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

      const nonOrch = buildEnrichedConfigOptions(baseNonOrch, legacyModels, {
         planner: 'Gemini 4 Neon (High)',
         executor: 'Gemini 4 Hydrogen (High)',
      });
      expect(nonOrch.map(o => o.id)).toEqual(['model', 'thought_level', 'mode']);

      const baseOrch: AcpConfigOption[] = [
         {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-pro-orchestrator-neon',
            options: [
               { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
               { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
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

      const orchEnriched = buildEnrichedConfigOptions(baseOrch, legacyModels, {
         planner: 'Gemini 4 Neon (High)',
         executor: 'Gemini 4 Hydrogen (High)',
      });
      expect(orchEnriched.map(o => o.id)).toEqual([
         'model',
         ORCH_PLANNER_CONFIG_ID,
         ORCH_EXECUTOR_CONFIG_ID,
         ORCH_PRESET_CONFIG_ID,
         'mode',
      ]);
      expect(orchEnriched.find(o => o.id === ORCH_PRESET_CONFIG_ID)?.currentValue).toBe(
         'neon-balanced'
      );
   });

   test('transforms available_commands_update with deduplication, source tags, flag hints, and /orch + /skills', () => {
      const reg = new CommandRegistry();
      reg.setAcpCommands([
         { name: 'usage', description: 'Show usage' },
         { name: 'ck:cook', description: 'Implement features and fixes.' },
         { name: 'ck-cook', description: 'Duplicate dash variant' },
         { name: 'frontend-design', description: 'Build great UIs' },
      ]);
      reg.setLocalSkills([
         {
            name: 'local-audit',
            description: 'Project audit checklist',
            skillPath: 'D:/repo/.claude/skills/local-audit/SKILL.md',
            source: 'project',
         },
      ]);

      const cmds = buildTernAvailableCommands(reg);
      const names = cmds.map(c => c.name);
      expect(names[0]).toBe('orch');
      expect(names[1]).toBe('skills');
      expect(names[2]).toBe('usage');
      expect(names).toContain('login');
      expect(names).toContain('signout');
      expect(names).toContain('restore');
      expect(names).not.toContain('logout');
      expect(names).not.toContain('rewind');
      expect(names).toContain('ck:cook');
      expect(names).not.toContain('ck-cook');
      expect(names).toContain('local-audit');

      const cook = cmds.find(c => c.name === 'ck:cook');
      expect(cook?.description).toStartWith('[CK] ');
      expect(cook?.input?.hint).toContain('--interactive');
      expect(cook?.input?.hint).toContain('--tdd');

      const local = cmds.find(c => c.name === 'local-audit');
      expect(local?.description).toStartWith('[Project] ');
   });

   test('rewrites /skill:, /skill <name>, and intercepts /orch and /skills as local commands', () => {
      const reg = new CommandRegistry();
      reg.setAcpCommands([{ name: 'ck:cook', description: 'Implement features' }]);
      reg.setLocalSkills([
         {
            name: 'omp-only',
            description: 'OMP skill',
            skillPath: '/home/user/.omp/agent/skills/omp-only/SKILL.md',
            source: 'omp',
         },
      ]);

      expect(
         rewritePromptBlocks([{ type: 'text', text: '/orch worker hydrogen high' }], reg)
            .localCommand
      ).toEqual({
         cmd: 'orch',
         arg: 'worker hydrogen high',
      });

      expect(
         rewritePromptBlocks([{ type: 'text', text: '/skills cook' }], reg).localCommand
      ).toEqual({
         cmd: 'skills',
         arg: 'cook',
      });

      expect(rewritePromptBlocks([{ type: 'text', text: '/usage' }], reg).localCommand).toEqual({
         cmd: 'usage',
         arg: '',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '/quota' }], reg).localCommand).toEqual({
         cmd: 'usage',
         arg: '',
      });
      expect(
         rewritePromptBlocks([{ type: 'text', text: '/login status' }], reg).localCommand
      ).toEqual({
         cmd: 'login',
         arg: 'status',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '/signout' }], reg).localCommand).toEqual({
         cmd: 'signout',
         arg: '',
      });
      expect(
         rewritePromptBlocks([{ type: 'text', text: '/restore cp-1' }], reg).localCommand
      ).toEqual({
         cmd: 'restore',
         arg: 'cp-1',
      });

      const rw1 = rewritePromptBlocks([{ type: 'text', text: '/skill:cook --tdd add tests' }], reg);
      expect(rw1.localCommand).toBeUndefined();
      expect(rw1.blocks[0]?.text).toBe('/ck:cook --tdd add tests');

      const rw2 = rewritePromptBlocks([{ type: 'text', text: '/skill cook --fast fix bug' }], reg);
      expect(rw2.blocks[0]?.text).toBe('/ck:cook --fast fix bug');

      const rw3 = rewritePromptBlocks([{ type: 'text', text: '/omp-only audit code' }], reg);
      expect(rw3.blocks[0]?.text).toContain('/home/user/.omp/agent/skills/omp-only/SKILL.md');

      expect(resolveCandidateModelName('hydrogen high', legacyModels)).toBe(
         'Gemini 4 Hydrogen (High)'
      );
      expect(resolveCandidateModelName('carbon high', legacyModels)).toBe('Gemini 4 Carbon (High)');

      // New OMP parity local commands & shell escape & quick-pick rewrites
      expect(
         rewritePromptBlocks([{ type: 'text', text: '/checkpoint cp-2' }], reg).localCommand
      ).toEqual({
         cmd: 'restore',
         arg: 'cp-2',
      });
      expect(
         rewritePromptBlocks([{ type: 'text', text: '/btw quick check' }], reg).localCommand
      ).toEqual({
         cmd: 'btw',
         arg: 'quick check',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '/export md' }], reg).localCommand).toEqual(
         {
            cmd: 'export',
            arg: 'md',
         }
      );
      expect(rewritePromptBlocks([{ type: 'text', text: '/handoff' }], reg).localCommand).toEqual({
         cmd: 'handoff',
         arg: '',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '/stats 7d' }], reg).localCommand).toEqual({
         cmd: 'stats',
         arg: '7d',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '!git status' }], reg).localShell).toEqual({
         mode: 'local',
         command: 'git status',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '!!bun test' }], reg).localShell).toEqual({
         mode: 'inject',
         command: 'bun test',
      });
      expect(rewritePromptBlocks([{ type: 'text', text: '/1' }], reg).pickArg).toBe('1');
      expect(rewritePromptBlocks([{ type: 'text', text: '/pick 1 2' }], reg).pickArg).toBe('1 2');
   });

   test('maps Vietnamese multi-question prompt options into ACP session/request_permission choice popups', () => {
      const reply = [
         'Bạn muốn mỗi Org hỗ trợ các kiểu tính tiền điện Việt Nam nào?',
         '• [1] (Recommended) Đầy đủ 3 biểu giá EVN (1 giá cố định + 3 khung giờ TOU + Bậc thang 6 bậc)',
         '• [2] Gọn: Chỉ 1 giá cố định (Chiếu sáng/Tự nhập) + 3 khung giờ TOU',
         '',
         'Bạn muốn chế độ điện 1 pha / 3 pha áp dụng vào công thức tính điện năng như thế nào?',
         '• [1] (Recommended) Ưu tiên P thực đo, fallback công thức 1 pha / 3 pha',
         '• [2] Chỉ dùng P thực đo + fallback U·I·cosφ theo chế độ 1 pha / 3 pha',
      ].join('\n');

      const qs = extractInteractiveQuestions(reply);
      expect(qs).toHaveLength(2);

      const payload = buildAcpQuestionPermissionParams('sess-1', qs[0]!, 0, qs.length);
      expect(payload.sessionId).toBe('sess-1');
      expect(payload.toolCall.title).toContain('(1/2)');
      expect(payload.toolCall.kind).toBe('other');
      expect(payload.options).toHaveLength(3);
      expect(payload.options[0]?.optionId).toBe('opt_0');
      expect(payload.options[0]?.kind).toBe('allow_once');
      expect(payload.options[0]?.name).toContain('★');
      expect(payload.options[1]?.optionId).toBe('opt_1');
      expect(payload.options[2]?.optionId).toBe('__custom__');
      expect(payload.options[2]?.kind).toBe('reject_once');
   });
});
