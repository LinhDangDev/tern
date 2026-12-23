import { KINDS } from '../../../typescript/src/index.ts';
import { TspClient } from '../src/tsp/client.ts';
import type { KeyEvent, SurfaceOpenOptions, TspEvent, TspHelloReply } from '../src/tsp/types.ts';

export const HELLO_REPLY = {
   r: 'hello',
   v: 1,
   term: 'tern',
   ver: '1.0.2',
   kinds: [...KINDS],
   features: ['inline', 'blobs', 'styles', 'images', 'edit', 'undo', 'send'],
   apc: 65536,
   credits: 2,
   cols: 120,
   cell: { w: 8, h: 16 },
   dark: true,
   reduceMotion: false,
   hour12: false,
};

export function tspFrame(verb: string, body: unknown): string {
   return `\x1b_tsp;${verb};${JSON.stringify(body)}\x1b\\`;
}

export function osc877Frame(verb: string, body: unknown, bel = false): string {
   return `\x1b]877;tsp;${verb};${JSON.stringify(body)}${bel ? '\x07' : '\x1b\\'}`;
}

export interface ParsedApcFrame {
   verb: string;
   params: Map<string, string>;
   body: string;
}

/** Splits APC frames the way Tern's input parser does: leading `key=value;` params. */
export function parseApcFrames(text: string): ParsedApcFrame[] {
   const frames: ParsedApcFrame[] = [];
   const esc = String.fromCharCode(27);
   const re = new RegExp(`${esc}_tsp;([^;]+);([\\s\\S]*?)${esc}\\\\`, 'g');
   let match: RegExpExecArray | null;
   while ((match = re.exec(text)) !== null) {
      let rest = match[2] ?? '';
      const params = new Map<string, string>();
      for (;;) {
         const pm = /^([A-Za-z0-9_-]+)=([^;]*);/.exec(rest);
         if (!pm) break;
         params.set(pm[1] ?? '', pm[2] ?? '');
         rest = rest.slice(pm[0].length);
      }
      frames.push({ verb: match[1] ?? '', params, body: rest });
   }
   return frames;
}

export class FakeTermInput {
   isTTY: boolean;
   isRaw = false;
   rawModes: boolean[] = [];
   private readonly listeners = new Set<(chunk: Uint8Array | string) => void>();

   constructor(isTTY = true) {
      this.isTTY = isTTY;
   }

   on(event: 'data', listener: (chunk: Uint8Array | string) => void): this {
      if (event === 'data') this.listeners.add(listener);
      return this;
   }

   off(event: 'data', listener: (chunk: Uint8Array | string) => void): this {
      if (event === 'data') this.listeners.delete(listener);
      return this;
   }

   setRawMode(mode: boolean): this {
      this.rawModes.push(mode);
      this.isRaw = mode;
      return this;
   }

   resume(): void {
      // no-op for the fake tty
   }

   pause(): void {
      // no-op for the fake tty
   }

   emit(chunk: Uint8Array | string): void {
      for (const listener of this.listeners) listener(chunk);
   }
}

export class FakeTermOutput {
   isTTY = true;
   columns: number;
   writes: string[] = [];
   onWrite: ((text: string) => void) | undefined;

   constructor(columns = 120) {
      this.columns = columns;
   }

   write(data: Uint8Array | string): boolean {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
      this.writes.push(text);
      this.onWrite?.(text);
      return true;
   }

   text(): string {
      return this.writes.join('');
   }

   clear(): void {
      this.writes.length = 0;
   }
}

export interface TspHarness {
   input: FakeTermInput;
   output: FakeTermOutput;
   client: TspClient;
   keys: KeyEvent[];
   pastes: string[];
   events: TspEvent[];
   hellos: TspHelloReply[];
   errors: TspEvent[];
   noTsp: () => number;
   replyHello: (overrides?: Record<string, unknown>) => void;
}

export interface TspHarnessOptions {
   autoHello?: boolean;
   hello?: Record<string, unknown>;
   isTTY?: boolean;
   columns?: number;
   timeoutMs?: number;
}

export function createTspHarness(options: TspHarnessOptions = {}): TspHarness {
   const input = new FakeTermInput(options.isTTY ?? true);
   const output = new FakeTermOutput(options.columns ?? 120);
   const keys: KeyEvent[] = [];
   const pastes: string[] = [];
   const events: TspEvent[] = [];
   const hellos: TspHelloReply[] = [];
   const errors: TspEvent[] = [];
   let noTspCount = 0;

   const client = new TspClient(
      'acp',
      {
         onKey: key => keys.push(key),
         onPaste: text => pastes.push(text),
         onEvent: event => events.push(event),
         onHello: reply => hellos.push(reply),
         onError: event => errors.push(event),
         onNoTsp: () => {
            noTspCount += 1;
         },
      },
      {
         app: 'agy',
         ver: '0.1.0',
         input,
         output,
         env: {},
         timeoutMs: options.timeoutMs ?? 500,
      }
   );

   const replyHello = (overrides: Record<string, unknown> = {}): void => {
      input.emit(tspFrame('r', { ...HELLO_REPLY, ...options.hello, ...overrides }));
   };

   if (options.autoHello !== false) {
      output.onWrite = text => {
         if (text.includes('tsp;q;')) queueMicrotask(() => replyHello());
      };
   }

   return {
      input,
      output,
      client,
      keys,
      pastes,
      events,
      hellos,
      errors,
      noTsp: () => noTspCount,
      replyHello,
   };
}

export async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
   const started = Date.now();
   while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 2);
      await promise;
   }
}

const DEFAULT_OPEN: SurfaceOpenOptions = {
   id: 'acp',
   mode: 'inline',
   title: 'Antigravity',
   role: 'omp.session',
};

export async function startConnected(
   harness: TspHarness,
   open: SurfaceOpenOptions = DEFAULT_OPEN
): Promise<void> {
   harness.client.start(open);
   await waitFor(() => harness.hellos.length > 0);
}
