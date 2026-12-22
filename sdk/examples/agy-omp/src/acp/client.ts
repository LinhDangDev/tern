import { readFile, writeFile } from 'node:fs/promises';
import type {
   AcpContentBlock,
   AcpInitializeResult,
   AcpListSessionsResult,
   AcpNewSessionResult,
   AcpPromptResult,
   AcpRequestPermissionParams,
   AcpSessionUpdate,
   JsonRpcId,
   JsonRpcNotification,
   JsonRpcRequest,
   JsonRpcResponse,
} from './types.ts';

export interface AcpClientOptions {
   binary?: string;
   args?: string[];
   cwd: string;
   sandbox?: boolean;
   skipPermissions?: boolean;
   agent?: string;
   addDirs?: string[];
   onSessionUpdate: (sessionId: string, update: AcpSessionUpdate) => void;
   onPermissionRequest: (
      params: AcpRequestPermissionParams
   ) => Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>;
   onStderr?: (line: string) => void;
   onExit?: (code: number | null) => void;
}

interface PendingRpc {
   resolve: (value: unknown) => void;
   reject: (err: Error) => void;
}

export class AcpClient {
   private proc: ReturnType<typeof Bun.spawn> | null = null;
   private nextId = 0;
   private pending = new Map<JsonRpcId, PendingRpc>();
   private opts: AcpClientOptions;
   private initResult: AcpInitializeResult | null = null;
   private closed = false;

   constructor(opts: AcpClientOptions) {
      this.opts = opts;
   }

   getInitializeResult(): AcpInitializeResult | null {
      return this.initResult;
   }

   async start(): Promise<AcpInitializeResult> {
      this.closed = false;
      this.initResult = null;
      const bin = this.opts.binary ?? 'agy';
      const args = this.opts.args ?? ['acp', '--process-per-session'];
      const fullArgs = [...args];
      if (this.opts.sandbox) fullArgs.push('--sandbox');
      if (this.opts.skipPermissions) fullArgs.push('--dangerously-skip-permissions');
      if (this.opts.agent) fullArgs.push('--agent', this.opts.agent);
      if (this.opts.addDirs) {
         for (const d of this.opts.addDirs) fullArgs.push('--add-dir', d);
      }

      const proc = Bun.spawn([bin, ...fullArgs], {
         cwd: this.opts.cwd,
         stdin: 'pipe',
         stdout: 'pipe',
         stderr: 'pipe',
         env: { ...process.env },
      });
      this.proc = proc;

      this.readLineStream(proc.stdout as ReadableStream<Uint8Array>, line =>
         this.handleStdoutLine(line)
      );
      this.readLineStream(proc.stderr as ReadableStream<Uint8Array>, line =>
         this.opts.onStderr?.(line)
      );

      proc.exited.then(code => {
         if (this.proc !== proc) return;
         for (const [, p] of this.pending) {
            p.reject(new Error(`agy acp exited with code ${code}`));
         }
         this.pending.clear();
         if (!this.closed) {
            this.opts.onExit?.(code);
         }
      });

      const result = await this.request<AcpInitializeResult>('initialize', {
         protocolVersion: 1,
         clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
            session: {
               notices: {},
               compaction: {},
               configOptions: { boolean: {} },
            },
         },
         clientInfo: {
            name: 'agy-omp',
            title: 'Antigravity OMP',
            version: '0.1.0',
         },
      });
      this.initResult = result;
      return result;
   }

   async authenticate(
      methodId?: string
   ): Promise<{ _meta?: { antigravity?: { tier?: { name?: string; id?: string } } } } | null> {
      const id = methodId ?? this.initResult?.authMethods?.[0]?.id;
      if (!id) return null;
      try {
         return await this.request('authenticate', { methodId: id });
      } catch {
         return null;
      }
   }

   getAuthMethods(): NonNullable<AcpInitializeResult['authMethods']> {
      return this.initResult?.authMethods ?? [];
   }

   supportsLogout(): boolean {
      return Boolean(this.initResult?.agentCapabilities?.auth?.logout);
   }

   async logout(): Promise<boolean> {
      if (!this.proc) return false;
      try {
         await this.request('logout', {});
         return true;
      } catch {
         return false;
      }
   }

   async newSession(cwd: string, additionalDirectories?: string[]): Promise<AcpNewSessionResult> {
      return this.request<AcpNewSessionResult>('session/new', {
         cwd,
         mcpServers: [],
         ...(additionalDirectories && additionalDirectories.length > 0
            ? { additionalDirectories }
            : {}),
      });
   }

   async loadSession(sessionId: string, cwd: string): Promise<AcpNewSessionResult> {
      const caps = this.initResult?.agentCapabilities;
      if (caps?.loadSession) {
         const res = await this.request<Omit<AcpNewSessionResult, 'sessionId'>>('session/load', {
            sessionId,
            cwd,
            mcpServers: [],
         });
         return { sessionId, ...res };
      }
      const res = await this.request<Omit<AcpNewSessionResult, 'sessionId'>>('session/resume', {
         sessionId,
         cwd,
         mcpServers: [],
      });
      return { sessionId, ...res };
   }

   async forkSession(sessionId: string, cwd: string): Promise<AcpNewSessionResult> {
      return this.request<AcpNewSessionResult>('session/fork', {
         sessionId,
         cwd,
         mcpServers: [],
      });
   }

   async closeSession(sessionId: string): Promise<void> {
      const caps = this.initResult?.agentCapabilities?.sessionCapabilities;
      if (!caps?.close) return;
      try {
         await this.request('session/close', { sessionId });
      } catch {
         // ignore if worker already retired
      }
   }

   async deleteSession(sessionId: string): Promise<void> {
      await this.request('session/delete', { sessionId });
   }

   async listSessions(cwd?: string): Promise<AcpListSessionsResult> {
      return this.request<AcpListSessionsResult>('session/list', cwd ? { cwd } : {});
   }

   async setMode(sessionId: string, modeId: string): Promise<void> {
      await this.request('session/set_mode', { sessionId, modeId });
   }

   async setModel(sessionId: string, modelId: string): Promise<void> {
      await this.request('session/set_model', { sessionId, modelId });
   }

   async setConfigOption(
      sessionId: string,
      configId: string,
      value: string | boolean
   ): Promise<{ configOptions?: AcpNewSessionResult['configOptions'] }> {
      const params =
         typeof value === 'boolean'
            ? { sessionId, configId, type: 'boolean', value }
            : { sessionId, configId, value };
      return this.request('session/set_config_option', params);
   }

   async prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> {
      return this.request<AcpPromptResult>('session/prompt', {
         sessionId,
         prompt,
      });
   }

   cancel(sessionId: string): void {
      this.notify('session/cancel', { sessionId });
   }

   stop(): void {
      this.closed = true;
      this.initResult = null;
      for (const [, p] of this.pending) {
         p.reject(new Error('ACP client stopped'));
      }
      this.pending.clear();
      if (this.proc) {
         try {
            (this.proc.stdin as { end?: () => void } | null)?.end?.();
         } catch {
            // ignore
         }
         try {
            this.proc.kill();
         } catch {
            // ignore
         }
         this.proc = null;
      }
   }

   request<T = unknown>(method: string, params?: unknown): Promise<T> {
      const id = ++this.nextId;
      const msg: JsonRpcRequest = {
         jsonrpc: '2.0',
         id,
         method,
         ...(params !== undefined ? { params } : {}),
      };
      return new Promise<T>((resolve, reject) => {
         this.pending.set(id, {
            resolve: resolve as (v: unknown) => void,
            reject,
         });
         this.sendJson(msg);
      });
   }

   notify(method: string, params?: unknown): void {
      const msg: JsonRpcNotification = {
         jsonrpc: '2.0',
         method,
         ...(params !== undefined ? { params } : {}),
      };
      this.sendJson(msg);
   }

   private sendJson(obj: unknown): void {
      if (!this.proc?.stdin || typeof this.proc.stdin === 'number') return;
      const line = `${JSON.stringify(obj)}\n`;
      try {
         this.proc.stdin.write(line);
         this.proc.stdin.flush?.();
      } catch {
         // ignore write errors during exit
      }
   }

   private async readLineStream(
      stream: ReadableStream<Uint8Array>,
      onLine: (line: string) => void
   ): Promise<void> {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
         while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl = buffer.indexOf('\n');
            while (nl !== -1) {
               const line = buffer.slice(0, nl).replace(/\r$/, '');
               buffer = buffer.slice(nl + 1);
               if (line.length > 0) onLine(line);
               nl = buffer.indexOf('\n');
            }
         }
         if (buffer.trim().length > 0) onLine(buffer.trim());
      } catch {
         // stream closed
      } finally {
         reader.releaseLock();
      }
   }

   private handleStdoutLine(line: string): void {
      let msg: Record<string, unknown>;
      try {
         msg = JSON.parse(line);
      } catch {
         return;
      }

      // Response to our outgoing request
      if ('id' in msg && !('method' in msg)) {
         const resp = msg as unknown as JsonRpcResponse;
         const pending = this.pending.get(resp.id);
         if (!pending) return;
         this.pending.delete(resp.id);
         if (resp.error) {
            pending.reject(new Error(`${resp.error.message} (${resp.error.code})`));
         } else {
            pending.resolve(resp.result);
         }
         return;
      }

      // Incoming notification from agent
      if ('method' in msg && !('id' in msg)) {
         const notif = msg as unknown as JsonRpcNotification;
         if (
            notif.method === 'session/update' &&
            notif.params &&
            typeof notif.params === 'object'
         ) {
            const p = notif.params as { sessionId?: string; update?: AcpSessionUpdate };
            if (p.sessionId && p.update) {
               this.opts.onSessionUpdate(p.sessionId, p.update);
            }
         }
         return;
      }

      // Incoming request from agent (e.g. session/request_permission, fs/*)
      if ('method' in msg && 'id' in msg) {
         const req = msg as unknown as JsonRpcRequest;
         void this.handleAgentRequest(req);
      }
   }

   private async handleAgentRequest(req: JsonRpcRequest): Promise<void> {
      try {
         if (req.method === 'session/request_permission') {
            const outcome = await this.opts.onPermissionRequest(
               req.params as AcpRequestPermissionParams
            );
            this.sendJson({
               jsonrpc: '2.0',
               id: req.id,
               result: { outcome },
            });
            return;
         }

         if (req.method === 'fs/read_text_file') {
            const p = req.params as { path: string; line?: number | null; limit?: number | null };
            let content = await readFile(p.path, 'utf8');
            if (p.line || p.limit) {
               const lines = content.split('\n');
               const start = Math.max(0, (p.line ?? 1) - 1);
               const end = p.limit ? start + p.limit : lines.length;
               content = lines.slice(start, end).join('\n');
            }
            this.sendJson({
               jsonrpc: '2.0',
               id: req.id,
               result: { content },
            });
            return;
         }

         if (req.method === 'fs/write_text_file') {
            const p = req.params as { path: string; content: string };
            await writeFile(p.path, p.content, 'utf8');
            this.sendJson({
               jsonrpc: '2.0',
               id: req.id,
               result: {},
            });
            return;
         }

         this.sendJson({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: `Method not implemented: ${req.method}` },
         });
      } catch (err) {
         this.sendJson({
            jsonrpc: '2.0',
            id: req.id,
            error: {
               code: -32603,
               message: err instanceof Error ? err.message : String(err),
            },
         });
      }
   }
}
