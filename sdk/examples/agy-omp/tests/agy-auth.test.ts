import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
   checkAgyAuthStatus,
   extractAuthUrls,
   runAgyLogin,
   runAgyLogout,
} from '../src/acp/agy-auth.ts';
import { selectAutoApproveOption } from '../src/acp/types.ts';
import { parseArgs } from '../src/index.ts';

describe('agy-auth, permission helpers, and CLI auth subcommands', () => {
   const tempDirs: string[] = [];

   afterAll(() => {
      for (const dir of tempDirs) {
         rmSync(dir, { recursive: true, force: true });
      }
   });

   test('extractAuthUrls extracts deduplicated URLs and strips trailing punctuation', () => {
      const text = [
         'Open https://accounts.google.com/o/oauth2/auth?client_id=123.',
         'Duplicate: https://accounts.google.com/o/oauth2/auth?client_id=123,',
         'Callback (https://localhost:8080/callback?code=abc).',
         'Also check https://antigravity.google/docs/cli!',
      ].join('\n');

      expect(extractAuthUrls(text)).toEqual([
         'https://accounts.google.com/o/oauth2/auth?client_id=123',
         'https://localhost:8080/callback?code=abc',
         'https://antigravity.google/docs/cli',
      ]);
   });

   test('selectAutoApproveOption prefers allow_once, falls back to allow_always, and ignores reject_*', () => {
      expect(
         selectAutoApproveOption([
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
         ])?.optionId
      ).toBe('once');

      expect(
         selectAutoApproveOption([
            { optionId: 'deny', name: 'Deny', kind: 'reject_always' },
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
         ])?.optionId
      ).toBe('always');

      expect(
         selectAutoApproveOption([
            { optionId: 'deny1', name: 'Reject once', kind: 'reject_once' },
            { optionId: 'deny2', name: 'Reject always', kind: 'reject_always' },
         ])
      ).toBeUndefined();
   });

   test('parseArgs parses login/logout CLI subcommands without treating them as prompts', () => {
      expect(parseArgs(['login'])).toMatchObject({
         showHelp: false,
         authSubcommand: { cmd: 'login', args: [] },
      });

      expect(parseArgs(['login', '--status'])).toMatchObject({
         showHelp: false,
         authSubcommand: { cmd: 'login', args: ['--status'] },
      });

      expect(parseArgs(['login', '--no-browser'])).toMatchObject({
         showHelp: false,
         authSubcommand: { cmd: 'login', args: ['--no-browser'] },
      });

      expect(parseArgs(['login', '--help'])).toMatchObject({
         showHelp: false,
         authSubcommand: { cmd: 'login', args: ['--help'] },
      });

      expect(parseArgs(['logout'])).toMatchObject({
         showHelp: false,
         authSubcommand: { cmd: 'logout', args: [] },
      });

      const withBin = parseArgs(['--agy-bin', 'custom-agy', 'login', '--status']);
      expect(withBin.opts.agyBinary).toBe('custom-agy');
      expect(withBin.authSubcommand).toEqual({ cmd: 'login', args: ['--status'] });

      const normalPrompt = parseArgs(['explain', 'login', 'flow']);
      expect(normalPrompt.authSubcommand).toBeUndefined();
      expect(normalPrompt.opts.initialPrompt).toBe('explain login flow');
   });

   test('checkAgyAuthStatus, runAgyLogin, and runAgyLogout invoke binary cleanly and stream URLs', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agy-auth-test-'));
      tempDirs.push(dir);
      const mockScript = join(dir, 'mock-agy.ts');

      writeFileSync(
         mockScript,
         [
            'const args = process.argv.slice(2);',
            'if (args[0] === "login" && args.includes("--status")) {',
            '  if (process.env.MOCK_SIGNED_IN === "1") {',
            '    console.error("W1218 21:49:52.123456 1 settings.go:1] benign warning");',
            '    console.log("Signed in as dev@example.com");',
            '    process.exit(0);',
            '  }',
            '  console.error("W1218 21:49:52.123456 1 token.go:1] warning");',
            '  console.error("Error: failed to load saved credentials");',
            '  process.exit(1);',
            '}',
            'if (args[0] === "login") {',
            '  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?state=xyz.");',
            '  await new Promise((r) => setTimeout(r, 20));',
            '  console.log("Authenticated as dev@example.com");',
            '  process.exit(0);',
            '}',
            'if (args[0] === "logout") {',
            '  console.log("Cleared saved credentials.");',
            '  process.exit(0);',
            '}',
            'process.exit(2);',
         ].join('\n'),
         'utf8'
      );

      const prevEnv = process.env.MOCK_SIGNED_IN;
      try {
         process.env.MOCK_SIGNED_IN = '1';
         const okStatus = await checkAgyAuthStatus({ binary: mockScript });
         expect(okStatus.signedIn).toBe(true);
         expect(okStatus.detail).toBe('Signed in as dev@example.com');

         process.env.MOCK_SIGNED_IN = '0';
         const badStatus = await checkAgyAuthStatus({ binary: mockScript });
         expect(badStatus.signedIn).toBe(false);
         expect(badStatus.detail).toBe('Error: failed to load saved credentials');

         const seenUrls: string[] = [];
         const loginRes = await runAgyLogin({
            binary: mockScript,
            onUrl: u => seenUrls.push(u),
         });
         expect(loginRes.ok).toBe(true);
         expect(seenUrls).toEqual(['https://accounts.google.com/o/oauth2/v2/auth?state=xyz']);
         expect(loginRes.urls).toEqual(['https://accounts.google.com/o/oauth2/v2/auth?state=xyz']);
         expect(loginRes.summary).toContain('Authenticated as dev@example.com');

         const logoutRes = await runAgyLogout({ binary: mockScript });
         expect(logoutRes.ok).toBe(true);
         expect(logoutRes.summary).toContain('Cleared saved credentials.');
      } finally {
         if (prevEnv === undefined) delete process.env.MOCK_SIGNED_IN;
         else process.env.MOCK_SIGNED_IN = prevEnv;
      }
   });
});
