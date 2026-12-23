import { describe, expect, test } from 'bun:test';
import { TspClient } from '../src/tsp/client.ts';
import type { KeyEvent } from '../src/tsp/types.ts';

interface ParsedChunk {
   verb: string;
   params: Map<string, string>;
   body: string;
}

/** Mirrors Tern's splitter: params are the leading `key=value;` segments. */
function parseApcFrames(out: string): ParsedChunk[] {
   const frames: ParsedChunk[] = [];
   const esc = String.fromCharCode(27);
   const re = new RegExp(`${esc}_tsp;([^;]+);([\\s\\S]*?)${esc}\\\\`, 'g');
   let match: RegExpExecArray | null;
   while ((match = re.exec(out)) !== null) {
      let rest = match[2] ?? '';
      const params = new Map<string, string>();
      while (true) {
         const pm = /^([A-Za-z0-9_-]+)=([^;]*);/.exec(rest);
         if (!pm) break;
         params.set(pm[1] ?? '', pm[2] ?? '');
         rest = rest.slice(pm[0].length);
      }
      frames.push({ verb: match[1] ?? '', params, body: rest });
   }
   return frames;
}

function makeClient(onKey: (key: KeyEvent) => void = () => {}) {
   const client = new TspClient('acp', { onKey, onPaste: () => {}, onEvent: () => {} });
   const internal = client as unknown as {
      writeRaw: (data: string) => void;
      maxApc: number;
      surfaceOpen: boolean;
      onDataBound: (chunk: Buffer) => void;
      handleStdin: (chunk: string) => void;
      sendMessage: (verb: string, payload: Record<string, unknown>) => void;
   };
   const frames: string[] = [];
   internal.writeRaw = (data: string) => {
      frames.push(data);
   };
   return { client, internal, frames };
}

describe('TSP client stdin streaming', () => {
   test('split multibyte stdin across reads is not corrupted', () => {
      const keys: KeyEvent[] = [];
      const { internal } = makeClient(key => keys.push(key));
      const bytes = Buffer.from('Phần UI', 'utf8');
      // Cut inside the 3-byte 'ầ' (bytes 2..4) so the first read ends mid-character.
      internal.onDataBound(bytes.subarray(0, 3));
      internal.onDataBound(bytes.subarray(3));
      const text = keys.map(k => k.text ?? '').join('');
      expect(text).toBe('Phần UI');
      expect(text.includes('\ufffd')).toBe(false);
   });
});

describe('TSP client chunked message framing', () => {
   test('large frame chunks keep UTF-8 intact, avoid param-shaped starts, and reassemble', () => {
      const { internal, frames } = makeClient();
      internal.maxApc = 4096;
      // Body prefix is `{"t":"` (6 bytes). Place a 3-byte character across byte
      // 4096 (the old raw cut) and align `a=b;` at byte 8192 (the next cut).
      const filler = 'x'.repeat(4088) + 'ầ' + 'xxx' + 'a=b;'.repeat(1023) + 'a=b;'.repeat(20);
      const payload = { t: filler };
      internal.sendMessage('f', payload);

      const parsed = parseApcFrames(frames.join(''));
      expect(parsed.length).toBeGreaterThan(1);
      expect(parsed.every(f => f.verb === 'f')).toBe(true);

      const first = parsed[0];
      const last = parsed[parsed.length - 1];
      expect(first?.params.get('m')).toBe('1');
      expect(last?.params.has('m')).toBe(false);
      const id = first?.params.get('c');
      expect(id).toBeTruthy();
      for (const chunk of parsed) {
         expect(chunk.params.get('c')).toBe(id);
         for (const key of chunk.params.keys()) expect(['c', 'm']).toContain(key);

         // Every chunk body must be valid UTF-8 on its own (no split character).
         const bytes = new TextEncoder().encode(chunk.body);
         const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
         expect(decoded).toBe(chunk.body);
         expect(chunk.body.includes('\ufffd')).toBe(false);

         // A chunk must never lead with a parameter-shaped segment.
         expect(/^[A-Za-z0-9_-]+=[!-:<-~]*;/.test(chunk.body)).toBe(false);
      }

      const body = parsed.map(c => c.body).join('');
      expect(body).toBe(JSON.stringify(payload));
      expect(() => JSON.parse(body)).not.toThrow();
   });
});

describe('TSP client ACK coalescing', () => {
   test('a coalesced ack credits every covered frame', () => {
      const { client, internal, frames } = makeClient();
      internal.surfaceOpen = true;

      client.sendOps([['focus', 'a']]);
      client.sendOps([['focus', 'b']]);
      expect(frames.length).toBe(2);

      // Tern coalesces acks to the highest drawn sequence: `s: 2` covers frames 1 and 2.
      internal.handleStdin('\x1b_tsp;e;{"ev":"ack","sf":"acp","s":2}\x1b\\');

      client.sendOps([['focus', 'c']]);
      client.sendOps([['focus', 'd']]);
      expect(frames.length).toBe(4);

      const seqs = parseApcFrames(frames.join(''))
         .filter(f => f.verb === 'f')
         .map(f => (JSON.parse(f.body) as { s: number }).s);
      expect(seqs).toEqual([1, 2, 3, 4]);
   });

   test('a stale ack does not return credits for frames already in flight', () => {
      const { client, internal, frames } = makeClient();
      internal.surfaceOpen = true;

      client.sendOps([['focus', 'a']]);
      client.sendOps([['focus', 'b']]);
      internal.handleStdin('\x1b_tsp;e;{"ev":"ack","sf":"acp","s":2}\x1b\\');
      // A duplicate ack for an older frame must not free extra credits.
      internal.handleStdin('\x1b_tsp;e;{"ev":"ack","sf":"acp","s":1}\x1b\\');

      client.sendOps([['focus', 'c']]);
      client.sendOps([['focus', 'd']]);
      client.sendOps([['focus', 'e']]);
      // Only two frames may be outstanding at maxCredits=2: frames 3 and 4 went out, 5 waits.
      const seqs = parseApcFrames(frames.join(''))
         .filter(f => f.verb === 'f')
         .map(f => (JSON.parse(f.body) as { s: number }).s);
      expect(seqs).toEqual([1, 2, 3, 4]);
   });
});
