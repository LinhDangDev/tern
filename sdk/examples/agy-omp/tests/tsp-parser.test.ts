import { describe, expect, test } from 'bun:test';
import {
   createTspHarness,
   osc877Frame,
   parseApcFrames,
   startConnected,
   tspFrame,
   waitFor,
} from './fake-tern.ts';

describe('TspClient input through the Tern SDK session', () => {
   test('performs the SDK hello handshake and opens the surface', async () => {
      const harness = createTspHarness();
      await startConnected(harness);

      expect(harness.hellos.length).toBe(1);
      expect(harness.hellos[0]?.term).toBe('tern');
      expect(harness.client.hasFeature('styles')).toBe(true);
      const frames = parseApcFrames(harness.output.text());
      const open = frames.find(frame => frame.verb === 'o');
      expect(open).toBeDefined();
      expect(JSON.parse(open?.body ?? '{}')).toMatchObject({
         id: 'acp',
         mode: 'inline',
         title: 'Antigravity',
         role: 'omp.session',
      });
      harness.client.close(false);
   });

   test('a DA1 answer before hello reports no TSP', async () => {
      const harness = createTspHarness({ autoHello: false });
      harness.output.onWrite = text => {
         if (text === '\x1b[c') queueMicrotask(() => harness.input.emit('\x1b[?62;52;c'));
      };
      harness.client.start({ id: 'acp', mode: 'inline' });

      await waitFor(() => harness.noTsp() > 0);
      expect(harness.hellos.length).toBe(0);
   });

   test('non-TTY hosts report no TSP synchronously', () => {
      const harness = createTspHarness({ isTTY: false });
      harness.client.start({ id: 'acp', mode: 'inline' });
      expect(harness.noTsp()).toBe(1);
   });

   test('parses Windows ConPTY OSC 877 TSP events with ST and BEL', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      harness.input.emit(
         osc877Frame('e', { ev: 'action', id: 'b1', act: 'open-model' }) +
            osc877Frame('e', { ev: 'action', id: 'b2', act: 'open-mode' }, true)
      );

      await waitFor(() => harness.events.length === 2);
      expect(harness.events).toEqual([
         { ev: 'action', id: 'b1', act: 'open-model' },
         { ev: 'action', id: 'b2', act: 'open-mode' },
      ]);
      harness.client.close(false);
   });

   test('reassembles chunked OSC 877 frames split across reads', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      const payload = {
         ev: 'edit',
         id: 'dock.composer.draft',
         from: 0,
         to: 0,
         text: 'Phần',
         cursor: 4,
         len: 0,
      };
      const frame = osc877Frame('e', payload);
      const bytes = new TextEncoder().encode(frame);
      const prefix = new TextEncoder().encode(frame.slice(0, frame.indexOf('ầ'))).length;
      const cut = prefix + 1;

      harness.input.emit(bytes.slice(0, cut));
      harness.input.emit(bytes.slice(cut));

      await waitFor(() => harness.events.length === 1);
      expect(harness.events[0]).toEqual(payload);
      harness.client.close(false);
   });

   test('decodes Kitty CSI u Shift+Enter and Ctrl+M through the SDK KeyDecoder', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      harness.input.emit('\x1b[13;2u\x1b[109;5u');

      await waitFor(() => harness.keys.length === 2);
      expect(harness.keys).toEqual([
         { name: 'enter', ctrl: false, alt: false, shift: true, meta: false },
         { name: 'm', ctrl: true, alt: false, shift: false, meta: false },
      ]);
      harness.client.close(false);
   });

   test('decodes Vietnamese text and bracketed paste atomically via the SDK', async () => {
      const harness = createTspHarness();
      await startConnected(harness);
      harness.input.emit('Phần UI\x1b[200~line1\nline2\x1b[201~');

      await waitFor(() => harness.pastes.length === 1);
      expect(harness.keys.map(key => key.text ?? '').join('')).toBe('Phần UI');
      expect(harness.pastes).toEqual(['line1\nline2']);
      harness.client.close(false);
   });

   test('reports SDK hello failures through onNoTsp', async () => {
      const harness = createTspHarness({ autoHello: false, timeoutMs: 30 });
      harness.client.start({ id: 'acp', mode: 'inline' });

      await waitFor(() => harness.noTsp() > 0);
      expect(harness.client.isActive()).toBe(false);
      // An explicit hello reply after the timeout is harmless.
      harness.replyHello();
      harness.input.emit(tspFrame('e', { ev: 'theme', dark: false }));
      expect(harness.hellos.length).toBe(0);
   });
});
