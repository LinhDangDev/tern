import { describe, expect, test } from 'bun:test';
import type { TspNode } from '../src/tsp/types.ts';
import {
   createTspHarness,
   parseApcFrames,
   startConnected,
   tspFrame,
   type TspHarness,
   waitFor,
} from './fake-tern.ts';

function node(
   id: string,
   kind: string,
   props: Record<string, unknown> = {},
   children: TspNode[] = []
): TspNode {
   return {
      id,
      k: kind,
      ...(Object.keys(props).length > 0 ? { p: props } : {}),
      ...(children.length > 0 ? { c: children } : {}),
   };
}

interface FrameBody {
   sf: string;
   s: number;
   ops: unknown[][];
}

function framesOf(harness: TspHarness): FrameBody[] {
   return parseApcFrames(harness.output.text())
      .filter(frame => frame.verb === 'f')
      .map(frame => JSON.parse(frame.body) as FrameBody);
}

describe('TspClient rendering through the Tern SDK View/Surface', () => {
   test('emits text append ops when streamed markdown grows by a suffix', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      harness.output.clear();

      harness.client.render({
         main: node('main', 'col', {}, [node('main.m1', 'md', { text: 'Hello', stream: true })]),
      });
      const first = framesOf(harness);
      expect(first.length).toBe(1);
      expect(first[0]?.s).toBe(1);
      expect(first[0]?.ops[0]?.[0]).toBe('add');
      expect(first[0]?.ops[0]?.[1]).toBe('main');
      expect(first[0]?.ops[0]?.[2]).toBe('acp');

      harness.output.clear();
      harness.client.render({
         main: node('main', 'col', {}, [
            node('main.m1', 'md', { text: 'Hello world!', stream: true }),
         ]),
      });
      const second = framesOf(harness);
      expect(second.length).toBe(1);
      expect(second[0]?.s).toBe(2);
      expect(second[0]?.ops).toEqual([['text', 'main.m1', 'append', ' world!']]);
      harness.client.close(false);
   });

   test('deletes removed props and replaces removed children with new ones', async () => {
      const harness = createTspHarness();
      await startConnected(harness);

      harness.client.render({
         main: node('main', 'col', {}, [node('main.a', 'md', { text: 'hi', stream: true })]),
      });
      harness.output.clear();
      harness.client.render({
         main: node('main', 'col', {}, [node('main.a', 'md', { text: 'hi' })]),
      });
      const propFrames = framesOf(harness);
      expect(propFrames[0]?.ops).toEqual([['set', 'main.a', { stream: null }]]);
      harness.input.emit(tspFrame('e', { ev: 'ack', sf: 'acp', s: 2 }));

      harness.output.clear();
      harness.client.render({
         main: node('main', 'col', {}, [node('main.b', 'md', { text: 'two' })]),
      });
      const childFrames = framesOf(harness);
      expect(childFrames[0]?.ops[0]).toEqual(['del', 'main.a']);
      expect(childFrames[0]?.ops[1]?.[0]).toBe('add');
      expect(childFrames[0]?.ops[1]?.[1]).toBe('main.b');
      expect(childFrames[0]?.ops[1]?.[2]).toBe('main');
      expect(childFrames[0]?.ops[1]?.[3]).toBeNull();
      harness.client.close(false);
   });

   test('sends focus and reveal ops in frames', async () => {
      const harness = createTspHarness();
      await startConnected(harness);

      harness.output.clear();
      harness.client.focus('dock.composer.line.input');
      expect(framesOf(harness).at(-1)?.ops).toEqual([['focus', 'dock.composer.line.input']]);

      harness.output.clear();
      harness.client.reveal('main.tool:1', 'end');
      expect(framesOf(harness).at(-1)?.ops).toEqual([['reveal', 'main.tool:1', 'end']]);
      harness.client.close(false);
   });

   test('queues stylesheets during handshake, flushes after open, and removes with css null', async () => {
      const harness = createTspHarness({ autoHello: false });
      harness.client.start({ id: 'acp', mode: 'inline' });
      harness.client.sendStylesheet('agy-omp', '.card { opacity: 1; }');
      harness.client.sendStylesheet('!!!', 'ignored');
      harness.replyHello();
      await waitFor(() => harness.hellos.length === 1);

      const frames = parseApcFrames(harness.output.text());
      const styles = frames
         .filter(frame => frame.verb === 's')
         .map(frame => JSON.parse(frame.body) as Record<string, unknown>);
      expect(styles).toEqual([{ sf: 'acp', name: 'agy-omp', css: '.card { opacity: 1; }' }]);
      const openIdx = frames.findIndex(frame => frame.verb === 'o');
      const styleIdx = frames.findIndex(frame => frame.verb === 's');
      expect(openIdx).toBeGreaterThanOrEqual(0);
      expect(styleIdx).toBeGreaterThan(openIdx);

      harness.output.clear();
      harness.client.sendStylesheet('agy-omp', null);
      const removal = parseApcFrames(harness.output.text())
         .filter(frame => frame.verb === 's')
         .map(frame => JSON.parse(frame.body) as Record<string, unknown>);
      expect(removal).toEqual([{ sf: 'acp', name: 'agy-omp' }]);
      harness.client.close(false);
   });
});
