import { describe, expect, test } from 'bun:test';
import {
   createTspHarness,
   parseApcFrames,
   startConnected,
   tspFrame,
   type TspHarness,
   waitFor,
} from './fake-tern.ts';

interface FrameBody {
   sf: string;
   s: number;
   ops: unknown[][];
}

interface WireNodeBody {
   id: string;
   k: string;
   p?: Record<string, unknown>;
   c?: WireNodeBody[];
}

function frameBodies(harness: TspHarness): FrameBody[] {
   return parseApcFrames(harness.output.text())
      .filter(frame => frame.verb === 'f')
      .map(frame => JSON.parse(frame.body) as FrameBody);
}

describe('TspClient through the SDK session', () => {
   test('split multibyte stdin across reads is not corrupted', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      const bytes = new TextEncoder().encode('Phần UI');
      harness.input.emit(bytes.slice(0, 3));
      harness.input.emit(bytes.slice(3));

      await waitFor(() => harness.keys.map(key => key.text ?? '').join('') === 'Phần UI');
      const text = harness.keys.map(key => key.text ?? '').join('');
      expect(text).toBe('Phần UI');
      expect(text.includes('\ufffd')).toBe(false);
      harness.client.close(false);
   });
});

describe('TspClient SDK wire chunking', () => {
   test('large frames keep UTF-8 intact, avoid parameter-shaped chunk starts, and reassemble', async () => {
      const harness = createTspHarness({ hello: { apc: 4096 } });
      await startConnected(harness);
      harness.output.clear();

      const filler = 'x'.repeat(4088) + 'ầ' + 'xxx' + 'a=b;'.repeat(1023) + 'a=b;'.repeat(20);
      harness.client.render({
         main: {
            id: 'main',
            k: 'col',
            c: [{ id: 'main.m1', k: 'md', p: { text: filler } }],
         },
      });

      const frames = parseApcFrames(harness.output.text()).filter(frame => frame.verb === 'f');
      expect(frames.length).toBeGreaterThan(1);
      const id = frames[0]?.params.get('c');
      expect(id).toBeTruthy();
      expect(frames[0]?.params.get('m')).toBe('1');
      expect(frames.at(-1)?.params.has('m')).toBe(false);

      for (const chunk of frames) {
         expect(chunk.params.get('c')).toBe(id);
         for (const key of chunk.params.keys()) expect(['c', 'm']).toContain(key);
         const bytes = new TextEncoder().encode(chunk.body);
         expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(chunk.body);
         expect(chunk.body.includes('\ufffd')).toBe(false);
         expect(/^[A-Za-z0-9_-]+=[!-:<-~]*;/.test(chunk.body)).toBe(false);
      }

      const joined = frames.map(frame => frame.body).join('');
      const body = JSON.parse(joined) as FrameBody;
      expect(body.s).toBe(1);
      expect(body.ops[0]?.[0]).toBe('add');
      const root = body.ops[0]?.[4] as WireNodeBody;
      expect(root.k).toBe('col');
      expect(root.c?.[0]?.p?.['text']).toBe(filler);
      harness.client.close(false);
   });
});

describe('TspClient SDK flow control', () => {
   test('a coalesced ack credits every covered frame and stale acks are ignored', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      harness.output.clear();

      harness.client.render({
         main: { id: 'main', k: 'col', c: [{ id: 'main.t', k: 'text', p: { text: 'x' } }] },
      });
      harness.client.sendOps([['focus', 'a']]);
      harness.client.sendOps([['focus', 'b']]);
      harness.client.sendOps([['settle', 'x']]);

      const seqs = () => frameBodies(harness).map(body => body.s);
      expect(seqs()).toEqual([1, 2]);

      // Tern coalesces acks to the highest drawn sequence: `s: 2` covers frames 1 and 2.
      harness.input.emit(tspFrame('e', { ev: 'ack', sf: 'acp', s: 2 }));
      await waitFor(() => seqs().length === 3);
      expect(seqs()).toEqual([1, 2, 3]);
      expect(frameBodies(harness)[2]?.ops).toEqual([
         ['focus', 'b'],
         ['settle', 'x'],
      ]);

      harness.client.sendOps([['focus', 'c']]);
      harness.client.sendOps([['focus', 'd']]);
      expect(seqs()).toEqual([1, 2, 3, 4]);

      // A duplicate ack for an older frame must not free extra credits.
      harness.input.emit(tspFrame('e', { ev: 'ack', sf: 'acp', s: 1 }));
      expect(seqs()).toEqual([1, 2, 3, 4]);

      harness.input.emit(tspFrame('e', { ev: 'ack', sf: 'acp', s: 4 }));
      await waitFor(() => seqs().length === 5);
      expect(seqs()).toEqual([1, 2, 3, 4, 5]);
      expect(frameBodies(harness)[4]?.ops).toEqual([['focus', 'd']]);
      harness.client.close(false);
   });
});
