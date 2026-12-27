import { readdir } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';

const EXACT_FILE_ICONS: Record<string, string> = {
   dockerfile: 'mi-docker',
   'docker-compose.yml': 'mi-docker',
   'docker-compose.yaml': 'mi-docker',
   'compose.yml': 'mi-docker',
   'compose.yaml': 'mi-docker',
   'package.json': 'mi-npm',
   'package-lock.json': 'mi-npm',
   'bun.lock': 'mi-bun',
   'bun.lockb': 'mi-bun',
   'bunfig.toml': 'mi-bun',
   '.gitignore': 'mi-git',
   '.gitattributes': 'mi-git',
   '.gitmodules': 'mi-git',
};

const EXT_FILE_ICONS: Record<string, string> = {
   ts: 'mi-typescript',
   mts: 'mi-typescript',
   cts: 'mi-typescript',
   tsx: 'mi-react',
   jsx: 'mi-react',
   js: 'mi-javascript',
   mjs: 'mi-javascript',
   cjs: 'mi-javascript',
   json: 'mi-json',
   jsonc: 'mi-json',
   md: 'mi-markdown',
   mdx: 'mi-markdown',
   py: 'mi-python',
   pyi: 'mi-python',
   rs: 'mi-rust',
   go: 'mi-go',
   css: 'mi-css',
   scss: 'mi-css',
   html: 'mi-html',
   htm: 'mi-html',
   yml: 'mi-yaml',
   yaml: 'mi-yaml',
   toml: 'mi-toml',
   sh: 'mi-console',
   bash: 'mi-console',
   zsh: 'mi-console',
   cmd: 'mi-console',
   bat: 'mi-console',
   ps1: 'mi-powershell',
   psm1: 'mi-powershell',
   lua: 'mi-lua',
   luau: 'mi-lua',
   sql: 'mi-database',
   sqlite: 'mi-database',
   db: 'mi-database',
   svg: 'mi-svg',
   png: 'mi-image',
   jpg: 'mi-image',
   jpeg: 'mi-image',
   gif: 'mi-image',
   webp: 'mi-image',
   bmp: 'mi-image',
   ico: 'mi-image',
};

const CODE_EXTS = new Set([
   'c',
   'cc',
   'cpp',
   'h',
   'hpp',
   'java',
   'kt',
   'kts',
   'rb',
   'php',
   'swift',
   'cs',
   'fs',
   'ex',
   'exs',
   'zig',
   'svelte',
   'vue',
   'astro',
   'xml',
   'ini',
   'conf',
]);

/**
 * Maps a workspace file path to a verified Tern Material Icon Theme ID (`mi-*`)
 * or built-in Tern file icon (`file-image`, `file-code`, `file-pdf`, `file`).
 */
export function getFileIconName(filePath: string): string {
   const name = basename(filePath).toLowerCase();
   if (EXACT_FILE_ICONS[name]) {
      return EXACT_FILE_ICONS[name]!;
   }
   const dot = name.lastIndexOf('.');
   if (dot !== -1 && dot < name.length - 1) {
      const ext = name.slice(dot + 1);
      if (EXT_FILE_ICONS[ext]) return EXT_FILE_ICONS[ext]!;
      if (ext === 'pdf') return 'file-pdf';
      if (CODE_EXTS.has(ext)) return 'file-code';
   }
   return 'file';
}

const IGNORED_DIRS = new Set([
   '.git',
   'node_modules',
   '.next',
   'dist',
   'build',
   'target',
   '.venv',
   '__pycache__',
   '.cache',
   '.turbo',
   '.idea',
   '.vscode',
]);

export interface FileEntry {
   path: string;
   name: string;
   dir: string;
}

/**
 * Bounded, fast workspace file scanner for `@file` completion.
 * Caps depth and count so it never hangs on large directories (like $HOME).
 */
export async function scanWorkspaceFiles(
   root: string,
   maxFiles = 800,
   maxDepth = 5
): Promise<FileEntry[]> {
   const results: FileEntry[] = [];

   async function walk(dir: string, depth: number): Promise<void> {
      if (depth > maxDepth || results.length >= maxFiles) return;
      let entries;
      try {
         entries = await readdir(dir, { withFileTypes: true });
      } catch {
         return;
      }
      for (const ent of entries) {
         if (results.length >= maxFiles) break;
         if (ent.name.startsWith('.') && IGNORED_DIRS.has(ent.name)) continue;
         if (IGNORED_DIRS.has(ent.name)) continue;

         const full = join(dir, ent.name);
         if (ent.isDirectory()) {
            // Avoid walking giant home/appdata folders when launched from C:\Users\<user>
            if (depth === 0 && (ent.name === 'AppData' || ent.name === 'OneDrive')) continue;
            await walk(full, depth + 1);
         } else if (ent.isFile()) {
            const rel = relative(root, full).replace(/\\/g, '/');
            const slash = rel.lastIndexOf('/');
            results.push({
               path: rel,
               name: slash === -1 ? rel : rel.slice(slash + 1),
               dir: slash === -1 ? '' : rel.slice(0, slash),
            });
         }
      }
   }

   await walk(root, 0);
   return results;
}

export interface MatchResult<T> {
   item: T;
   score: number;
   hits: Array<[number, number]>;
}

/**
 * Case-insensitive substring + fuzzy matcher returning UTF-16 hit ranges for Tern's `picker`.
 */
export function fuzzyMatch<T>(
   items: T[],
   query: string,
   getText: (item: T) => string,
   limit = 60
): Array<MatchResult<T>> {
   const q = query.trim().toLowerCase();
   if (!q) {
      return items.slice(0, limit).map(item => ({ item, score: 0, hits: [] }));
   }

   const scored: Array<MatchResult<T>> = [];

   for (const item of items) {
      const raw = getText(item);
      const low = raw.toLowerCase();

      // 1. Exact contiguous match (highest priority)
      const idx = low.indexOf(q);
      if (idx !== -1) {
         const boundaryBonus = idx === 0 || low[idx - 1] === '/' || low[idx - 1] === '-' ? 50 : 0;
         scored.push({
            item,
            score: 1000 + boundaryBonus - idx - raw.length * 0.1,
            hits: [[idx, idx + q.length]],
         });
         continue;
      }

      // 2. Fuzzy subsequence match
      let qi = 0;
      const hits: Array<[number, number]> = [];
      let score = 0;
      let prevHit = -2;
      for (let i = 0; i < low.length && qi < q.length; i++) {
         if (low[i] === q[qi]) {
            if (i === prevHit + 1 && hits.length > 0) {
               hits[hits.length - 1]![1] = i + 1;
               score += 12;
            } else {
               hits.push([i, i + 1]);
               score +=
                  i === 0 || low[i - 1] === '/' || low[i - 1] === '_' || low[i - 1] === '-'
                     ? 10
                     : 3;
            }
            prevHit = i;
            qi++;
         }
      }

      if (qi === q.length) {
         scored.push({ item, score: score - raw.length * 0.1, hits });
      }
   }

   scored.sort((a, b) => b.score - a.score);
   return scored.slice(0, limit);
}
