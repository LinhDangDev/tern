import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type StatsRange = '7d' | '30d' | 'all';

export interface TurnStatInput {
   sessionId?: string | null;
   model: string;
   cwd: string;
   durationMs: number;
   charsOut: number;
   tokPerSec: number;
   toolCalls: number;
   source: 'tsp' | 'acp-proxy';
   ts?: number;
}

export interface ModelStatRow {
   model: string;
   turns: number;
   avgSpeed: number;
   avgDurationSec: number;
   toolCalls: number;
}

export interface StatsSummary {
   range: StatsRange;
   totalTurns: number;
   totalToolCalls: number;
   avgSpeed: number;
   avgDurationSec: number;
   byModel: ModelStatRow[];
}

const DEFAULT_STATS_DB = join(homedir(), '.agy-omp-stats.db');

export class StatsStore {
   private db: Database | null = null;

   constructor(private dbPath = DEFAULT_STATS_DB) {}

   private ensureDb(): Database | null {
      if (this.db) return this.db;
      try {
         const db = new Database(this.dbPath, { create: true });
         db.exec(`
        CREATE TABLE IF NOT EXISTS turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          session_id TEXT,
          model TEXT NOT NULL,
          cwd TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          chars_out INTEGER NOT NULL,
          tok_per_sec REAL NOT NULL,
          tool_calls INTEGER NOT NULL,
          source TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(ts);
      `);
         this.db = db;
         return db;
      } catch {
         return null;
      }
   }

   recordTurn(entry: TurnStatInput): void {
      const db = this.ensureDb();
      if (!db) return;
      try {
         const stmt = db.prepare(
            `INSERT INTO turns (ts, session_id, model, cwd, duration_ms, chars_out, tok_per_sec, tool_calls, source)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
         );
         stmt.run(
            entry.ts ?? Date.now(),
            entry.sessionId ?? null,
            entry.model || 'Antigravity',
            entry.cwd,
            Math.max(0, Math.round(entry.durationMs)),
            Math.max(0, Math.round(entry.charsOut)),
            Number.isFinite(entry.tokPerSec) ? entry.tokPerSec : 0,
            Math.max(0, Math.round(entry.toolCalls)),
            entry.source
         );
      } catch {
         // never fail a chat turn over telemetry
      }
   }

   getSummary(range: StatsRange = '30d', now = Date.now()): StatsSummary {
      const db = this.ensureDb();
      if (!db) {
         return {
            range,
            totalTurns: 0,
            totalToolCalls: 0,
            avgSpeed: 0,
            avgDurationSec: 0,
            byModel: [],
         };
      }

      const cutoff =
         range === '7d' ? now - 7 * 86_400_000 : range === '30d' ? now - 30 * 86_400_000 : 0;

      try {
         const overall = db
            .prepare(
               `SELECT
             COUNT(*) AS total_turns,
             COALESCE(SUM(tool_calls), 0) AS total_tools,
             COALESCE(AVG(NULLIF(tok_per_sec, 0)), 0) AS avg_speed,
             COALESCE(AVG(duration_ms), 0) AS avg_ms
           FROM turns
           WHERE ts >= ?1`
            )
            .get(cutoff) as {
            total_turns: number;
            total_tools: number;
            avg_speed: number;
            avg_ms: number;
         } | null;

         const modelRows = db
            .prepare(
               `SELECT
             model,
             COUNT(*) AS turns,
             COALESCE(AVG(NULLIF(tok_per_sec, 0)), 0) AS avg_speed,
             COALESCE(AVG(duration_ms), 0) AS avg_ms,
             COALESCE(SUM(tool_calls), 0) AS tool_calls
           FROM turns
           WHERE ts >= ?1
           GROUP BY model
           ORDER BY turns DESC
           LIMIT 10`
            )
            .all(cutoff) as Array<{
            model: string;
            turns: number;
            avg_speed: number;
            avg_ms: number;
            tool_calls: number;
         }>;

         return {
            range,
            totalTurns: overall?.total_turns ?? 0,
            totalToolCalls: overall?.total_tools ?? 0,
            avgSpeed: Number((overall?.avg_speed ?? 0).toFixed(1)),
            avgDurationSec: Number(((overall?.avg_ms ?? 0) / 1000).toFixed(1)),
            byModel: modelRows.map(r => ({
               model: r.model,
               turns: r.turns,
               avgSpeed: Number(r.avg_speed.toFixed(1)),
               avgDurationSec: Number((r.avg_ms / 1000).toFixed(1)),
               toolCalls: r.tool_calls,
            })),
         };
      } catch {
         return {
            range,
            totalTurns: 0,
            totalToolCalls: 0,
            avgSpeed: 0,
            avgDurationSec: 0,
            byModel: [],
         };
      }
   }

   formatStatsMarkdown(range: StatsRange = '30d'): string {
      const summary = this.getSummary(range);
      if (summary.totalTurns === 0) {
         return `### Session & Model Telemetry (\`${range}\`)\n\nNo turns recorded yet. Complete a prompt turn and run \`/stats\` again.`;
      }

      const lines = [
         `### Session & Model Telemetry (\`${range}\`)`,
         '',
         `- **Turns**: ${summary.totalTurns} · **Tool calls**: ${summary.totalToolCalls} · **Avg latency**: ${summary.avgDurationSec}s${summary.avgSpeed > 0 ? ` · **Avg throughput**: ${summary.avgSpeed} tok/s` : ''}`,
         '',
         '| Model | Turns | Avg Speed (tok/s) | Avg Time (s) | Tool Calls |',
         '| :--- | :---: | :---: | :---: | :---: |',
         ...summary.byModel.map(
            m =>
               `| ${m.model.replace(/\|/g, '\\|')} | ${m.turns} | ${m.avgSpeed} | ${m.avgDurationSec}s | ${m.toolCalls} |`
         ),
      ];

      return lines.join('\n');
   }

   close(): void {
      try {
         this.db?.close();
      } catch {
         // ignore
      }
      this.db = null;
   }
}
