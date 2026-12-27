import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

export interface CheckpointEntry {
   id: string;
   seq: number;
   treeHash: string;
   /** Tree of the staged index at snapshot time (absent when there was no index). */
   indexTreeHash?: string;
   label: string;
   at: number;
   dirtyFiles: number;
}

async function runGit(
   cwd: string,
   args: string[],
   extraEnv?: Record<string, string>
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
   try {
      const proc = Bun.spawn(['git', ...args], {
         cwd,
         stdin: 'ignore',
         stdout: 'pipe',
         stderr: 'pipe',
         env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
         new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
         new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
         proc.exited,
      ]);
      return {
         ok: exitCode === 0,
         stdout: stdout.trim(),
         stderr: stderr.trim(),
      };
   } catch (err) {
      return {
         ok: false,
         stdout: '',
         stderr: err instanceof Error ? err.message : String(err),
      };
   }
}

/**
 * Lightweight, non-destructive Git tree checkpoint manager (OMP `/rewind` parity).
 * Uses a temporary `GIT_INDEX_FILE` + `git write-tree` so it never creates commits,
 * modifies `HEAD`, or pollutes `git stash`.
 */
export class CheckpointManager {
   private entries: CheckpointEntry[] = [];
   private seq = 0;

   constructor(
      private cwd: string,
      private maxEntries = 30
   ) {}

   list(): CheckpointEntry[] {
      return [...this.entries];
   }

   count(): number {
      return this.entries.length;
   }

   async createSnapshot(label: string): Promise<CheckpointEntry | null> {
      const top = await runGit(this.cwd, ['rev-parse', '--show-toplevel']);
      if (!top.ok || !top.stdout) return null;
      const repoRoot = top.stdout;

      const indexQuery = await runGit(repoRoot, ['rev-parse', '--git-path', 'index']);
      const realIndex =
         indexQuery.ok && indexQuery.stdout
            ? isAbsolute(indexQuery.stdout)
               ? indexQuery.stdout
               : resolve(repoRoot, indexQuery.stdout)
            : join(repoRoot, '.git', 'index');

      const tmpIndex = join(
         tmpdir(),
         `agy-omp-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      );
      const origIndex = `${tmpIndex}.orig`;

      try {
         let indexTreeHash: string | undefined;
         if (existsSync(realIndex)) {
            copyFileSync(realIndex, tmpIndex);
            copyFileSync(realIndex, origIndex);
            const idxTreeRes = await runGit(repoRoot, ['write-tree'], {
               GIT_INDEX_FILE: origIndex,
            });
            if (idxTreeRes.ok && idxTreeRes.stdout) {
               indexTreeHash = idxTreeRes.stdout.trim();
            }
         }

         const env = { GIT_INDEX_FILE: tmpIndex };
         const addRes = await runGit(repoRoot, ['add', '-A'], env);
         if (!addRes.ok) return null;

         const treeRes = await runGit(repoRoot, ['write-tree'], env);
         if (!treeRes.ok || !treeRes.stdout) return null;

         const statusRes = await runGit(repoRoot, ['status', '--porcelain']);
         const dirtyFiles =
            statusRes.ok && statusRes.stdout
               ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length
               : 0;

         const treeHash = treeRes.stdout.trim();
         const seq = ++this.seq;
         const entry: CheckpointEntry = {
            id: `cp-${seq}`,
            seq,
            treeHash,
            ...(indexTreeHash ? { indexTreeHash } : {}),
            label: label.replace(/\s+/g, ' ').trim().slice(0, 72) || `Turn #${seq}`,
            at: Date.now(),
            dirtyFiles,
         };

         this.entries.push(entry);
         if (this.entries.length > this.maxEntries) {
            this.entries.shift();
         }
         return entry;
      } finally {
         for (const tmp of [tmpIndex, origIndex]) {
            try {
               if (existsSync(tmp)) rmSync(tmp, { force: true });
            } catch {
               // ignore temp cleanup errors
            }
         }
      }
   }

   async rewindTo(
      idOrSeq: string
   ): Promise<{ ok: boolean; message: string; target?: CheckpointEntry; backupId?: string }> {
      const raw = idOrSeq.trim();
      const clean = raw.toLowerCase().replace(/^#/, '');
      if (!clean) {
         return {
            ok: false,
            message: 'Checkpoint id, sequence, or tree hash is required.',
         };
      }

      const exact = this.entries.find(
         e => e.id.toLowerCase() === clean || (/^\d+$/.test(clean) && e.seq === Number(clean))
      );
      let target = exact;
      if (!target) {
         const matches = this.entries.filter(e => e.treeHash.toLowerCase().startsWith(clean));
         if (matches.length === 0) {
            return { ok: false, message: `Checkpoint "${idOrSeq}" not found.` };
         }
         if (matches.length > 1) {
            return {
               ok: false,
               message: `Checkpoint hash "${idOrSeq}" is ambiguous; use a checkpoint id or a longer hash.`,
            };
         }
         target = matches[0];
      }

      const top = await runGit(this.cwd, ['rev-parse', '--show-toplevel']);
      if (!top.ok || !top.stdout) {
         return { ok: false, message: 'Not inside a Git repository.' };
      }
      const repoRoot = top.stdout;

      // Save a safety backup snapshot before rewinding
      const backup = await this.createSnapshot(`Pre-rewind backup (before ${target.id})`);
      if (!backup) {
         return {
            ok: false,
            message: 'Could not back up the current workspace; rewind cancelled.',
         };
      }
      const restore = await runGit(repoRoot, ['read-tree', '--reset', '-u', target.treeHash]);
      if (!restore.ok) {
         return {
            ok: false,
            message: `git read-tree failed: ${restore.stderr || 'unknown error'}`,
         };
      }
      if (target.indexTreeHash) {
         // Restore the index to the snapshot's staged state without touching worktree files.
         const restoreIndex = await runGit(repoRoot, [
            'read-tree',
            '--reset',
            target.indexTreeHash,
         ]);
         if (!restoreIndex.ok) {
            return {
               ok: false,
               message: `git read-tree (index) failed: ${restoreIndex.stderr || 'unknown error'}`,
            };
         }
      }

      // Remove files the workspace gained since the checkpoint (they are untracked in
      // the target tree, so `read-tree --reset -u` leaves them on disk).
      const added = await runGit(repoRoot, [
         'diff-tree',
         '-r',
         '--name-only',
         '-z',
         '--diff-filter=A',
         '--no-commit-id',
         target.treeHash,
         backup.treeHash,
      ]);
      const removedPaths = added.ok ? added.stdout.split('\0').filter(path => path.length > 0) : [];
      const normalizedRoot = resolve(repoRoot);
      const repoPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
      let removedCount = 0;
      for (const rel of removedPaths) {
         const abs = resolve(normalizedRoot, rel);
         if (abs === normalizedRoot || !abs.startsWith(repoPrefix)) continue;
         try {
            rmSync(abs, { force: true });
            removedCount += 1;
         } catch {
            // ignore files we cannot remove
         }
      }
      const removedNote =
         removedCount > 0
            ? ` Removed ${removedCount} new file${removedCount === 1 ? '' : 's'}.`
            : '';

      return {
         ok: true,
         target,
         backupId: backup?.id,
         message: `Rewound workspace to ${target.id} ("${target.label}").${removedNote}${backup ? ` Backup saved as ${backup.id}.` : ''}`,
      };
   }

   formatMarkdown(): string {
      if (this.entries.length === 0) {
         return 'No checkpoints captured yet in this session (snapshots are taken automatically before each turn inside a Git repo).';
      }
      const rows = [...this.entries]
         .reverse()
         .map(cp => {
            const time = new Date(cp.at).toTimeString().slice(0, 8);
            return `| \`${cp.id}\` | ${time} | ${cp.dirtyFiles} dirty | ${cp.label.replace(/\|/g, '\\|')} |`;
         })
         .join('\n');

      return [
         '### Session Checkpoints',
         '',
         '| ID | Time | Workspace | Before Turn |',
         '| :--- | :---: | :---: | :--- |',
         rows,
         '',
         '_Run `/rewind <id>` (e.g. `/rewind cp-1`) to restore files safely (auto-creates a backup first)._',
      ].join('\n');
   }
}
