import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
   bmpToPng,
   dibToPng,
   expandPasteTokens,
   extractImageFilePaths,
   formatByteSize,
   formatImageMeta,
   formatPasteToken,
   getImageDimensions,
   loadImageFromFile,
   pruneUnusedPastes,
   readGlobalHandleBytes,
   shouldCollapseLargePaste,
   sniffImageMime,
} from '../src/editor/clipboard.ts';

const tempDirs: string[] = [];

afterEach(() => {
   while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
   }
});

function makePngHeader(width: number, height: number): Uint8Array {
   const buf = new Uint8Array(24);
   buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
   const dv = new DataView(buf.buffer);
   dv.setUint32(8, 13, false);
   buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
   dv.setUint32(16, width, false);
   dv.setUint32(20, height, false);
   return buf;
}

function makeGifHeader(width: number, height: number): Uint8Array {
   const buf = new Uint8Array(10);
   buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
   const dv = new DataView(buf.buffer);
   dv.setUint16(6, width, true);
   dv.setUint16(8, height, true);
   return buf;
}

function makeWebpVp8x(width: number, height: number): Uint8Array {
   const buf = new Uint8Array(30);
   buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
   buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
   buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
   const w1 = width - 1;
   const h1 = height - 1;
   buf[24] = w1 & 0xff;
   buf[25] = (w1 >> 8) & 0xff;
   buf[26] = (w1 >> 16) & 0xff;
   buf[27] = h1 & 0xff;
   buf[28] = (h1 >> 8) & 0xff;
   buf[29] = (h1 >> 16) & 0xff;
   return buf;
}

function makeJpegHeader(width: number, height: number): Uint8Array {
   // SOI + APP0 (length 4) + SOF0 (length 11: prec + h + w + ...)
   const buf = new Uint8Array(18);
   const dv = new DataView(buf.buffer);
   buf[0] = 0xff;
   buf[1] = 0xd8;
   buf[2] = 0xff;
   buf[3] = 0xe0;
   dv.setUint16(4, 4, false);
   buf[8] = 0xff;
   buf[9] = 0xc0; // SOF0
   dv.setUint16(10, 8, false);
   buf[12] = 8;
   dv.setUint16(13, height, false);
   dv.setUint16(15, width, false);
   buf[17] = 3;
   return buf;
}

function make24BitBottomUpDib(width: number, height: number): Uint8Array {
   const stride = Math.floor((width * 24 + 31) / 32) * 4;
   const dib = new Uint8Array(40 + stride * height);
   const dv = new DataView(dib.buffer);
   dv.setUint32(0, 40, true);
   dv.setInt32(4, width, true);
   dv.setInt32(8, height, true); // positive -> bottom-up
   dv.setUint16(12, 1, true);
   dv.setUint16(14, 24, true);
   dv.setUint32(16, 0, true); // BI_RGB
   // Fill pixel (0, 0) in bottom-up row 0 (bottom) with BGR = (10, 20, 30)
   dib[40] = 10;
   dib[41] = 20;
   dib[42] = 30;
   return dib;
}

function make32BitTopDownZeroAlphaDib(width: number, height: number): Uint8Array {
   const dib = new Uint8Array(40 + width * height * 4);
   const dv = new DataView(dib.buffer);
   dv.setUint32(0, 40, true);
   dv.setInt32(4, width, true);
   dv.setInt32(8, -height, true); // negative -> top-down
   dv.setUint16(12, 1, true);
   dv.setUint16(14, 32, true);
   dv.setUint32(16, 0, true); // BI_RGB
   // BGRA with alpha = 0 (common in Windows screenshots)
   dib[40] = 0x11;
   dib[41] = 0x22;
   dib[42] = 0x33;
   dib[43] = 0x00;
   return dib;
}

describe('clipboard, image decoding & large paste helpers', () => {
   test('sniffs PNG, JPEG, GIF, WebP, BMP magic headers and parses dimensions', () => {
      const png = makePngHeader(1280, 720);
      expect(sniffImageMime(png)).toBe('image/png');
      expect(getImageDimensions(png, 'image/png')).toEqual({ width: 1280, height: 720 });

      const gif = makeGifHeader(320, 240);
      expect(sniffImageMime(gif)).toBe('image/gif');
      expect(getImageDimensions(gif, 'image/gif')).toEqual({ width: 320, height: 240 });

      const webp = makeWebpVp8x(800, 600);
      expect(sniffImageMime(webp)).toBe('image/webp');
      expect(getImageDimensions(webp, 'image/webp')).toEqual({ width: 800, height: 600 });

      const jpeg = makeJpegHeader(640, 480);
      expect(sniffImageMime(jpeg)).toBe('image/jpeg');
      expect(getImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 640, height: 480 });

      expect(sniffImageMime(new Uint8Array([0x42, 0x4d, 0, 0]))).toBe('image/bmp');
      expect(sniffImageMime(new Uint8Array([1, 2, 3]))).toBeNull();
   });

   test('converts 24-bit bottom-up DIB, 32-bit zero-alpha top-down DIB, and BMP into valid PNGs', () => {
      const dib24 = make24BitBottomUpDib(3, 2);
      const png24 = dibToPng(dib24);
      expect(png24).not.toBeNull();
      expect(sniffImageMime(png24!)).toBe('image/png');
      expect(getImageDimensions(png24!, 'image/png')).toEqual({ width: 3, height: 2 });

      const dib32 = make32BitTopDownZeroAlphaDib(4, 3);
      const png32 = dibToPng(dib32);
      expect(png32).not.toBeNull();
      expect(sniffImageMime(png32!)).toBe('image/png');
      expect(getImageDimensions(png32!, 'image/png')).toEqual({ width: 4, height: 3 });

      // Wrap 24-bit DIB inside a 14-byte BMP file header
      const bmp = new Uint8Array(14 + dib24.length);
      bmp[0] = 0x42;
      bmp[1] = 0x4d;
      const bmpDv = new DataView(bmp.buffer);
      bmpDv.setUint32(2, bmp.length, true);
      bmpDv.setUint32(10, 14 + 40, true);
      bmp.set(dib24, 14);

      const pngFromBmp = bmpToPng(bmp);
      expect(pngFromBmp).not.toBeNull();
      expect(sniffImageMime(pngFromBmp!)).toBe('image/png');
      expect(getImageDimensions(pngFromBmp!, 'image/png')).toEqual({ width: 3, height: 2 });
   });

   test('extractImageFilePaths resolves quoted Windows paths, file:// URIs, and multi-file drops without hijacking normal text', () => {
      const dir = mkdtempSync(join(tmpdir(), 'agy-omp-img-'));
      tempDirs.push(dir);

      const pngPath = join(dir, 'screen shot.png');
      const bmpPath = join(dir, 'clip.bmp');
      const txtPath = join(dir, 'notes.txt');

      const dib24 = make24BitBottomUpDib(2, 2);
      const bmp = new Uint8Array(14 + dib24.length);
      bmp[0] = 0x42;
      bmp[1] = 0x4d;
      new DataView(bmp.buffer).setUint32(10, 54, true);
      bmp.set(dib24, 14);

      writeFileSync(pngPath, makePngHeader(100, 50));
      writeFileSync(bmpPath, bmp);
      writeFileSync(txtPath, 'hello');

      // Quoted path with spaces
      expect(extractImageFilePaths(`"${pngPath}"`)).toEqual([pngPath]);

      // Multi-file drop
      expect(extractImageFilePaths(`"${pngPath}" "${bmpPath}"`)).toEqual([pngPath, bmpPath]);

      // file:// URI
      const fileUri = pathToFileURL(pngPath).href;
      expect(extractImageFilePaths(fileUri)).toEqual([pngPath]);

      // Mixed image + non-image text must NOT hijack paste
      expect(extractImageFilePaths(`look at "${pngPath}" please`)).toEqual([]);
      expect(extractImageFilePaths(`"${txtPath}"`)).toEqual([]);
      expect(extractImageFilePaths('C:\\nonexistent\\missing.png')).toEqual([]);

      // loadImageFromFile converts BMP to PNG and reads dimensions
      const loadedBmp = loadImageFromFile(bmpPath);
      expect(loadedBmp.mimeType).toBe('image/png');
      expect(loadedBmp.width).toBe(2);
      expect(loadedBmp.height).toBe(2);
      expect(loadedBmp.name).toBe('clip.bmp');
   });

   test('formats byte sizes, image metadata, and handles large paste collapsing/expansion/pruning', () => {
      expect(formatByteSize(512)).toBe('512 B');
      expect(formatByteSize(145_000)).toBe('142 KB');
      expect(formatByteSize(2_500_000)).toBe('2.4 MB');

      expect(
         formatImageMeta({ mimeType: 'image/png', size: 145_000, width: 1920, height: 1080 })
      ).toBe('PNG · 1920×1080 · 142 KB');

      expect(shouldCollapseLargePaste('short line\nsecond line')).toBe(false);
      const elevenLines = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join('\n');
      expect(shouldCollapseLargePaste(elevenLines)).toBe(true);
      expect(shouldCollapseLargePaste('x'.repeat(1001))).toBe(true);

      const tok1 = formatPasteToken(1, 24, 900);
      const tok2 = formatPasteToken(2, 1, 1500);
      expect(tok1).toBe('[Paste #1, +24 lines]');
      expect(tok2).toBe('[Paste #2, 1500 chars]');

      const pastes = [
         { n: 1, token: tok1, content: 'FULL_A', lineCount: 24, charCount: 900 },
         { n: 2, token: tok2, content: 'FULL_B', lineCount: 1, charCount: 1500 },
      ];
      expect(expandPasteTokens(`Please check ${tok1} and ${tok2}`, pastes)).toBe(
         'Please check FULL_A and FULL_B'
      );

      const pruned = pruneUnusedPastes(`Only ${tok2} remains`, pastes);
      expect(pruned.map(p => p.n)).toEqual([2]);
   });

   test.skipIf(process.platform !== 'win32')(
      'readGlobalHandleBytes copies HGLOBAL bytes safely across GC sweeps without segfaulting',
      async () => {
         const ffi = require('bun:ffi') as typeof import('bun:ffi');
         const k32 = ffi.dlopen('kernel32.dll', {
            GlobalAlloc: { args: [ffi.FFIType.u32, ffi.FFIType.u64], returns: ffi.FFIType.ptr },
            GlobalFree: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
            GlobalLock: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
            GlobalUnlock: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.i32 },
            GlobalSize: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.u64 },
            RtlMoveMemory: {
               args: [ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.u64],
               returns: ffi.FFIType.void,
            },
         });
         const win = {
            kernel32: k32 as unknown as Parameters<typeof readGlobalHandleBytes>[0]['kernel32'],
            ptr: ffi.ptr as (buf: Uint8Array) => number,
         };
         const GMEM_MOVEABLE = 0x0002;

         const copyAndFree = (size: number, maxBytes?: number): Uint8Array | null => {
            const src = new Uint8Array(size);
            for (let i = 0; i < size; i++) {
               src[i] = (i * 31 + 7) & 0xff;
            }
            const h = k32.symbols.GlobalAlloc(GMEM_MOVEABLE, size);
            expect(h).toBeTruthy();
            try {
               const p = k32.symbols.GlobalLock(h!);
               expect(p).toBeTruthy();
               try {
                  k32.symbols.RtlMoveMemory(Number(p), ffi.ptr(src), size);
               } finally {
                  k32.symbols.GlobalUnlock(h!);
               }
               return readGlobalHandleBytes(win, h!, maxBytes);
            } finally {
               k32.symbols.GlobalFree(h!);
            }
         };

         for (const size of [1, 16, 64, 4096, 262144]) {
            const copied = copyAndFree(size);
            expect(copied).not.toBeNull();
            expect(copied!.length).toBeGreaterThanOrEqual(size);
            let mismatchAt = -1;
            for (let i = 0; i < size; i++) {
               if (copied![i] !== ((i * 31 + 7) & 0xff)) {
                  mismatchAt = i;
                  break;
               }
            }
            expect(mismatchAt).toBe(-1);
         }

         expect(copyAndFree(128, 64)).toBeNull();

         // Repeated 256 KB copies whose handles are freed immediately, followed by forced JSC GC sweeps
         for (let i = 0; i < 10; i++) {
            const copied = copyAndFree(262144);
            expect(copied).not.toBeNull();
         }
         Bun.gc(true);
         await Bun.sleep(20);
         Bun.gc(true);
      }
   );
});
