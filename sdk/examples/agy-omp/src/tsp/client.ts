import {
   blobId,
   connect,
   Node,
   type ConnectOptions,
   type JsonObject,
   type Key,
   type Op,
   type Renderable,
   type Session,
   type Surface,
   type TermInput,
   type TermOutput,
   type TspEvent as SdkTspEvent,
} from '../../../../typescript/src/index.ts';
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

/** Runtime overrides for tests and hosts embedding the client. */
export interface TspClientRuntimeOptions extends TspClientOptions {
   input?: TermInput;
   output?: TermOutput;
   env?: ConnectOptions['env'];
   timeoutMs?: number;
   exitHooks?: boolean;
}

export interface TspClientCallbacks {
   onKey: (key: KeyEvent) => void;
   onPaste: (text: string) => void;
   onEvent: (ev: TspEvent) => void;
   onHello?: (reply: TspHelloReply) => void;
   onError?: (ev: TspEvent) => void;
   onNoTsp?: () => void;
}

/** Converts the example's wire-shaped node into an SDK node, keeping explicit ids. */
function toSdkNode(node: TspNode, parentId?: string): Node {
   const props: Record<string, unknown> = { ...node.p };
   if (parentId !== undefined && node.id.startsWith(`${parentId}.`)) {
      props['key'] = node.id.slice(parentId.length + 1);
   }
   const children = (node.c ?? []).map(child => toSdkNode(child, node.id));
   return new Node(node.k, props as JsonObject, children);
}

function toRenderable(regions: SurfaceRegions): Renderable {
   const view: { main?: Node; dock?: Node; layer?: Node } = {};
   if (regions.main) view.main = toSdkNode(regions.main);
   if (regions.dock) view.dock = toSdkNode(regions.dock);
   if (regions.layer) view.layer = toSdkNode(regions.layer);
   return view;
}

/**
 * Thin adapter over `@stencil-hq/tern`'s `Session`, `Surface`, `InputParser`,
 * `KeyDecoder`, `View`/`Tree` and wire encoder. All TSP hello/open framing,
 * key decoding, view diffing, flow control and teardown live in the SDK.
 */
export class TspClient {
   private session: Session | null = null;
   private surface: Surface | null = null;
   private connecting = false;
   private closed = false;
   private checkoutShown = false;
   private surfaceId: string;
   private pendingOpen: SurfaceOpenOptions | null = null;
   private queue: Array<(session: Session, surface: Surface) => void> = [];
   private callbacks: TspClientCallbacks;
   private options: TspClientRuntimeOptions;
   private output: TermOutput;
   private appName: string;
   private appVer: string;

   constructor(
      surfaceId: string,
      callbacks: TspClientCallbacks,
      options: TspClientRuntimeOptions = {}
   ) {
      this.surfaceId = surfaceId;
      this.callbacks = callbacks;
      this.options = options;
      this.output = options.output ?? process.stdout;
      this.appName = options.app ?? 'agy';
      this.appVer = options.ver ?? '0.1.0';
   }

   getCols(): number {
      return this.session?.caps.cols ?? this.output.columns ?? 120;
   }

   isDark(): boolean {
      return this.session?.caps.dark ?? true;
   }

   isHour12(): boolean {
      return this.session?.caps.hour12 ?? false;
   }

   hasFeature(name: string): boolean {
      return this.session?.caps.features.includes(name) ?? false;
   }

   hasKind(kind: string): boolean {
      if (!this.session) return true;
      return this.session.caps.kinds.includes(kind);
   }

   isCheckoutShown(): boolean {
      return this.checkoutShown;
   }

   isActive(): boolean {
      return Boolean(
         this.session &&
         this.surface &&
         !this.surface.closed &&
         !this.session.closed &&
         !this.closed
      );
   }

   /**
    * Connects to Tern through the SDK session (hello handshake, raw mode,
    * terminal capabilities) and opens the TSP surface. Queued renders, blobs
    * and stylesheets are replayed in order once the session is ready.
    */
   start(openOpts: SurfaceOpenOptions, initialRegions?: SurfaceRegions): void {
      if (this.closed || this.connecting || this.session) return;
      const env = this.options.env ?? process.env;
      const input = this.options.input ?? (process.stdin as unknown as TermInput);
      const output = this.options.output ?? (process.stdout as unknown as TermOutput);
      this.output = output;

      if (env['TERN_TSP'] === '0' || !input.isTTY || !output.isTTY) {
         this.callbacks.onNoTsp?.();
         return;
      }

      this.pendingOpen = openOpts;
      if (initialRegions) this.render(initialRegions);
      this.connecting = true;
      void this.openSession(input, output, env);
   }

   private async openSession(
      input: TermInput,
      output: TermOutput,
      env: ConnectOptions['env']
   ): Promise<void> {
      let session: Session | null;
      try {
         session = await connect({
            app: this.appName,
            version: this.appVer,
            features: ['edit', 'undo', 'send'] as const,
            input,
            output,
            env,
            ...(this.options.timeoutMs !== undefined ? { timeout: this.options.timeoutMs } : {}),
            ...(this.options.exitHooks !== undefined ? { exitHooks: this.options.exitHooks } : {}),
         });
      } catch (err) {
         this.connecting = false;
         if (!this.closed) {
            this.callbacks.onError?.({
               ev: 'error',
               msg: err instanceof Error ? err.message : String(err),
            });
            this.callbacks.onNoTsp?.();
         }
         return;
      }

      this.connecting = false;
      if (this.closed) {
         if (session) void session.close().catch(() => {});
         return;
      }
      if (!session) {
         this.callbacks.onNoTsp?.();
         return;
      }

      this.session = session;
      const open = this.pendingOpen;
      this.pendingOpen = null;
      if (open) this.openSurface(session, open);

      const queued = this.queue.splice(0);
      const surface = this.surface;
      if (surface) {
         for (const fn of queued) {
            if (this.closed) break;
            try {
               fn(session, surface);
            } catch (err) {
               this.callbacks.onError?.({
                  ev: 'error',
                  msg: err instanceof Error ? err.message : String(err),
               });
            }
         }
      }

      const caps = session.caps;
      this.callbacks.onHello?.({
         r: 'hello',
         v: 1,
         term: caps.term,
         ver: caps.ver,
         kinds: [...caps.kinds],
         features: [...caps.features],
         apc: caps.apc,
         credits: caps.credits,
         cols: caps.cols,
         cell: { w: caps.cell.w, h: caps.cell.h },
         dark: caps.dark,
         hour12: caps.hour12,
      });
      void this.readLoop(session);
   }

   private openSurface(session: Session, opts: SurfaceOpenOptions): void {
      const id = opts.id || this.surfaceId;
      this.surfaceId = id;
      this.surface = session.open({
         id,
         mode: opts.mode ?? 'inline',
         ...(opts.title !== undefined ? { title: opts.title } : {}),
         ...(opts.role !== undefined ? { role: opts.role } : {}),
         ...(opts.chat !== undefined ? { chat: opts.chat } : {}),
         ...(opts.font !== undefined ? { font: opts.font } : {}),
         ...(opts.closable !== undefined ? { closable: opts.closable } : {}),
         ...(opts.listen !== undefined ? { listen: opts.listen } : {}),
         ...(opts.adopt !== undefined ? { adopt: opts.adopt } : {}),
      });
   }

   private runOrQueue(fn: (session: Session, surface: Surface) => void): void {
      if (this.closed) return;
      if (this.session && this.surface) {
         fn(this.session, this.surface);
         return;
      }
      this.queue.push(fn);
   }

   /** Installs, replaces, or removes a surface-scoped CSS stylesheet (`s` verb). */
   sendStylesheet(name: string, css: string | null): void {
      const cleanName = sanitizeStylesheetName(name);
      if (!cleanName || this.closed) return;
      const cleanCss = css && css.length > 0 ? css : null;
      this.runOrQueue((_session, surface) => surface.stylesheet(cleanName, cleanCss));
   }

   /**
    * Uploads binary data (e.g. SVG/PNG logo) as a content-addressed TSP blob (`b` verb)
    * and returns its lowercase hex SHA-256 digest.
    */
   sendBlob(mime: string, data: Buffer | Uint8Array | string): string {
      const bytes =
         typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      const id = blobId(bytes);
      if (this.closed) return id;
      this.runOrQueue(session => {
         session.blob(bytes, mime);
      });
      return id;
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

   /** Copies text to the system clipboard via OSC 52. */
   copyToClipboard(text: string): void {
      if (this.closed) return;
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      this.writeRaw(`${ESC}]52;c;${b64}${ST}`);
   }

   setTitle(title: string): void {
      if (this.closed) return;
      this.writeRaw(`${ESC}]0;${title.replace(/\p{Cc}/gu, '')}${ST}`);
   }

   render(regions: SurfaceRegions, extraOps?: TspOp[]): void {
      if (this.closed) return;
      const view = toRenderable(regions);
      this.runOrQueue((_session, surface) => {
         surface.render(view);
         if (extraOps && extraOps.length > 0) {
            surface.send(extraOps as unknown as Op[]);
         }
      });
   }

   sendOps(ops: TspOp[]): void {
      if (this.closed || ops.length === 0) return;
      this.runOrQueue((_session, surface) => surface.send(ops as unknown as Op[]));
   }

   focus(nodeId: string | null): void {
      this.runOrQueue((_session, surface) => surface.focus(nodeId));
   }

   reveal(nodeId: string, align: 'start' | 'end' | 'nearest' = 'nearest'): void {
      this.runOrQueue((_session, surface) => surface.reveal(nodeId, align));
   }

   close(keep = false): void {
      if (this.closed) return;
      this.closed = true;
      this.connecting = false;
      this.queue = [];

      const surface = this.surface;
      this.surface = null;
      if (surface) {
         try {
            void surface.close({ keep }).catch(() => {});
         } catch {
            // ignore teardown errors
         }
      }

      const session = this.session;
      this.session = null;
      if (session) void session.close().catch(() => {});
   }

   private writeRaw(data: string): void {
      try {
         this.output.write(data);
      } catch {
         // ignore EPIPE during teardown
      }
   }

   private async readLoop(session: Session): Promise<void> {
      try {
         for await (const input of session) {
            if (this.closed) return;
            if (input.type === 'key') this.handleSdkKey(input.key);
            else if (input.type === 'event') this.handleSdkEvent(input.event);
            // OSC 5522 clipboard replies are not paste input; this client does not request them.
         }
      } catch (err) {
         if (!this.closed) {
            this.callbacks.onError?.({
               ev: 'error',
               msg: err instanceof Error ? err.message : String(err),
            });
         }
      }
   }

   private handleSdkKey(key: Key): void {
      if (key.name === 'paste') {
         this.callbacks.onPaste(key.text ?? '');
         return;
      }
      const name =
         key.name === 'page_up' ? 'pageup' : key.name === 'page_down' ? 'pagedown' : key.name;
      const event: KeyEvent = {
         name,
         ctrl: key.ctrl,
         alt: key.alt,
         shift: key.shift,
         meta: key.meta,
      };
      if (key.text !== undefined) event.text = key.text;
      this.callbacks.onKey(event);
   }

   private handleSdkEvent(event: SdkTspEvent): void {
      const raw = event.raw as unknown as TspEvent;
      if (raw.ev === 'checkout' && typeof raw.shown === 'boolean') {
         this.checkoutShown = raw.shown;
      }
      if (raw.ev === 'error') this.callbacks.onError?.(raw);
      this.callbacks.onEvent(raw);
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
