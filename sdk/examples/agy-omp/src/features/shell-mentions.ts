import { existsSync } from 'node:fs';
import { readClipboardText } from '../editor/clipboard.ts';

export interface ShellEscapeMatch {
   mode: 'local' | 'inject';
   command: string;
}

export interface LocalShellResult {
   exitCode: number;
   output: string;
   durationMs: number;
}

export interface GitWorkspaceStatus {
   branch: string;
   dirty: number;
}

export interface SmartMentionDef {
   token: string;
   label: string;
   detail: string;
   icon: string;
}

export const SMART_MENTION_ITEMS: SmartMentionDef[] = [
   { token: '@diff', label: 'diff', detail: 'Attach unstaged git diff', icon: 'branch' },
   {
      token: '@staged',
      label: 'staged',
      detail: 'Attach staged git diff (--cached)',
      icon: 'branch',
   },
   { token: '@log', label: 'log', detail: 'Attach last 10 git commits', icon: 'history' },
   { token: '@status', label: 'status', detail: 'Attach git status -sb', icon: 'sliders' },
   {
      token: '@clipboard',
      label: 'clipboard',
      detail: 'Attach current clipboard text',
      icon: 'copy',
   },
];

const MAX_SHELL_OUTPUT_BYTES = 24 * 1024;
const MAX_MENTION_CHARS = 16_000;

export function parseShellEscape(raw: string): ShellEscapeMatch | null {
   const trimmed = raw.trim();
   if (trimmed.startsWith('!!')) {
      const command = trimmed.slice(2).trim();
      return command ? { mode: 'inject', command } : null;
   }
   if (trimmed.startsWith('!')) {
      const command = trimmed.slice(1).trim();
      return command ? { mode: 'local', command } : null;
   }
   return null;
}

function resolveShellInvocation(command: string): [string, ...string[]] {
   if (process.platform === 'win32') {
      const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
      if (existsSync(gitBash)) {
         return [gitBash, '-lc', command];
      }
      return ['powershell.exe', '-NoProfile', '-Command', command];
   }
   return ['sh', '-lc', command];
}

async function execShellArgs(
   cmdArgs: [string, ...string[]],
   cwd: string,
   timeoutMs: number
): Promise<LocalShellResult> {
   const startedAt = Date.now();
   let timer: ReturnType<typeof setTimeout> | null = null;
   try {
      const proc = Bun.spawn(cmdArgs, {
         cwd,
         stdin: 'ignore',
         stdout: 'pipe',
         stderr: 'pipe',
         env: { ...process.env },
      });

      const timeoutPromise = new Promise<'timeout'>(resolve => {
         timer = setTimeout(() => {
            try {
               proc.kill();
            } catch {
               // ignore
            }
            resolve('timeout');
         }, timeoutMs);
      });

      const code = await Promise.race([proc.exited, timeoutPromise]);
      if (timer) clearTimeout(timer);

      const stdout = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
      const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
      const combined = [stdout, stderr]
         .filter(s => s.trim().length > 0)
         .join('\n')
         .trim();

      if (code === 'timeout') {
         return {
            exitCode: 124,
            output: `${combined ? `${combined}\n` : ''}[Command timed out after ${Math.round(timeoutMs / 1000)}s]`,
            durationMs: Math.max(0, Date.now() - startedAt),
         };
      }

      const capped =
         combined.length > MAX_SHELL_OUTPUT_BYTES
            ? `${combined.slice(0, MAX_SHELL_OUTPUT_BYTES)}\n…(truncated)`
            : combined;

      return {
         exitCode: typeof code === 'number' ? code : 1,
         output: capped,
         durationMs: Math.max(0, Date.now() - startedAt),
      };
   } catch (err) {
      if (timer) clearTimeout(timer);
      return {
         exitCode: 1,
         output: err instanceof Error ? err.message : String(err),
         durationMs: Math.max(0, Date.now() - startedAt),
      };
   }
}

export async function runLocalShell(
   command: string,
   cwd: string,
   timeoutMs = 15_000
): Promise<LocalShellResult> {
   const cmdArgs = resolveShellInvocation(command);
   const first = await execShellArgs(cmdArgs, cwd, timeoutMs);
   if (
      process.platform === 'win32' &&
      cmdArgs[0].toLowerCase().endsWith('bash.exe') &&
      first.exitCode !== 0 &&
      /NtCreateDirectoryObject|0xC0000022/i.test(first.output)
   ) {
      // Restricted Windows sandboxes block MSYS2 named objects; fall back cleanly to PowerShell.
      return execShellArgs(['powershell.exe', '-NoProfile', '-Command', command], cwd, timeoutMs);
   }
   return first;
}

function runGitCapture(cwd: string, args: string[]): string | null {
   try {
      const res = Bun.spawnSync(['git', ...args], {
         cwd,
         stdout: 'pipe',
         stderr: 'pipe',
      });
      if (res.exitCode !== 0) return null;
      const out = res.stdout.toString().trim();
      return out.length > MAX_MENTION_CHARS
         ? `${out.slice(0, MAX_MENTION_CHARS)}\n…(truncated)`
         : out;
   } catch {
      return null;
   }
}

/**
 * Replaces fenced code blocks and inline code spans with same-length whitespace
 * (keeping newlines) so smart-mention tokens inside quoted code are ignored.
 */
function maskCodeRegions(text: string): string {
   const lines = text.split('\n');
   const masked: string[] = [];
   let fenceChar = '';
   let fenceLen = 0;
   for (const line of lines) {
      if (fenceChar) {
         masked.push(line.replace(/[^\r]/g, ' '));
         const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
         if (closeRe.test(line)) {
            fenceChar = '';
            fenceLen = 0;
         }
         continue;
      }
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open?.[1]) {
         fenceChar = open[1][0]!;
         fenceLen = open[1].length;
         masked.push(line.replace(/[^\r]/g, ' '));
         continue;
      }
      masked.push(line);
   }
   return masked.join('\n').replace(/(`+)([\s\S]*?)\1/g, span => span.replace(/[^\n\r]/g, ' '));
}

/**
 * Expands standalone `@diff`, `@staged`, `@log`, `@status`, and `@clipboard` tokens
 * (outside code spans, fenced code blocks, and email addresses) into fenced
 * context sections appended to the prompt.
 */
export async function expandSmartMentions(
   text: string,
   cwd: string,
   readClipboardFn: () => Promise<string | null> = readClipboardText
): Promise<{ text: string; expanded: string[] }> {
   const tokenRe = /(^|\s)@(diff|staged|log|status|clipboard)(?=$|[\s.,;:!?)\]])/gi;
   const scanText = maskCodeRegions(text);
   const matched = new Set<string>();
   let m: RegExpExecArray | null;
   while ((m = tokenRe.exec(scanText)) !== null) {
      matched.add(m[2]!.toLowerCase());
   }
   if (matched.size === 0) return { text, expanded: [] };

   const sections: string[] = [];
   const expanded: string[] = [];

   if (matched.has('diff')) {
      const diff = runGitCapture(cwd, ['diff']);
      expanded.push('@diff');
      sections.push(`### @diff (git diff)\n\`\`\`diff\n${diff || '(no unstaged changes)'}\n\`\`\``);
   }
   if (matched.has('staged')) {
      const staged = runGitCapture(cwd, ['diff', '--cached']);
      expanded.push('@staged');
      sections.push(
         `### @staged (git diff --cached)\n\`\`\`diff\n${staged || '(no staged changes)'}\n\`\`\``
      );
   }
   if (matched.has('log')) {
      const log = runGitCapture(cwd, ['log', '-n', '10', '--oneline']);
      expanded.push('@log');
      sections.push(`### @log (recent commits)\n\`\`\`text\n${log || '(no commits)'}\n\`\`\``);
   }
   if (matched.has('status')) {
      const status = runGitCapture(cwd, ['status', '-sb']);
      expanded.push('@status');
      sections.push(
         `### @status (git status -sb)\n\`\`\`text\n${status || '(not a git repository)'}\n\`\`\``
      );
   }
   if (matched.has('clipboard')) {
      const clip = (await readClipboardFn().catch(() => null))?.trim() ?? '';
      expanded.push('@clipboard');
      const clipped =
         clip.length > MAX_MENTION_CHARS
            ? `${clip.slice(0, MAX_MENTION_CHARS)}\n…(truncated)`
            : clip;
      sections.push(`### @clipboard\n\`\`\`text\n${clipped || '(clipboard empty)'}\n\`\`\``);
   }

   if (sections.length === 0) return { text, expanded: [] };
   return {
      text: `${text.trimEnd()}\n\n${sections.join('\n\n')}`,
      expanded,
   };
}

export function getGitWorkspaceStatus(cwd: string): GitWorkspaceStatus | null {
   try {
      const br = Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], {
         cwd,
         stdout: 'pipe',
         stderr: 'ignore',
      });
      if (br.exitCode !== 0) return null;
      const branch = br.stdout.toString().trim();
      if (!branch) return null;

      const st = Bun.spawnSync(['git', 'status', '--porcelain'], {
         cwd,
         stdout: 'pipe',
         stderr: 'ignore',
      });
      const dirty =
         st.exitCode === 0
            ? st.stdout
                 .toString()
                 .split(/\r?\n/)
                 .filter(l => l.trim().length > 0).length
            : 0;

      return { branch, dirty };
   } catch {
      return null;
   }
}
