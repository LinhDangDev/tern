# agy-omp

OMP-style **Tern Surface Protocol (TSP)** UI and transparent **ACP stdio proxy** for **Google Antigravity** (`agy acp --process-per-session`).

This optional example comes from [agy-omp](https://github.com/LinhDangDev/agy-omp).
It does not replace Tern's built-in Antigravity agent. Use the proxy for Tern's
own chat, or run the separate TSP frontend to experiment with rendering.

The standalone frontend uses Tern's native `omp.editor`, `omp.working`, `omp.welcome`, `omp.user`, `omp.assistant`, `omp.thinking`, `omp.run`, `omp.overlay.permission`, `omp.autocomplete`, and `omp.overlay.hotkeys` TSP roles (matching `tern acp` layout, Fold Work, Fold Thinking, `+A -R` diff review, composer-anchored pickers, OSC 7501/9;4 status, SVG logo blob upload, and native IME editing). Its TSP transport is the repository's TypeScript SDK (`sdk/typescript`: session handshake, input parser, key decoder, surface/view reconciliation, framing and flow control) rather than local copies.

### YOLO mode

`/yolo [on | off | status]` (standalone UI, proxy, and `/mode` picker) is a virtual mode that auto-approves tool permission requests without passing `--dangerously-skip-permissions` to `agy`. Enabling it switches the upstream worker to its most permissive native backing mode (`auto`, `accept-edits`, `default`, or any non-`plan` mode) and remembers the previous user mode. Disabling it restores that mode; switching upstream to `plan` turns YOLO off. The chosen default mode is persisted atomically in `${XDG_CONFIG_HOME:-~/.config}/agy-omp/settings.json` (migrating the legacy `~/.agy-omp-settings.json`), and `/mode` accepts `yolo` as well as `--mode yolo` on startup.

`--dangerously-skip-permissions` remains the launch-time equivalent: it starts the UI in YOLO mode, passes the flag to `agy`, and auto-approves permission requests. **Full permissions (auto-approve)** in `/settings` is separate: it keeps auto-approval at the ACP worker level even when the YOLO UI mode is off.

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

### Use `agy` in a Tern shell (optional)

After linking this checkout with `bun link`, add the appropriate line to
your shell startup file. Replace the example path with your Tern checkout:

```powershell
# PowerShell: $PROFILE
. 'D:/path/to/tern/sdk/examples/agy-omp/shell/agy-omp.ps1'
```

```bash
# Bash: ~/.bashrc
source '/path/to/tern/sdk/examples/agy-omp/shell/agy-omp.bash'
```

Open a new pane. In a Tern shell with native surfaces enabled, `agy` opens
the standalone UI and forwards arguments to `agy-omp`. An explicit
`agy acp …` still starts the original Antigravity ACP server. Outside Tern,
or with `TERN_TSP=0` at shell startup, the scripts leave `agy` unchanged.
No executable on `PATH` is replaced. Remove the startup line and open a new
shell to undo the integration.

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
- **Default model auto-sync** on `session/new`, `session/load`, and `session/resume`.
- **Clean `/` autocomplete**: deduplicates `ck:*` / `ck-*` skills, trims multi-line descriptions to single-line hints, adds `--flag` hints, and merges local skills (`~/.omp/agent/skills`, `.claude/skills`, `.agents/skills`).
- **Commands and context**: `/orch`, `/skills`, `/usage`, `/yolo`, `/restore` (`/checkpoint`), `/btw`, `/export`, `/handoff`, `/stats`, `/pick`, shell commands, Git and clipboard mentions, `/login`, and `/signout` (`/logout` and `/rewind` are Tern's own local commands and never reach the proxy). `/yolo` and `/mode` persist the default mode to `${XDG_CONFIG_HOME:-~/.config}/agy-omp/settings.json` (legacy `~/.agy-omp-settings.json` is migrated).
- **OMP Visual Rendering**: Streams fenced ` ```svg ` & ` ```mermaid ` diagrams plus automatic `autoGraph` charts (Bar, Line, Pareto Scatter) underneath numeric Markdown tables (`image/svg+xml` or PNG fallback).

### 2. Standalone OMP-style TSP UI (`agy-omp`) + Tern Launcher Plugin

Run `agy-omp` directly in any Tern terminal (use `/yolo` or `--mode yolo` for auto-approved tool requests without launching the worker with `--dangerously-skip-permissions`; or pass `--dangerously-skip-permissions` / enable **Full permissions (auto-approve)** in `/settings`, and use `agy-omp login [--no-browser|--status]` / `agy-omp logout` from the CLI), or install the Luau launcher & session-recovery plugin (`host.luau` + `window.luau`; requires `bun`, `agy`, and `agy-omp` on `PATH`):

```sh
tern plugin install ./plugin
```

Features & Command Palette (`Ctrl+Shift+P` / `Cmd+K`) commands:
- **New Antigravity (OMP UI) tab**
- **Open Antigravity (OMP UI) beside**
- **Continue latest Antigravity (OMP UI) session**
- **New Antigravity (OMP UI · Full Permissions) tab**
- **Open Antigravity (OMP UI · Full Permissions) beside**
- **Restore interrupted Antigravity (OMP UI) sessions** (pick one or restore all interrupted sessions after a restart)
- **Toggle Antigravity (OMP UI) auto-resume** (automatically resumes interrupted `agy-omp` panes across Tern daemon or machine restarts, including remote hosts when the plugin is installed on the host daemon)
- **Exit resume hint**: exiting an active `agy-omp` session prints an `agy-omp --resume <sessionId>` command in the terminal scrollback

You can bind any preferred shortcuts to these commands in **Settings › Keyboard**.

## Slash Commands & Shortcuts (`agy-omp`)

| Command / Key | Action |
| --- | --- |
| `/model` or `Alt+P` / `Ctrl+M` | Switch Antigravity model + effort slider (Orchestrator, Gemini 4, Claude) — auto-synced with `agy` `settings.json` |
| `/orchestrator` (`/orch`) or `Alt+O` | Configure Orchestrator **Planner** & **Worker (Executor)** models + presets + live ACP worker reload |
| `/skills` (`/skill`) or `Alt+S` / `Ctrl+K` | Full searchable modal browser for all skills (Recent, Project, ClaudeKit `ck:*`, OMP, Antigravity plugins) |
| `/skill:<name>` or `/<skill>` | Invoke skills at start or inline mid-prompt (auto-deduplicates `ck:*`/`ck-*`, resolves local/OMP `SKILL.md`) |
| `--<flag>` after slash command | OMP-style flag autocomplete for skills (e.g. `/ck:cook --tdd --fast`, `/ck:plan --hard --html`) |
| `/mode` or `Alt+M` | Switch/cycle execution mode (`Default`, `Accept edits`, `Auto`, `Plan`, `YOLO`) — `/mode yolo` enables auto-approval without `--dangerously-skip-permissions` |
| `/yolo [on\|off\|status]` | Toggle or inspect YOLO mode (auto-approve all permission requests, restore previous mode on `off`; persisted default mode) |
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

## Visual evidence (PR captures)

Because the repository keeps binary images out of Git, the After captures for this example are kept outside the commit for the PR discussion: rendered Markdown + inline SVG chat and mode picker in dark, desktop light, a compact `860×620` viewport, the YOLO-enabled chip/toast state, and the inline permission-approval UI with diff review. They were captured headlessly through `tern shot` against a deterministic ACP stub; no mobile app code changes.

## Development & Tests

```sh
# From sdk/examples/agy-omp
bun install
bun run typecheck
bun test
```

## License

[MIT](LICENSE)
