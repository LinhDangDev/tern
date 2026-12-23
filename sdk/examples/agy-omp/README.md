# agy-omp

OMP-style **Tern Surface Protocol (TSP)** UI and transparent **ACP stdio proxy** for **Google Antigravity** (`agy acp --process-per-session`).

This optional example comes from [agy-omp](https://github.com/LinhDangDev/agy-omp).
It does not replace Tern's built-in Antigravity agent. Use the proxy for Tern's
own chat, or run the separate TSP frontend to experiment with rendering.

Uses Tern's native `omp.editor`, `omp.working`, `omp.welcome`, `omp.user`, `omp.assistant`, `omp.thinking`, `omp.run`, `omp.overlay.permission`, `omp.autocomplete`, and `omp.overlay.hotkeys` TSP roles (matching `tern acp` layout, Fold Work, Fold Thinking, `+A -R` diff review, composer-anchored pickers, OSC 7501/9;4 status, SVG logo blob upload, and native IME editing).

## Prerequisites

- [Bun](https://bun.sh/) on `PATH`
- Google Antigravity CLI (`agy`) on `PATH`
- [Tern](https://stencil.so/tern) terminal

## Installation (Cross-Platform)

From the root of this Tern checkout:

```sh
cd sdk/examples/agy-omp
bun link
```

With Bun's bin directory on `PATH`, this links `agy-omp` (TSP frontend) and
`agy-acp-omp` (ACP stdio proxy). To avoid global links, use the direct proxy
configuration below or run `bun run src/index.ts` from this directory in Tern.

### Before running

Use a trusted workspace. The example can change your Antigravity CLI settings.
Full Permissions skips confirmation for tool requests. `!` runs shell commands;
`!!`, mentions and local skills can send their contents to the agent. `/btw`
starts a separate model request. Review exports in `.agy-omp/exports` before sharing.
Git checkpoints write objects locally, including non-ignored untracked files.
`/rewind` replaces the repository's working tree and index, overwrites staged changes, and may stage formerly untracked private files and exports; save important work and review `git diff --cached` first.

## Two Ways to Use

### 1. Transparent ACP Proxy (`agy-acp-omp`) for Tern's Built-in ACP Chat

Use `agy-acp-omp` as a Custom Agent in Tern (**Settings › Agents › Custom agents**, or `settings.json`):

```json
{
  "agents": {
    "custom": [
      {
        "id": "agy-omp",
        "name": "Antigravity (OMP)",
        "command": "agy-acp-omp",
        "args": []
      }
    ]
  }
}
```

Or invoke directly without linking:

```json
{
  "agents": {
    "custom": [
      {
        "id": "agy-omp",
        "name": "Antigravity (OMP)",
        "command": "bun",
        "args": ["run", "/path/to/agy-omp/src/acp-proxy.ts"]
      }
    ]
  }
}
```

What the proxy adds on top of `agy acp`:
- **Orchestrator config dropdowns** (`Planner`, `Worker / Executor`, and `Presets`) surfaced natively in Tern's ACP UI, synced atomically with `~/.gemini/antigravity-cli/settings.json` with transparent worker reload.
- **Default model auto-sync** on `session/new`.
- **Clean `/` autocomplete**: deduplicates `ck:*` / `ck-*` skills, trims multi-line descriptions to single-line hints, adds `--flag` hints, and merges local skills (`~/.omp/agent/skills`, `.claude/skills`, `.agents/skills`).
- **Commands and context**: `/orch`, `/skills`, `/usage`, `/restore` (`/checkpoint`), `/btw`, `/export`, `/handoff`, `/stats`, `/pick`, shell commands, Git and clipboard mentions, `/login`, and `/signout` (`/logout` and `/rewind` are Tern's own local commands and never reach the proxy).
- **OMP Visual Rendering**: Streams fenced ` ```svg ` & ` ```mermaid ` diagrams plus automatic `autoGraph` charts (Bar, Line, Pareto Scatter) underneath numeric Markdown tables (`image/svg+xml` or PNG fallback).

### 2. Standalone OMP-style TSP UI (`agy-omp`) + Tern Launcher Plugin

Run `agy-omp` directly in any Tern terminal (pass `--dangerously-skip-permissions` or enable **Full permissions (auto-approve)** in `/settings` to auto-approve tool & subagent requests; use `agy-omp login [--no-browser|--status]` / `agy-omp logout` from the CLI), or install the Luau launcher plugin (window half only; requires `bun`, `agy`, and `agy-omp` on `PATH`):

```sh
tern plugin install ./plugin
```

This adds commands to Tern's Command Palette (`Ctrl+Shift+P` / `Cmd+K`):
- **New Antigravity (OMP UI) tab**
- **Open Antigravity (OMP UI) beside**
- **Continue latest Antigravity (OMP UI) session**
- **New Antigravity (OMP UI · Full Permissions) tab**
- **Open Antigravity (OMP UI · Full Permissions) beside**

You can bind any preferred shortcuts to these commands in **Settings › Keyboard**.

## Slash Commands & Shortcuts (`agy-omp`)

| Command / Key | Action |
| --- | --- |
| `/model` or `Alt+P` / `Ctrl+M` | Switch Antigravity model + effort slider (Orchestrator, Gemini 4, Claude) — auto-synced with `agy` `settings.json` |
| `/orchestrator` (`/orch`) or `Alt+O` | Configure Orchestrator **Planner** & **Worker (Executor)** models + presets + live ACP worker reload |
| `/skills` (`/skill`) or `Alt+S` / `Ctrl+K` | Full searchable modal browser for all skills (Recent, Project, ClaudeKit `ck:*`, OMP, Antigravity plugins) |
| `/skill:<name>` or `/<skill>` | Invoke skills at start or inline mid-prompt (auto-deduplicates `ck:*`/`ck-*`, resolves local/OMP `SKILL.md`) |
| `--<flag>` after slash command | OMP-style flag autocomplete for skills (e.g. `/ck:cook --tdd --fast`, `/ck:plan --hard --html`) |
| `/mode` or `Alt+M` | Switch/cycle execution mode (`Default`, `Accept edits`, `Auto`, `Plan`) |
| `/effort` or `Shift+Tab` / `Alt+T` | Cycle or pick thinking / reasoning effort level (`Low`, `Medium`, `High`, `Extra`) |
| `/usage` (`/quota`) or `Alt+U` | Fetch on demand and show 5-hour & weekly Google Antigravity account quota usage (also shown in composer bar once fetched) |
| `/sessions` (`/resume`) / `/fork` | Browse & resume previous sessions (with folder scope toggle), or fork current conversation |
| `/new` / `/copy` / `/clear` | Start a new session / Copy last answer (OSC 52) / Clear visible transcript |
| `/rewind` (`/checkpoint`) | Restore workspace files to an isolated pre-turn git tree snapshot |
| `/btw <question>` | Ask an off-context side question (`agy --print`) without polluting chat |
| `/export [html\|md]` / `/handoff` | Export self-contained HTML/MD transcript (with SVGs) or copy handoff summary |
| `/stats [7d\|30d\|all]` | Show SQLite session & model telemetry table + AutoGraph chart |
| `/queue` / `/answer` | Manage queued follow-up prompts / reopen OMP-style interactive question popup |
| `!cmd` / `!!cmd` & `@diff` | Run 0-token shell command (`!!` injects output) · attach `@diff` `@staged` `@log` `@status` `@clipboard` |
| `/config` (`/settings`) | Open unified settings & ACP config picker (incl. SVG/Mermaid/AutoGraph, Question popup, StatusLine, Text-Predict) |
| `/login` / `/logout` | Sign in with Google, check auth status (`/login status`), or sign out & clear saved credentials |
| `/help` or `?` (empty prompt) | Show commands, skills & shortcuts modal (`Esc` twice clears draft, `Alt+Up` edits queued prompt) |
| `/`, `--`, or `@` in composer | Caret-anchored inline autocomplete (`Tab` accepts ghost completion without sending, `/skill:` opens skills inline) |
| `Ctrl+V` / `Alt+V` (or drag-drop) | Paste clipboard images (Windows, macOS via `osascript`, Linux via `wl-paste`/`xclip`), copied/dropped image files (PNG/JPEG/GIF/WebP/BMP), or auto-collapse large pastes (`Ctrl+Shift+V` pastes raw text) |
| `Enter` / `Ctrl+Enter` / `Esc` | Send prompt / Queue prompt after turn (`Ctrl+Q`) / Close overlay, cancel turn, or deny permission |

## Development & Tests

```sh
# From sdk/examples/agy-omp
bun install
bun run typecheck
bun test
```

## License

[MIT](LICENSE)
