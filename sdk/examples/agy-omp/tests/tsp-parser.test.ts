import { describe, expect, test } from 'bun:test';
import { PtyInputParser } from '../src/tsp/parser.ts';

describe('PtyInputParser', () => {
   test('parses APC hello reply and DA1 sentinel', () => {
      const parser = new PtyInputParser();
      const raw = '\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","credits":2}\x1b\\\x1b[?62;52;c';
      const items = parser.feed(raw);
      expect(items.length).toBe(2);
      expect(items[0]).toEqual({
         type: 'tsp-reply',
         payload: { r: 'hello', v: 1, term: 'tern', credits: 2 },
      });
      expect(items[1]).toEqual({ type: 'da1' });
   });

   test('parses Windows ConPTY OSC 877 TSP events with ST and BEL', () => {
      const parser = new PtyInputParser();
      const stMsg = '\x1b]877;tsp;e;{"ev":"ack","sf":"s1","s":1}\x1b\\';
      const belMsg = '\x1b]877;tsp;e;{"ev":"action","id":"b1","act":"open-model"}\x07';
      const items = parser.feed(stMsg + belMsg);
      expect(items).toEqual([
         { type: 'tsp-event', payload: { ev: 'ack', sf: 's1', s: 1 } },
         { type: 'tsp-event', payload: { ev: 'action', id: 'b1', act: 'open-model' } },
      ]);
   });

   test('reassembles chunked OSC 877 frames split across reads', () => {
      const parser = new PtyInputParser();
      const part1 = '\x1b]877;tsp;e;{"ev":"edit","id":"dock.composer.draft",';
      const part2 = '"from":0,"to":0,"text":"Phần","cursor":4,"len":0}\x1b\\';
      expect(parser.feed(part1)).toEqual([]);
      const items = parser.feed(part2);
      expect(items).toEqual([
         {
            type: 'tsp-event',
            payload: {
               ev: 'edit',
               id: 'dock.composer.draft',
               from: 0,
               to: 0,
               text: 'Phần',
               cursor: 4,
               len: 0,
            },
         },
      ]);
   });

   test('decodes Kitty CSI u Shift+Enter and Ctrl+M', () => {
      const parser = new PtyInputParser();
      const items = parser.feed('\x1b[13;2u\x1b[109;5u');
      expect(items).toEqual([
         {
            type: 'key',
            key: { name: 'enter', ctrl: false, alt: false, shift: true, meta: false },
         },
         {
            type: 'key',
            key: { name: 'm', text: undefined, ctrl: true, alt: false, shift: false, meta: false },
         },
      ]);
   });

   test('decodes bracketed paste and Vietnamese UTF-8 text atomically', () => {
      const parser = new PtyInputParser();
      const items = parser.feed('Phần UI\x1b[200~line1\nline2\x1b[201~');
      expect(items).toEqual([
         {
            type: 'key',
            key: {
               name: 'text',
               text: 'Phần UI',
               ctrl: false,
               alt: false,
               shift: false,
               meta: false,
            },
         },
         { type: 'paste', text: 'line1\nline2' },
      ]);
   });
});
