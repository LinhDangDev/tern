#!/usr/bin/env bun
import { resolve } from 'node:path';
import { runInteractiveAuthSubcommand } from './acp/agy-auth.ts';
import { AgyOmpApp, type AppLaunchOptions } from './app.ts';

export interface ParsedCliArgs {
   opts: AppLaunchOptions;
   showHelp: boolean;
   authSubcommand?: { cmd: 'login' | 'logout'; args: string[] };
}

export function parseArgs(argv: string[]): ParsedCliArgs {
   const opts: AppLaunchOptions = {
      cwd: process.cwd(),
      addDirs: [],
   };
   let showHelp = false;
   let authSubcommand: { cmd: 'login' | 'logout'; args: string[] } | undefined;
   const positional: string[] = [];

   for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--agy-bin' && i + 1 < argv.length) {
         opts.agyBinary = argv[++i];
         continue;
      }
      if (authSubcommand) {
         authSubcommand.args.push(a);
         continue;
      }
      if ((a === 'login' || a === 'logout') && positional.length === 0) {
         authSubcommand = { cmd: a, args: [] };
         continue;
      }
      if (a === '-h' || a === '--help') {
         showHelp = true;
      } else if (a === '-c' || a === '--continue') {
         opts.continueLatest = true;
      } else if (
         (a === '-r' || a === '--resume' || a === '--conversation') &&
         i + 1 < argv.length
      ) {
         opts.resumeSessionId = argv[++i];
      } else if (a === '--model' && i + 1 < argv.length) {
         opts.initialModel = argv[++i];
      } else if (a === '--mode' && i + 1 < argv.length) {
         opts.initialMode = argv[++i];
      } else if (a === '--cwd' && i + 1 < argv.length) {
         opts.cwd = resolve(argv[++i]!);
      } else if (a === '--agent' && i + 1 < argv.length) {
         opts.agent = argv[++i];
      } else if (a === '--add-dir' && i + 1 < argv.length) {
         opts.addDirs!.push(resolve(argv[++i]!));
      } else if (a === '--sandbox') {
         opts.sandbox = true;
      } else if (a === '--dangerously-skip-permissions') {
         opts.skipPermissions = true;
      } else if (!a.startsWith('-')) {
         positional.push(a);
      }
   }

   if (positional.length > 0) {
      opts.initialPrompt = positional.join(' ');
   }

   return { opts, showHelp, ...(authSubcommand ? { authSubcommand } : {}) };
}

function printHelp(): void {
   process.stdout.write(
      [
         'agy-omp — OMP-style Tern Surface Protocol UI for Google Antigravity',
         '',
         'Usage: agy-omp [options] [initial prompt]',
         '       agy-omp login [--no-browser|--status]',
         '       agy-omp logout',
         '',
         'Subcommands:',
         '  login                           Sign in to Google Antigravity (forwards flags to `agy login`)',
         '  logout                          Sign out and clear saved Antigravity credentials',
         '',
         'Options:',
         '  -c, --continue                  Continue most recent Antigravity session',
         '  -r, --resume <id>               Resume a specific Antigravity session ID',
         '  --model <id>                    Initial model ID',
         '  --mode <id>                     Initial execution mode (default|plan|accept-edits|auto|yolo)',
         '  --cwd <dir>                     Workspace directory (default: current directory)',
         '  --add-dir <dir>                 Add extra workspace directory (repeatable)',
         '  --agent <name>                  Antigravity agent profile',
         '  --sandbox                       Run Antigravity with terminal sandbox enabled',
         '  --dangerously-skip-permissions  Auto-approve tool permission requests',
         '  -h, --help                      Show this help',
         '',
      ].join('\n')
   );
}

if (import.meta.main) {
   const { opts, showHelp, authSubcommand } = parseArgs(process.argv.slice(2));
   if (authSubcommand) {
      const code = await runInteractiveAuthSubcommand(
         authSubcommand.cmd,
         authSubcommand.args,
         opts.agyBinary
      );
      process.exit(code);
   }
   if (showHelp) {
      printHelp();
      process.exit(0);
   }

   const app = new AgyOmpApp(opts);
   await app.run();
}
