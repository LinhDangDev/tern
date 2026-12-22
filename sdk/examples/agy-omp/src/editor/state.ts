export interface CompletionTrigger {
   kind: 'slash' | 'file' | 'flag';
   /** UTF-16 offset where `/`, `@`, or `-` begins */
   triggerStart: number;
   /** UTF-16 offset where the filter query begins */
   queryStart: number;
   /** UTF-16 offset at caret */
   queryEnd: number;
   query: string;
   /** True when `/skill` or `/cmd` was triggered mid-prompt rather than at index 0 */
   inline?: boolean;
   /** Leading slash command name when `kind === "flag"` */
   commandName?: string;
}

export interface EditorDecor {
   from: number;
   to: number;
   s: string;
}

interface Snapshot {
   text: string;
   cursor: number;
}

/**
 * Multi-line UTF-16 composer editor state machine compatible with Tern TSP
 * native editing (`edit`, `undo`, `send` events) and IME commits (including Vietnamese).
 */
export class EditorState {
   text = '';
   cursor = 0;
   private undoStack: Snapshot[] = [];
   private redoStack: Snapshot[] = [];
   private lastKilled = '';
   private history: string[] = [];
   private historyIdx = -1;
   private historyDraft = '';

   setText(text: string, cursor = text.length, pushUndo = true): void {
      if (pushUndo && text !== this.text) {
         this.pushUndo();
         this.redoStack = [];
      }
      this.text = text;
      this.cursor = clamp(cursor, 0, this.text.length);
   }

   clear(): void {
      this.text = '';
      this.cursor = 0;
      this.undoStack = [];
      this.redoStack = [];
      this.historyIdx = -1;
      this.historyDraft = '';
   }

   recordHistory(sent: string): void {
      const trimmed = sent.trim();
      if (!trimmed) return;
      if (this.history[this.history.length - 1] !== trimmed) {
         this.history.push(trimmed);
         if (this.history.length > 200) this.history.shift();
      }
      this.historyIdx = -1;
      this.historyDraft = '';
   }

   insert(str: string): void {
      if (!str) return;
      const normalized = str.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      this.pushUndo();
      this.redoStack = [];
      this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
      this.cursor += normalized.length;
   }

   backspace(word = false): boolean {
      if (this.cursor <= 0) return false;
      this.pushUndo();
      this.redoStack = [];
      const target = word ? this.prevWordOffset() : prevGraphemeOffset(this.text, this.cursor);
      if (word) this.lastKilled = this.text.slice(target, this.cursor);
      this.text = this.text.slice(0, target) + this.text.slice(this.cursor);
      this.cursor = target;
      return true;
   }

   deleteForward(word = false): boolean {
      if (this.cursor >= this.text.length) return false;
      this.pushUndo();
      this.redoStack = [];
      const target = word ? this.nextWordOffset() : nextGraphemeOffset(this.text, this.cursor);
      if (word) this.lastKilled = this.text.slice(this.cursor, target);
      this.text = this.text.slice(0, this.cursor) + this.text.slice(target);
      return true;
   }

   killToLineStart(): boolean {
      const start = this.lineStartOffset();
      if (start === this.cursor) return false;
      this.pushUndo();
      this.redoStack = [];
      this.lastKilled = this.text.slice(start, this.cursor);
      this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
      this.cursor = start;
      return true;
   }

   killToLineEnd(): boolean {
      const end = this.lineEndOffset();
      if (end === this.cursor) return false;
      this.pushUndo();
      this.redoStack = [];
      this.lastKilled = this.text.slice(this.cursor, end);
      this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
      return true;
   }

   yank(): boolean {
      if (!this.lastKilled) return false;
      this.insert(this.lastKilled);
      return true;
   }

   moveLeft(word = false): void {
      if (this.cursor <= 0) return;
      this.cursor = word ? this.prevWordOffset() : prevGraphemeOffset(this.text, this.cursor);
   }

   moveRight(word = false): void {
      if (this.cursor >= this.text.length) return;
      this.cursor = word ? this.nextWordOffset() : nextGraphemeOffset(this.text, this.cursor);
   }

   moveHome(doc = false): void {
      this.cursor = doc ? 0 : this.lineStartOffset();
   }

   moveEnd(doc = false): void {
      this.cursor = doc ? this.text.length : this.lineEndOffset();
   }

   /**
    * History navigation when Up/Down hits top/bottom of draft.
    */
   historyPrev(): boolean {
      if (this.history.length === 0) return false;
      if (this.historyIdx === -1) {
         this.historyDraft = this.text;
         this.historyIdx = this.history.length - 1;
      } else if (this.historyIdx > 0) {
         this.historyIdx -= 1;
      } else {
         return false;
      }
      this.text = this.history[this.historyIdx]!;
      this.cursor = this.text.length;
      return true;
   }

   historyNext(): boolean {
      if (this.historyIdx === -1) return false;
      if (this.historyIdx < this.history.length - 1) {
         this.historyIdx += 1;
         this.text = this.history[this.historyIdx]!;
      } else {
         this.historyIdx = -1;
         this.text = this.historyDraft;
      }
      this.cursor = this.text.length;
      return true;
   }

   /**
    * Apply a TSP native `edit` event (`from`, `to`, `text`, `cursor`, `len`).
    */
   applyNativeEdit(
      from: number,
      to: number,
      insertText: string,
      cursor: number,
      len: number
   ): boolean {
      if (len !== this.text.length) return false;
      const f = clamp(from, 0, this.text.length);
      const t = clamp(to, f, this.text.length);
      const changed = f !== t || insertText.length > 0;
      if (changed) {
         this.pushUndo();
         this.redoStack = [];
         this.text = this.text.slice(0, f) + insertText + this.text.slice(t);
      }
      this.cursor = clamp(cursor, 0, this.text.length);
      return true;
   }

   undo(): boolean {
      const snap = this.undoStack.pop();
      if (!snap) return false;
      this.redoStack.push({ text: this.text, cursor: this.cursor });
      if (this.redoStack.length > 100) this.redoStack.shift();
      this.text = snap.text;
      this.cursor = clamp(snap.cursor, 0, this.text.length);
      return true;
   }

   redo(): boolean {
      const snap = this.redoStack.pop();
      if (!snap) return false;
      this.pushUndo();
      this.text = snap.text;
      this.cursor = clamp(snap.cursor, 0, this.text.length);
      return true;
   }

   /**
    * Detect active `/` slash command (leading or inline), `--flag` option after a slash
    * command, or `@file` mention at the current caret.
    */
   getCompletionTrigger(): CompletionTrigger | null {
      const before = this.text.slice(0, this.cursor);

      // 1. Slash command at the very start of the composer (no spaces yet)
      if (before.startsWith('/') && !/\s/.test(before)) {
         return {
            kind: 'slash',
            triggerStart: 0,
            queryStart: 1,
            queryEnd: this.cursor,
            query: before.slice(1),
         };
      }

      // 2. `--flag` / `-flag` completion after a leading slash command (e.g. `/ck:cook --t`)
      const leadingCmd = /^\/([A-Za-z0-9_:-]+)\s+/.exec(before);
      if (leadingCmd) {
         const flagMatch = /(^|\s)(--?[A-Za-z0-9-]*)$/.exec(before);
         if (flagMatch) {
            const leadingWs = flagMatch[1]!.length;
            const triggerStart = before.length - flagMatch[0].length + leadingWs;
            return {
               kind: 'flag',
               triggerStart,
               queryStart: triggerStart,
               queryEnd: this.cursor,
               query: flagMatch[2]!,
               commandName: leadingCmd[1]!,
            };
         }
      }

      // 3. Inline `/skill:...` or `/cmd` after whitespace
      const inlineSlash = /(\s)\/([A-Za-z0-9_:-]*)$/.exec(before);
      if (inlineSlash) {
         const leadingWs = inlineSlash[1]!.length;
         const triggerStart = before.length - inlineSlash[0].length + leadingWs;
         return {
            kind: 'slash',
            triggerStart,
            queryStart: triggerStart + 1,
            queryEnd: this.cursor,
            query: inlineSlash[2]!,
            inline: true,
         };
      }

      // 4. `@file` mention preceded by start-of-string or whitespace
      const atMatch = /(^|\s)@([^\s@]*)$/.exec(before);
      if (atMatch) {
         const leadingWs = atMatch[1]!.length;
         const triggerStart = before.length - atMatch[0].length + leadingWs;
         return {
            kind: 'file',
            triggerStart,
            queryStart: triggerStart + 1,
            queryEnd: this.cursor,
            query: atMatch[2]!,
         };
      }

      return null;
   }

   /**
    * Replace the active completion token (from triggerStart to queryEnd).
    */
   applyCompletion(trigger: CompletionTrigger, replacement: string): void {
      this.pushUndo();
      this.redoStack = [];
      this.text =
         this.text.slice(0, trigger.triggerStart) + replacement + this.text.slice(trigger.queryEnd);
      this.cursor = trigger.triggerStart + replacement.length;
   }

   /**
    * Highlight `/command`, `/skill:name`, command `--flags`, `@path`, and `[Paste #N]` tokens in accent color inside Tern's `editor`.
    */
   getDecorations(): EditorDecor[] {
      const decors: EditorDecor[] = [];

      // Leading & inline slash commands / skills
      const slashRegex = /(^|\s)(\/[A-Za-z0-9_:-]+)/g;
      let m: RegExpExecArray | null;
      while ((m = slashRegex.exec(this.text)) !== null) {
         const from = m.index + m[1]!.length;
         const to = from + m[2]!.length;
         decors.push({ from, to, s: 'accent' });
      }

      // Command flags when prompt begins with a slash command
      if (/^\/[A-Za-z0-9_:-]+\s/.test(this.text)) {
         const flagRegex = /(\s)(--[A-Za-z0-9-]+)/g;
         while ((m = flagRegex.exec(this.text)) !== null) {
            const from = m.index + m[1]!.length;
            const to = from + m[2]!.length;
            decors.push({ from, to, s: 'accent' });
         }
      }

      // @path tokens
      const atRegex = /(^|\s)(@[^\s@]+)/g;
      while ((m = atRegex.exec(this.text)) !== null) {
         const from = m.index + m[1]!.length;
         const to = from + m[2]!.length;
         decors.push({ from, to, s: 'accent' });
      }

      // Collapsed large paste placeholder tokens: `[Paste #1, +24 lines]`
      const pasteRegex = /\[Paste #\d+(?:,[^\]]*)?\]/g;
      while ((m = pasteRegex.exec(this.text)) !== null) {
         decors.push({ from: m.index, to: m.index + m[0].length, s: 'accent' });
      }

      decors.sort((a, b) => a.from - b.from);
      return decors;
   }

   private pushUndo(): void {
      this.undoStack.push({ text: this.text, cursor: this.cursor });
      if (this.undoStack.length > 100) this.undoStack.shift();
   }

   private lineStartOffset(): number {
      const nl = this.text.lastIndexOf('\n', Math.max(0, this.cursor - 1));
      return nl === -1 ? 0 : nl + 1;
   }

   private lineEndOffset(): number {
      const nl = this.text.indexOf('\n', this.cursor);
      return nl === -1 ? this.text.length : nl;
   }

   private prevWordOffset(): number {
      let i = this.cursor;
      while (i > 0 && /\s/.test(this.text[i - 1]!)) i--;
      while (i > 0 && !/\s/.test(this.text[i - 1]!)) i--;
      return i;
   }

   private nextWordOffset(): number {
      let i = this.cursor;
      while (i < this.text.length && !/\s/.test(this.text[i]!)) i++;
      while (i < this.text.length && /\s/.test(this.text[i]!)) i++;
      return i;
   }
}

function clamp(v: number, lo: number, hi: number): number {
   return Math.max(lo, Math.min(hi, v));
}

function prevGraphemeOffset(str: string, cursor: number): number {
   if (cursor <= 0) return 0;
   // Handle UTF-16 surrogate pairs cleanly
   const prev = cursor - 1;
   if (prev > 0) {
      const lo = str.charCodeAt(prev);
      const hi = str.charCodeAt(prev - 1);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
         return prev - 1;
      }
   }
   return prev;
}

function nextGraphemeOffset(str: string, cursor: number): number {
   if (cursor >= str.length) return str.length;
   const hi = str.charCodeAt(cursor);
   if (hi >= 0xd800 && hi <= 0xdbff && cursor + 1 < str.length) {
      const lo = str.charCodeAt(cursor + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) return cursor + 2;
   }
   return cursor + 1;
}
