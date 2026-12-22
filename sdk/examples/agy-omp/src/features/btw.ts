export interface BtwOptions {
   question: string;
   cwd: string;
   recentContext?: string;
   agyBinary?: string;
   model?: string;
   timeoutMs?: number;
}

export interface BtwResult {
   ok: boolean;
   answer: string;
   durationMs: number;
}

/**
 * Extracts text cleanly from `agy --print` output (handles plain text or JSON payloads).
 */
export function parseAgyPrintResponse(rawStdout: string): string {
   const trimmed = rawStdout.trim();
   if (!trimmed) return '';
   try {
      const parsed = JSON.parse(trimmed) as { response?: unknown; text?: unknown; error?: unknown };
      if (typeof parsed.response === 'string' && parsed.response.trim()) {
         return parsed.response.trim();
      }
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
         return parsed.text.trim();
      }
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
         return `Error: ${parsed.error.trim()}`;
      }
   } catch {
      // plain text output
   }
   return trimmed;
}

/**
 * Executes an isolated `/btw` side-chat question via official `agy --print` without
 * polluting the active ACP session context.
 */
export async function runBtwQuestion(opts: BtwOptions): Promise<BtwResult> {
   const startedAt = Date.now();
   const q = opts.question.trim();
   if (!q) {
      return { ok: false, answer: 'Usage: /btw <question>', durationMs: 0 };
   }

   const promptParts = [
      'Answer this quick off-context side question concisely and directly without modifying any files.',
   ];
   if (opts.recentContext?.trim()) {
      const snippet = opts.recentContext.trim().slice(-1500);
      promptParts.push(`Recent session context (for reference only):\n---\n${snippet}\n---`);
   }
   promptParts.push(`Question:\n${q}`);

   const binary = opts.agyBinary ?? process.env.AGY_BIN ?? 'agy';
   const args = ['--print', promptParts.join('\n\n')];
   if (opts.model?.trim()) {
      args.unshift('--model', opts.model.trim());
   }

   const timeoutMs = opts.timeoutMs ?? 60_000;
   let timer: ReturnType<typeof setTimeout> | null = null;
   try {
      const command = /\.(ts|js|mjs)$/i.test(binary) ? [process.execPath, 'run', binary] : [binary];
      const proc = Bun.spawn([...command, ...args], {
         cwd: opts.cwd,
         stdin: 'ignore',
         stdout: 'pipe',
         stderr: 'pipe',
         env: { ...process.env },
      });

      const exitPromise = proc.exited;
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

      const outcome = await Promise.race([exitPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      const durationMs = Math.max(0, Date.now() - startedAt);
      if (outcome === 'timeout') {
         return {
            ok: false,
            answer: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for /btw response.`,
            durationMs,
         };
      }

      const stdout = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
      const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
      const text = parseAgyPrintResponse(stdout);

      if (outcome !== 0 && !text) {
         return {
            ok: false,
            answer: stderr.trim() || `agy --print exited with code ${outcome}.`,
            durationMs,
         };
      }

      return {
         ok: true,
         answer: text || '(empty response)',
         durationMs,
      };
   } catch (err) {
      if (timer) clearTimeout(timer);
      return {
         ok: false,
         answer: err instanceof Error ? err.message : String(err),
         durationMs: Math.max(0, Date.now() - startedAt),
      };
   }
}
