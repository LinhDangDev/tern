import type { KeyEvent, ParsedInput, TspEvent } from './types.ts';

const ESC = '\x1b';
const BEL = '\x07';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * Stateful parser for PTY stdin carrying interleaved:
 * - TSP APC strings (`ESC _ tsp;<verb>;<json> ESC \`)
 * - Windows ConPTY TSP OSC 877 strings (`ESC ] 877;tsp;<verb>;<json> (ESC \ | BEL)`)
 * - DA1 replies (`ESC [ ? ... c`)
 * - Bracketed paste (`ESC [ 200~ ... ESC [ 201~`)
 * - Kitty CSI u keyboard events (`ESC [ <codepoint>[;<mod>] u`)
 * - Standard xterm/VT keys and UTF-8 text (including Vietnamese IME commits)
 */
export class PtyInputParser {
   private buf = '';
   private inPaste = false;
   private pasteBuf = '';

   feed(chunk: string): ParsedInput[] {
      this.buf += chunk;
      const out: ParsedInput[] = [];

      while (this.buf.length > 0) {
         if (this.inPaste) {
            const endIdx = this.buf.indexOf(PASTE_END);
            if (endIdx === -1) {
               // Keep trailing bytes that might be a prefix of PASTE_END
               const keep = Math.min(this.buf.length, PASTE_END.length - 1);
               this.pasteBuf += this.buf.slice(0, this.buf.length - keep);
               this.buf = this.buf.slice(this.buf.length - keep);
               break;
            }
            this.pasteBuf += this.buf.slice(0, endIdx);
            this.buf = this.buf.slice(endIdx + PASTE_END.length);
            this.inPaste = false;
            out.push({ type: 'paste', text: this.pasteBuf });
            this.pasteBuf = '';
            continue;
         }

         const ch = this.buf[0];
         if (ch !== ESC) {
            // Control chars or UTF-8 text
            const code = this.buf.charCodeAt(0);
            if (code < 0x20 || code === 0x7f) {
               this.buf = this.buf.slice(1);
               out.push({ type: 'key', key: decodeControlChar(code) });
               continue;
            }
            // Consume printable run up to next control char or ESC
            let i = 0;
            while (i < this.buf.length) {
               const c = this.buf.charCodeAt(i);
               if (c < 0x20 || c === 0x7f) break;
               i++;
            }
            const text = this.buf.slice(0, i);
            this.buf = this.buf.slice(i);
            // Emit as single text key event so IME multi-char commits stay atomic
            out.push({
               type: 'key',
               key: {
                  name: text.length === 1 ? text : 'text',
                  text,
                  ctrl: false,
                  alt: false,
                  shift: false,
                  meta: false,
               },
            });
            continue;
         }

         // Starts with ESC
         if (this.buf.length === 1) {
            // Could be bare Escape or start of sequence; wait for flush() if needed
            break;
         }

         const next = this.buf[1];

         // 1. APC: ESC _ ... ESC \  (or BEL)
         if (next === '_') {
            const term = findStringTerminator(this.buf, 2);
            if (!term) break; // wait for more bytes
            const body = this.buf.slice(2, term.index);
            this.buf = this.buf.slice(term.end);
            const parsed = parseTspPayload(body);
            if (parsed) out.push(parsed);
            continue;
         }

         // 2. OSC: ESC ] ... (ESC \ | BEL)  — Windows ConPTY uses OSC 877;tsp;...
         if (next === ']') {
            const term = findStringTerminator(this.buf, 2);
            if (!term) break;
            const body = this.buf.slice(2, term.index);
            this.buf = this.buf.slice(term.end);
            if (body.startsWith('877;')) {
               const parsed = parseTspPayload(body.slice(4));
               if (parsed) out.push(parsed);
            }
            continue;
         }

         // 3. CSI: ESC [ ...
         if (next === '[') {
            if (this.buf.startsWith(PASTE_START)) {
               this.buf = this.buf.slice(PASTE_START.length);
               this.inPaste = true;
               this.pasteBuf = '';
               continue;
            }
            // Check if buf might be an incomplete PASTE_START
            if (PASTE_START.startsWith(this.buf)) break;

            const csiEnd = findCsiEnd(this.buf, 2);
            if (csiEnd === -1) {
               if (this.buf.length > 64) {
                  // Malformed CSI, drop ESC
                  this.buf = this.buf.slice(1);
                  continue;
               }
               break; // wait for more bytes
            }
            const params = this.buf.slice(2, csiEnd);
            const finalByte = this.buf[csiEnd];
            this.buf = this.buf.slice(csiEnd + 1);

            // DA1 response: ESC [ ? ... c
            if (finalByte === 'c' && params.startsWith('?')) {
               out.push({ type: 'da1' });
               continue;
            }

            // Focus in/out reports: ignore
            if ((finalByte === 'I' || finalByte === 'O') && params === '') {
               continue;
            }

            const key = decodeCsiKey(params, finalByte);
            if (key) out.push({ type: 'key', key });
            continue;
         }

         // 4. SS3: ESC O <ch> (arrows / F1-F4 / Home / End)
         if (next === 'O') {
            if (this.buf.length < 3) break;
            const ch3 = this.buf[2];
            this.buf = this.buf.slice(3);
            const key = decodeSs3Key(ch3);
            if (key) out.push({ type: 'key', key });
            continue;
         }

         // 5. Alt+<char> (ESC followed by printable or control char)
         this.buf = this.buf.slice(2);
         const code2 = next.charCodeAt(0);
         if (code2 === 0x0d || code2 === 0x0a) {
            out.push({
               type: 'key',
               key: { name: 'enter', ctrl: false, alt: true, shift: false, meta: false },
            });
         } else if (code2 === 0x7f || code2 === 0x08) {
            out.push({
               type: 'key',
               key: { name: 'backspace', ctrl: false, alt: true, shift: false, meta: false },
            });
         } else {
            out.push({
               type: 'key',
               key: {
                  name: next.toLowerCase(),
                  text: next,
                  ctrl: false,
                  alt: true,
                  shift: next !== next.toLowerCase(),
                  meta: false,
               },
            });
         }
      }

      return out;
   }

   /**
    * Flush a lone trailing ESC as an actual Escape keypress after a short timeout.
    */
   flushPendingEscape(): ParsedInput[] {
      if (this.buf === ESC) {
         this.buf = '';
         return [
            {
               type: 'key',
               key: { name: 'escape', ctrl: false, alt: false, shift: false, meta: false },
            },
         ];
      }
      return [];
   }

   hasPendingEscape(): boolean {
      return this.buf === ESC;
   }
}

function findStringTerminator(buf: string, start: number): { index: number; end: number } | null {
   for (let i = start; i < buf.length; i++) {
      const ch = buf[i];
      if (ch === BEL) {
         return { index: i, end: i + 1 };
      }
      if (ch === ESC && i + 1 < buf.length && buf[i + 1] === '\\') {
         return { index: i, end: i + 2 };
      }
   }
   return null;
}

function findCsiEnd(buf: string, start: number): number {
   for (let i = start; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i;
   }
   return -1;
}

function parseTspPayload(raw: string): ParsedInput | null {
   if (!raw.startsWith('tsp;')) return null;
   const rest = raw.slice(4);
   if (rest.length < 2 || rest[1] !== ';') return null;
   const verb = rest[0];
   let bodyStart = 2;

   // Skip optional key=value; parameters
   while (bodyStart < rest.length) {
      const semi = rest.indexOf(';', bodyStart);
      if (semi === -1) break;
      const seg = rest.slice(bodyStart, semi);
      if (/^[A-Za-z0-9_-]+=[^\s;]+$/.test(seg)) {
         bodyStart = semi + 1;
      } else {
         break;
      }
   }

   const jsonStr = rest.slice(bodyStart);
   let parsed: Record<string, unknown>;
   try {
      parsed = JSON.parse(jsonStr);
   } catch {
      return null;
   }

   if (verb === 'r') {
      return { type: 'tsp-reply', payload: parsed };
   }
   if (verb === 'e') {
      return { type: 'tsp-event', payload: parsed as TspEvent };
   }
   return null;
}

function decodeControlChar(code: number): KeyEvent {
   const base = { ctrl: false, alt: false, shift: false, meta: false };
   if (code === 0x0d || code === 0x0a) return { ...base, name: 'enter' };
   if (code === 0x09) return { ...base, name: 'tab' };
   if (code === 0x7f || code === 0x08) return { ...base, name: 'backspace' };
   if (code === 0x1b) return { ...base, name: 'escape' };
   if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      return { ...base, name: letter, ctrl: true };
   }
   return { ...base, name: `ctrl-${code}`, ctrl: true };
}

function decodeModifiers(modParam: number): {
   shift: boolean;
   alt: boolean;
   ctrl: boolean;
   meta: boolean;
} {
   const bits = Math.max(0, modParam - 1);
   return {
      shift: (bits & 1) !== 0,
      alt: (bits & 2) !== 0,
      ctrl: (bits & 4) !== 0,
      meta: (bits & 8) !== 0,
   };
}

function decodeCsiKey(params: string, finalByte: string): KeyEvent | null {
   // Kitty CSI u: <codepoint>[:shifted[:base]][;<mod>[:event]][;<text>] u
   if (finalByte === 'u') {
      const parts = params.split(';');
      const cpPart = (parts[0] ?? '').split(':')[0] ?? '';
      const cp = Number.parseInt(cpPart, 10);
      if (!Number.isFinite(cp)) return null;

      const modSub = (parts[1] ?? '1').split(':');
      const modVal = Number.parseInt(modSub[0] ?? '1', 10) || 1;
      const eventType = Number.parseInt(modSub[1] ?? '1', 10) || 1;
      // Ignore key release events (3)
      if (eventType === 3) return null;

      const mods = decodeModifiers(modVal);

      if (cp === 13) return { name: 'enter', ...mods };
      if (cp === 9) return { name: 'tab', ...mods };
      if (cp === 27) return { name: 'escape', ...mods };
      if (cp === 127 || cp === 8) return { name: 'backspace', ...mods };
      if (cp === 32)
         return {
            name: 'space',
            text: mods.ctrl || mods.alt || mods.meta ? undefined : ' ',
            ...mods,
         };

      // Associated text if provided in 3rd field (colon-separated codepoints)
      let text: string | undefined;
      if (parts[2]) {
         const cps = parts[2]
            .split(':')
            .map(n => Number.parseInt(n, 10))
            .filter(n => Number.isFinite(n) && n > 0);
         if (cps.length > 0) text = String.fromCodePoint(...cps);
      } else if (cp >= 32 && cp < 0x110000 && !mods.ctrl && !mods.alt && !mods.meta) {
         const ch = String.fromCodePoint(cp);
         text = mods.shift && ch.length === 1 ? ch.toUpperCase() : ch;
      }

      const ch = cp >= 32 && cp < 0x110000 ? String.fromCodePoint(cp) : `cp-${cp}`;
      return { name: ch.toLowerCase(), text, ...mods };
   }

   // Standard xterm modified keys: CSI 1;<mod> A/B/C/D/H/F
   const parts = params.split(';');
   const p1 = Number.parseInt(parts[0] ?? '', 10);
   const modVal = parts.length >= 2 ? Number.parseInt(parts[1] ?? '1', 10) || 1 : 1;
   const mods = decodeModifiers(modVal);

   switch (finalByte) {
      case 'A':
         return { name: 'up', ...mods };
      case 'B':
         return { name: 'down', ...mods };
      case 'C':
         return { name: 'right', ...mods };
      case 'D':
         return { name: 'left', ...mods };
      case 'H':
         return { name: 'home', ...mods };
      case 'F':
         return { name: 'end', ...mods };
      case 'Z':
         return { name: 'tab', ...mods, shift: true };
      case '~': {
         if (p1 === 1 || p1 === 7) return { name: 'home', ...mods };
         if (p1 === 3) return { name: 'delete', ...mods };
         if (p1 === 4 || p1 === 8) return { name: 'end', ...mods };
         if (p1 === 5) return { name: 'pageup', ...mods };
         if (p1 === 6) return { name: 'pagedown', ...mods };
         return null;
      }
      default:
         return null;
   }
}

function decodeSs3Key(ch: string): KeyEvent | null {
   const base = { ctrl: false, alt: false, shift: false, meta: false };
   switch (ch) {
      case 'A':
         return { ...base, name: 'up' };
      case 'B':
         return { ...base, name: 'down' };
      case 'C':
         return { ...base, name: 'right' };
      case 'D':
         return { ...base, name: 'left' };
      case 'H':
         return { ...base, name: 'home' };
      case 'F':
         return { ...base, name: 'end' };
      default:
         return null;
   }
}
