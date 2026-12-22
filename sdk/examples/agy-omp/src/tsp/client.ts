import { createHash } from 'node:crypto';
import { diffChildren } from './differ.ts';
import { PtyInputParser } from './parser.ts';
import type {
   KeyEvent,
   SurfaceOpenOptions,
   SurfaceRegions,
   TspClientOptions,
   TspEvent,
   TspHelloReply,
   TspNode,
   TspOp,
} from './types.ts';

const ESC = '\x1b';
const ST = '\x1b\\';
const DA1_QUERY = '\x1b[c';
const KITTY_PUSH = '\x1b[>1u';
const KITTY_POP = '\x1b[<u';
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';

export interface TspClientCallbacks {
   onKey: (key: KeyEvent) => void;
   onPaste: (text: string) => void;
   onEvent: (ev: TspEvent) => void;
   onHello?: (reply: TspHelloReply) => void;
   onError?: (ev: TspEvent) => void;
   onNoTsp?: () => void;
}

export class TspClient {
   private parser = new PtyInputParser();
   private surfaceId: string;
   private seq = 0;
   private chunkSeq = 0;
   private maxApc = 65536;
   private maxCredits = 2;
   private inFlight = 0;
   private cols = process.stdout.columns || 120;
   private dark = true;
   private hour12 = false;
   private supportedFeatures = new Set<string>();
   private supportedKinds = new Set<string>();
   private checkoutShown = false;
   private helloReceived = false;
   private surfaceOpen = false;
   private closed = false;
   private rawModeEnabled = false;
   private escTimer: ReturnType<typeof setTimeout> | null = null;
   private helloTimer: ReturnType<typeof setTimeout> | null = null;
   private prevRoots: TspNode[] = [];
   private pendingRender: SurfaceRegions | null = null;
   private pendingOps: TspOp[] = [];
   private pendingBlobs: Array<{ mime: string; b64: string }> = [];
   private pendingStylesheets = new Map<string, string | null>();
   private callbacks: TspClientCallbacks;
   private appName: string;
   private appVer: string;
   private onDataBound: (chunk: Buffer) => void;

   constructor(surfaceId: string, callbacks: TspClientCallbacks, options: TspClientOptions = {}) {
      this.surfaceId = surfaceId;
      this.callbacks = callbacks;
      this.appName = options.app ?? 'agy';
      this.appVer = options.ver ?? '0.1.0';
      this.onDataBound = (chunk: Buffer) => this.handleStdin(chunk.toString('utf8'));
   }

   getCols(): number {
      return this.cols;
   }

   isDark(): boolean {
      return this.dark;
   }

   isHour12(): boolean {
      return this.hour12;
   }

   hasFeature(name: string): boolean {
      return this.supportedFeatures.has(name);
   }

   hasKind(kind: string): boolean {
      if (!this.helloReceived) return true;
      return this.supportedKinds.has(kind);
   }

   isCheckoutShown(): boolean {
      return this.checkoutShown;
   }

   isActive(): boolean {
      return this.surfaceOpen && !this.closed;
   }

   /**
    * Starts raw TTY mode, performs TSP hello handshake, and opens the surface.
    * Uses optimistic start when `TERM_PROGRAM=tern` (same as `omp`) to eliminate first-paint latency.
    */
   start(openOpts: SurfaceOpenOptions, initialRegions?: SurfaceRegions): void {
      if (process.env.TERN_TSP === '0' || !process.stdin.isTTY || !process.stdout.isTTY) {
         this.callbacks.onNoTsp?.();
         return;
      }

      // Enter raw mode before writing hello so replies are never echoed
      process.stdin.setRawMode(true);
      process.stdin.resume();
      this.rawModeEnabled = true;
      process.stdin.on('data', this.onDataBound);

      // Enable kitty keyboard protocol + bracketed paste
      this.writeRaw(KITTY_PUSH + BRACKETED_PASTE_ON);

      // Send hello + DA1 sentinel
      this.sendMessage('q', {
         q: 'hello',
         v: [1],
         app: this.appName,
         ver: this.appVer,
         features: ['edit', 'undo', 'send'],
      });
      this.writeRaw(DA1_QUERY);

      const optimistic = process.env.TERM_PROGRAM?.toLowerCase() === 'tern' && !process.env.TMUX;

      if (optimistic) {
         this.openSurface(openOpts);
         if (initialRegions) this.render(initialRegions);
      } else {
         // Wait for hello reply before opening surface
         this.pendingOpen = { openOpts, initialRegions };
      }

      this.helloTimer = setTimeout(() => {
         if (!this.helloReceived && !this.closed) {
            if (this.surfaceOpen) {
               this.sendMessage('x', { id: this.surfaceId, keep: false });
               this.surfaceOpen = false;
            }
            this.callbacks.onNoTsp?.();
         }
      }, 1200);
   }

   private pendingOpen: {
      openOpts: SurfaceOpenOptions;
      initialRegions?: SurfaceRegions;
   } | null = null;

   private openSurface(opts: SurfaceOpenOptions): void {
      if (this.surfaceOpen) return;
      this.surfaceOpen = true;
      this.sendMessage('o', {
         id: opts.id,
         mode: opts.mode ?? 'inline',
         title: opts.title ?? 'Antigravity',
         role: opts.role ?? 'omp.session',
         ...(opts.chat !== undefined ? { chat: opts.chat } : {}),
         ...(opts.font ? { font: opts.font } : {}),
         ...(opts.closable !== undefined ? { closable: opts.closable } : {}),
      });
      if (this.pendingBlobs.length > 0) {
         const queued = this.pendingBlobs;
         this.pendingBlobs = [];
         for (const blob of queued) {
            this.writeBlobFrames(blob.mime, blob.b64);
         }
      }
      if (this.pendingStylesheets.size > 0) {
         const sheets = [...this.pendingStylesheets.entries()];
         this.pendingStylesheets.clear();
         for (const [name, css] of sheets) {
            this.sendStylesheetMessage(name, css);
         }
      }
   }

   /**
    * Installs, replaces, or removes a surface-scoped CSS stylesheet (`s` verb).
    */
   sendStylesheet(name: string, css: string | null): void {
      const cleanName = sanitizeStylesheetName(name);
      if (!cleanName || this.closed) return;
      if (!this.surfaceOpen && this.pendingOpen) {
         this.pendingStylesheets.set(cleanName, css);
         return;
      }
      this.sendStylesheetMessage(cleanName, css);
   }

   private sendStylesheetMessage(name: string, css: string | null): void {
      this.sendMessage('s', {
         sf: this.surfaceId,
         name,
         css: css && css.length > 0 ? css : null,
      });
   }

   /**
    * Uploads binary data (e.g. SVG/PNG logo) as a content-addressed TSP blob (`b` verb)
    * and returns its lowercase hex SHA-256 digest.
    */
   sendBlob(mime: string, data: Buffer | Uint8Array | string): string {
      const bytes =
         typeof data === 'string'
            ? Buffer.from(data, 'utf8')
            : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const id = createHash('sha256')
         .update(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
         .digest('hex');
      if (this.closed) return id;
      const b64 = bytes.toString('base64');
      if (!this.surfaceOpen && this.pendingOpen) {
         this.pendingBlobs.push({ mime, b64 });
         return id;
      }
      this.writeBlobFrames(mime, b64);
      return id;
   }

   private writeBlobFrames(mime: string, b64: string): void {
      const limit = Math.max(4096, this.maxApc - 96);
      if (b64.length + mime.length + 16 <= limit) {
         this.writeRaw(`${ESC}_tsp;b;mime=${mime};${b64}${ST}`);
         return;
      }
      const cid = `b${(++this.chunkSeq).toString(36)}`;
      let offset = 0;
      let first = true;
      while (offset < b64.length) {
         const slice = b64.slice(offset, offset + limit);
         offset += slice.length;
         const more = offset < b64.length;
         const params = [
            `c=${cid}`,
            ...(more ? ['m=1'] : []),
            ...(first ? [`mime=${mime}`] : []),
         ].join(';');
         first = false;
         this.writeRaw(`${ESC}_tsp;b;${params};${slice}${ST}`);
      }
   }

   /**
    * Emits Tern's native program status (OSC 7501) and progress bar (OSC 9;4)
    * so tab spinners, Agents widget, inbox notifications, and close-guards work natively.
    */
   setProgramStatus(
      state: 'idle' | 'working' | 'done' | 'blocked',
      meta?: { app?: string; model?: string; tokens?: number }
   ): void {
      if (this.closed) return;
      if (state === 'working') {
         this.writeRaw(`${ESC}]9;4;3\x07`);
      } else if (state === 'idle' || state === 'done') {
         this.writeRaw(`${ESC}]9;4;0\x07`);
      }
      const app = sanitizeOscToken(meta?.app ?? this.appName);
      const parts = [`state=${state}`, `app=${app}`];
      if (meta?.model) {
         const cleanModel = sanitizeOscToken(meta.model);
         if (cleanModel) parts.push(`model=${cleanModel}`);
      }
      if (typeof meta?.tokens === 'number' && Number.isFinite(meta.tokens) && meta.tokens >= 0) {
         parts.push(`tokens=${Math.round(meta.tokens)}`);
      }
      this.writeRaw(`${ESC}]7501;${parts.join(':')}${ST}`);
   }

   /**
    * Copies text to the system clipboard via OSC 52.
    */
   copyToClipboard(text: string): void {
      if (this.closed) return;
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      this.writeRaw(`${ESC}]52;c;${b64}${ST}`);
   }

   setTitle(title: string): void {
      if (this.closed) return;
      // Standard OSC 0 sets pane title cleanly alongside TSP
      this.writeRaw(`${ESC}]0;${title.replace(/\p{Cc}/gu, '')}${ST}`);
   }

   render(regions: SurfaceRegions, extraOps?: TspOp[]): void {
      if (this.closed || !this.surfaceOpen) {
         if (this.pendingOpen) this.pendingOpen.initialRegions = regions;
         return;
      }

      if (extraOps && extraOps.length > 0) {
         this.pendingOps.push(...extraOps);
      }

      if (this.inFlight >= this.maxCredits) {
         // Fold renders while waiting for ack credits
         this.pendingRender = regions;
         return;
      }

      this.flushRender(regions);
   }

   sendOps(ops: TspOp[]): void {
      if (this.closed || !this.surfaceOpen || ops.length === 0) return;
      if (this.inFlight >= this.maxCredits) {
         this.pendingOps.push(...ops);
         return;
      }
      this.sendFrame(ops);
   }

   focus(nodeId: string | null): void {
      this.sendOps([['focus', nodeId]]);
   }

   reveal(nodeId: string, align: 'start' | 'end' | 'nearest' = 'nearest'): void {
      this.sendOps([['reveal', nodeId, align]]);
   }

   close(keep = false): void {
      if (this.closed) return;
      this.closed = true;

      if (this.helloTimer) clearTimeout(this.helloTimer);
      if (this.escTimer) clearTimeout(this.escTimer);

      if (this.surfaceOpen) {
         this.sendMessage('x', { id: this.surfaceId, keep });
         this.surfaceOpen = false;
      }

      this.writeRaw(BRACKETED_PASTE_OFF + KITTY_POP);

      process.stdin.off('data', this.onDataBound);
      if (this.rawModeEnabled && process.stdin.isTTY) {
         try {
            process.stdin.setRawMode(false);
         } catch {
            // ignore during shutdown
         }
         process.stdin.pause();
         this.rawModeEnabled = false;
      }
   }

   private flushRender(regions: SurfaceRegions): void {
      const nextRoots: TspNode[] = [];
      if (regions.main) nextRoots.push({ ...regions.main, id: 'main' });
      if (regions.dock) nextRoots.push({ ...regions.dock, id: 'dock' });
      if (regions.layer) nextRoots.push({ ...regions.layer, id: 'layer' });

      const ops = diffChildren(this.surfaceId, this.prevRoots, nextRoots);
      if (this.pendingOps.length > 0) {
         ops.push(...this.pendingOps);
         this.pendingOps = [];
      }
      this.prevRoots = nextRoots;

      if (ops.length > 0) {
         this.sendFrame(ops);
      }
   }

   private sendFrame(ops: TspOp[]): void {
      this.seq += 1;
      this.inFlight += 1;
      this.sendMessage('f', {
         sf: this.surfaceId,
         s: this.seq,
         ops,
      });
   }

   private sendMessage(verb: string, payload: Record<string, unknown>): void {
      const body = JSON.stringify(payload);
      const bytes = Buffer.from(body, 'utf8');
      const limit = Math.max(4096, this.maxApc - 64);

      if (bytes.length <= limit) {
         this.writeRaw(`${ESC}_tsp;${verb};${body}${ST}`);
         return;
      }

      // Chunk message per TSP transport spec: c=<id>;m=1; on all but last chunk
      const cid = `k${(++this.chunkSeq).toString(36)}`;
      let offset = 0;
      while (offset < bytes.length) {
         let end = Math.min(offset + limit, bytes.length);
         // Avoid starting next chunk with a key=value; shape (simple safety: back up if needed)
         const slice = bytes.subarray(offset, end).toString('utf8');
         const more = end < bytes.length;
         const params = more ? `c=${cid};m=1;` : `c=${cid};`;
         this.writeRaw(`${ESC}_tsp;${verb};${params}${slice}${ST}`);
         offset = end;
      }
   }

   private writeRaw(data: string): void {
      try {
         process.stdout.write(data);
      } catch {
         // ignore EPIPE during teardown
      }
   }

   private handleStdin(chunk: string): void {
      if (this.escTimer) {
         clearTimeout(this.escTimer);
         this.escTimer = null;
      }

      const items = this.parser.feed(chunk);
      for (const item of items) {
         this.dispatch(item);
      }

      if (this.parser.hasPendingEscape()) {
         this.escTimer = setTimeout(() => {
            this.escTimer = null;
            for (const item of this.parser.flushPendingEscape()) {
               this.dispatch(item);
            }
         }, 35);
      }
   }

   private dispatch(item: ReturnType<PtyInputParser['feed']>[number]): void {
      if (this.closed) return;

      if (item.type === 'tsp-reply') {
         const reply = item.payload as TspHelloReply;
         if (reply.r === 'hello') {
            this.helloReceived = true;
            if (this.helloTimer) {
               clearTimeout(this.helloTimer);
               this.helloTimer = null;
            }
            if (typeof reply.apc === 'number' && reply.apc >= 4096) this.maxApc = reply.apc;
            if (typeof reply.credits === 'number' && reply.credits >= 1)
               this.maxCredits = reply.credits;
            if (typeof reply.cols === 'number') this.cols = reply.cols;
            if (typeof reply.dark === 'boolean') this.dark = reply.dark;
            if (typeof reply.hour12 === 'boolean') this.hour12 = reply.hour12;
            if (Array.isArray(reply.features)) {
               this.supportedFeatures = new Set(reply.features);
            }
            if (Array.isArray(reply.kinds)) {
               this.supportedKinds = new Set(reply.kinds);
            }
            if (this.pendingOpen) {
               const { openOpts, initialRegions } = this.pendingOpen;
               this.pendingOpen = null;
               this.openSurface(openOpts);
               if (initialRegions) this.render(initialRegions);
            }
            this.callbacks.onHello?.(reply);
         }
         return;
      }

      if (item.type === 'da1') {
         if (!this.helloReceived) {
            if (this.helloTimer) {
               clearTimeout(this.helloTimer);
               this.helloTimer = null;
            }
            if (this.surfaceOpen) {
               this.sendMessage('x', { id: this.surfaceId, keep: false });
               this.surfaceOpen = false;
            }
            this.callbacks.onNoTsp?.();
         }
         return;
      }

      if (item.type === 'tsp-event') {
         const ev = item.payload;
         if (ev.ev === 'ack') {
            this.inFlight = Math.max(0, this.inFlight - 1);
            if (this.pendingRender && this.inFlight < this.maxCredits) {
               const next = this.pendingRender;
               this.pendingRender = null;
               this.flushRender(next);
            } else if (this.pendingOps.length > 0 && this.inFlight < this.maxCredits) {
               const ops = this.pendingOps;
               this.pendingOps = [];
               this.sendFrame(ops);
            }
            return;
         }
         if (ev.ev === 'resize' && typeof ev.cols === 'number') {
            this.cols = ev.cols;
         } else if (ev.ev === 'theme' && typeof ev.dark === 'boolean') {
            this.dark = ev.dark;
         } else if (ev.ev === 'features' && Array.isArray(ev.features)) {
            this.supportedFeatures = new Set(ev.features);
         } else if (ev.ev === 'checkout' && typeof ev.shown === 'boolean') {
            this.checkoutShown = ev.shown;
         } else if (ev.ev === 'error') {
            this.callbacks.onError?.(ev);
         }
         this.callbacks.onEvent(ev);
         return;
      }

      if (item.type === 'paste') {
         this.callbacks.onPaste(item.text);
         return;
      }

      if (item.type === 'key') {
         this.callbacks.onKey(item.key);
      }
   }
}

function sanitizeOscToken(raw: string): string {
   return raw
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[:;\p{Cc}]/gu, '');
}

function sanitizeStylesheetName(raw: string): string {
   return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}
