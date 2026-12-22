import { describe, expect, test } from 'bun:test';
import { TspClient } from '../src/tsp/client.ts';
import { diffChildren } from '../src/tsp/differ.ts';
import type { SurfaceOpenOptions, TspNode } from '../src/tsp/types.ts';

describe('TSP Differ', () => {
   test('emits text append when md text grows by a suffix', () => {
      const prev: TspNode[] = [
         { id: 'main', k: 'col', c: [{ id: 'm1', k: 'md', p: { text: 'Hello', stream: true } }] },
      ];
      const next: TspNode[] = [
         {
            id: 'main',
            k: 'col',
            c: [{ id: 'm1', k: 'md', p: { text: 'Hello world!', stream: true } }],
         },
      ];

      const ops = diffChildren('s1', prev, next);
      expect(ops).toEqual([['text', 'm1', 'append', ' world!']]);
   });

   test('emits del and add when children change', () => {
      const prev: TspNode[] = [
         { id: 'main', k: 'col', c: [{ id: 'a', k: 'text', p: { text: 'one' } }] },
      ];
      const next: TspNode[] = [
         {
            id: 'main',
            k: 'col',
            c: [
               { id: 'a', k: 'text', p: { text: 'one' } },
               { id: 'b', k: 'text', p: { text: 'two' } },
            ],
         },
      ];

      const ops = diffChildren('s1', prev, next);
      expect(ops).toEqual([['add', 'b', 'main', null, { id: 'b', k: 'text', p: { text: 'two' } }]]);
   });

   test('deletes removed props via null patch', () => {
      const prev: TspNode[] = [{ id: 'm1', k: 'md', p: { text: 'hi', stream: true } }];
      const next: TspNode[] = [{ id: 'm1', k: 'md', p: { text: 'hi' } }];
      const ops = diffChildren('main', prev, next);
      expect(ops).toEqual([['set', 'm1', { stream: null }]]);
   });
});

describe('TSP Client sendStylesheet', () => {
   test('emits tsp;s APC frames when open, queues during pendingOpen, and supports css removal', () => {
      const client = new TspClient('acp', {
         onKey: () => {},
         onPaste: () => {},
         onEvent: () => {},
      });
      const frames: string[] = [];
      const internal = client as unknown as {
         writeRaw: (data: string) => void;
         surfaceOpen: boolean;
         pendingOpen: { openOpts: SurfaceOpenOptions } | null;
         openSurface: (opts: SurfaceOpenOptions) => void;
      };
      internal.writeRaw = (data: string) => {
         frames.push(data);
      };

      // Queues stylesheet while surface open is pending handshake
      internal.pendingOpen = { openOpts: { id: 'acp', mode: 'inline' } };
      client.sendStylesheet('agy-omp', '.card { opacity: 1; }');
      expect(frames).toEqual([]);

      // Opening the surface emits `o` and flushes queued `s` stylesheet
      internal.openSurface({ id: 'acp', mode: 'inline' });
      expect(frames.length).toBe(2);
      expect(frames[1]).toBe(
         '\x1b_tsp;s;{"sf":"acp","name":"agy-omp","css":".card { opacity: 1; }"}\x1b\\'
      );

      // Direct stylesheet removal when already open emits css: null
      client.sendStylesheet('agy-omp', null);
      expect(frames[2]).toBe('\x1b_tsp;s;{"sf":"acp","name":"agy-omp","css":null}\x1b\\');
   });
});
