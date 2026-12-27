import { describe, expect, test } from 'bun:test';
import { encodeBlob, encodeMessage, splitMessage, type Param } from '../src/wire.js';

const bytes = new TextEncoder().encode('hi');
const BAD_VALUES = [
   'image/png\x1b\\\x1b]52;c;ZGF0YQ==\x07',
   'text/plain; charset=utf-8',
   'a;b',
   'a b',
   'a\nb',
   'a\x7f',
   'é',
];

describe('framing', () => {
   test.each(BAD_VALUES)('refuses %j, which breaks the framing', bad => {
      expect(() => encodeBlob(bytes, bad)).toThrow(RangeError);
      expect(() => encodeMessage('b', '', { params: [['mime', bad]] })).toThrow(RangeError);
      expect(() => encodeMessage(bad, '')).toThrow(RangeError);
      expect(() => encodeMessage('f', '0123456789', { limit: 5, chunk: () => bad })).toThrow(
         RangeError
      );
   });

   test.each(['', 'a=b', 'a.b', 'a\x1b'])('refuses the parameter key %j', key => {
      expect(() => encodeMessage('b', '', { params: [[key, 'v']] })).toThrow(RangeError);
   });

   test('refuses an empty verb', () => {
      expect(() => encodeMessage('', '')).toThrow(RangeError);
   });

   test('reads encoded parameters back', () => {
      const params: Param[] = [
         ['mime', 'image/svg+xml'],
         ['x-1_Y', 'a=b'],
         ['empty', ''],
      ];
      const out = encodeMessage('b', 'aGk=', { params });
      const inner = out.subarray('\x1b_tsp;'.length, out.length - 2);
      expect(splitMessage(inner)).toEqual({
         verb: 'b',
         params,
         body: new TextEncoder().encode('aGk='),
      });
   });
});
