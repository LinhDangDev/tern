import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEnrichedConfigOptions, buildEnrichedLegacyModes } from '../src/acp-proxy.ts';
import {
   ensureYoloInSelectOptions,
   isYoloModeId,
   readOmpSettings,
   readSavedMode,
   resolveCanonicalModeId,
   resolveOmpSettingsPath,
   resolveYoloBackingMode,
   saveDefaultMode,
   updateOmpSettings,
   YOLO_MODE_ID,
} from '../src/acp/omp-settings.ts';
import type {
   AcpConfigOption,
   AcpLegacyModel,
   AcpPermissionOption,
   AcpSessionModeState,
} from '../src/acp/types.ts';
import { selectAutoApproveOption } from '../src/acp/types.ts';

function tempDir(): string {
   const dir = mkdtempSync(join(tmpdir(), 'agy-omp-yolo-settings-'));
   return dir;
}

const MODES: AcpSessionModeState['availableModes'] = [
   { id: 'default', name: 'Default' },
   { id: 'accept-edits', name: 'Accept edits' },
   { id: 'auto', name: 'Auto' },
   { id: 'plan', name: 'Plan' },
];

function configOptions(currentMode = 'default'): AcpConfigOption[] {
   return [
      {
         id: 'model',
         name: 'Model',
         category: 'model',
         type: 'select',
         currentValue: 'gemini-4',
         options: [{ value: 'gemini-4', name: 'Gemini 4' }],
      },
      {
         id: 'mode',
         name: 'Mode',
         category: 'mode',
         type: 'select',
         currentValue: currentMode,
         options: MODES.map(m => ({ value: m.id, name: m.name })),
      },
   ];
}

describe('omp-settings XDG persistence and YOLO mode helpers', () => {
   test('resolves XDG config path and migrates legacy settings on first write', () => {
      const dir = tempDir();
      try {
         const target = resolveOmpSettingsPath({ XDG_CONFIG_HOME: dir }, '/unused-home');
         expect(target).toBe(join(dir, 'agy-omp', 'settings.json'));

         const migrated = join(dir, '.config', 'agy-omp', 'settings.json');
         const legacy = join(dir, 'legacy-settings.json');
         writeFileSync(legacy, JSON.stringify({ foldThinking: true }), 'utf8');
         expect(readOmpSettings(migrated, legacy)).toEqual({ foldThinking: true });

         const saved = saveDefaultMode(YOLO_MODE_ID, migrated, legacy);
         expect(saved.ok).toBe(true);
         const disk = JSON.parse(readFileSync(migrated, 'utf8'));
         expect(disk.foldThinking).toBe(true);
         expect(disk.defaultMode).toBe(YOLO_MODE_ID);
         expect(readSavedMode(migrated, legacy)).toBe(YOLO_MODE_ID);
      } finally {
         rmSync(dir, { recursive: true, force: true });
      }
   });

   test('uses explicit file paths and refuses to overwrite corrupt settings', () => {
      const dir = tempDir();
      try {
         const file = join(dir, 'settings.json');
         writeFileSync(file, '{broken', 'utf8');
         const update = updateOmpSettings({ foldThinking: false }, file);
         expect(update.ok).toBe(false);
         expect(readFileSync(file, 'utf8')).toBe('{broken');
         expect(readOmpSettings(file)).toEqual({});

         const valid = join(dir, 'valid.json');
         const ok = saveDefaultMode('accept-edits', valid);
         expect(ok.ok).toBe(true);
         expect(readSavedMode(valid)).toBe('accept-edits');
         expect(readSavedMode(join(dir, 'missing.json'), valid)).toBe('accept-edits');
      } finally {
         rmSync(dir, { recursive: true, force: true });
      }
   });

   test('YOLO option is idempotent, canonical and uses safe auto-approval', () => {
      expect(
         ensureYoloInSelectOptions([{ value: 'default', name: 'Default' }]).map(o =>
            'value' in o ? o.value : ''
         )
      ).toContain(YOLO_MODE_ID);
      const once = ensureYoloInSelectOptions([{ value: 'default', name: 'Default' }]);
      expect(ensureYoloInSelectOptions(once)).toEqual(once);
      expect(isYoloModeId(' YOLO ')).toBe(true);
      expect(isYoloModeId('plan')).toBe(false);
      expect(resolveCanonicalModeId('Yolo', configOptions())).toBe(YOLO_MODE_ID);
      expect(resolveCanonicalModeId('Accept edits', configOptions())).toBe('accept-edits');
      expect(resolveYoloBackingMode(configOptions(), MODES)).toBe('auto');

      const options: AcpPermissionOption[] = [
         { optionId: 'a', name: 'Allow once', kind: 'allow_once' },
         { optionId: 's', name: 'Allow session', kind: 'allow_always' },
         { optionId: 'r', name: 'Reject', kind: 'reject_once' },
      ];
      expect(selectAutoApproveOption(options)?.optionId).toBe('a');
      expect(
         selectAutoApproveOption([{ optionId: 'r', name: 'Reject', kind: 'reject_once' }])
      ).toBeUndefined();
   });

   test('enriched proxy responses expose virtual YOLO mode and selected state', () => {
      const models: AcpLegacyModel[] = [];
      const orch = { planner: 'neon', executor: 'hydrogen' };
      const plain = buildEnrichedConfigOptions(configOptions(), models, orch);
      const mode = plain.find(o => o.id === 'mode');
      expect(flattenedModeValues(mode)).toContain(YOLO_MODE_ID);
      expect(mode?.currentValue).toBe('default');

      const yolo = buildEnrichedConfigOptions(configOptions(), models, orch, true);
      expect(yolo.find(o => o.id === 'mode')?.currentValue).toBe(YOLO_MODE_ID);

      const enrichedModes = buildEnrichedLegacyModes(
         { currentModeId: 'auto', availableModes: MODES },
         true
      );
      expect(enrichedModes?.currentModeId).toBe(YOLO_MODE_ID);
      expect(enrichedModes?.availableModes.map(m => m.id)).toContain(YOLO_MODE_ID);
   });
});

function flattenedModeValues(option: AcpConfigOption | undefined): string[] {
   if (!option || !option.options) return [];
   const values: string[] = [];
   for (const entry of option.options) {
      if ('options' in entry) values.push(...entry.options.map(o => o.value));
      else values.push(entry.value);
   }
   return values;
}
