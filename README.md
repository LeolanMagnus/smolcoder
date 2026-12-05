# slopcoder

A slop coding agent for the models already running on your machine.

If you have Ollama or LM Studio running, you are two commands away from a coding assistant that reads your code, edits files, runs your tests and starts your dev server. No API key and no config file. Nothing leaves your machine except requests to the model server you chose.

```bash
npm install -g slopcoder
slop
```

## Setup

You need two things.

1. **Node.js 18 or newer** from [nodejs.org](https://nodejs.org).
2. **A local model server.** Either [Ollama](https://ollama.com) with a tool-capable model pulled (`ollama pull qwen3` is a good start), or [LM Studio](https://lmstudio.ai) with a model loaded and its local server running (Developer tab, then Start Server).

Then install slopcoder and start it inside a project:

```bash
npm install -g slopcoder
cd your-project
slop
```

`npx slopcoder` works too if you would rather not install anything globally.

slopcoder finds your server, lists the models you already have, and opens a chat. It remembers the model and permission mode you used last time.

Both servers are found the same way, with nothing to set up: on their usual ports, on a port you changed (LM Studio's is read from its own settings, Ollama's from `OLLAMA_HOST`), inside Docker or Podman containers that publish the port, and on the host machine when slopcoder itself runs in WSL or a container.

If your models run on a different computer, see [Using models on another machine](#using-models-on-another-machine).

## Using it

Type what you want done and press enter. The agent reads files, edits them and runs commands inside your project folder, and says what it is doing as it goes. After it edits files it runs your project's build and test scripts and repairs what fails.

| Key | What it does |
|---|---|
| `/` | Opens the command menu |
| `shift+tab` | Cycles the mode: plan, build, auto — works while the agent is running |
| `click` | Expands or collapses a tool call or the plan checklist |
| `esc` | Cancels the running turn, or clears the input |
| `ctrl+c` twice | Quits |

The line under the input shows the mode, the model, the reasoning effort, how full the context window is, and any background tasks.

### Commands

| Command | What it does |
|---|---|
| `/models` | Switch model, or add models from other machines |
| `/mode` | Set the mode (`plan`, `build`, `auto`). Takes effect at once, even mid-run |
| `/effort` | Set reasoning effort (`off`, `low`, `medium`, `high`, `default`) |
| `/plan` | Show the agent's checklist |
| `/context` | Show context window usage |
| `/compact` | Compact the conversation now |
| `/tasks`, `/logs <id>`, `/stop <id>` | Inspect and stop background tasks such as dev servers |
| `/sessions` | Switch between saved sessions, or start/rename/delete one |
| `/statistic` | Total tokens spent on this project across all its sessions |
| `/clear` | Start a fresh session |
| `/help`, `/exit` | Help and quit |

Sessions are saved as you work, under `~/.slopcoder/sessions/`. `/sessions` lists the ones for this folder — pick one to resume, or start, rename or delete a session there. The same saved sessions appear in the web UI, and the ones from the web UI can be resumed in the terminal.

### Modes

| Mode | Files | Commands |
|---|---|---|
| `plan` | read and search only | none |
| `build` (default) | read, write, edit | run freely inside the project folder; anything reaching outside it asks you first |
| `auto` | read, write, edit | never asks |

File access stops at the project folder. In build mode, a command that reaches outside it (another folder, your home directory, a global install) asks for approval first and says why. This is a text check on the command, not an operating-system sandbox, so use plan mode on code you do not trust. Fetching a web page (`web_fetch`) is read-only and available in every mode.

### Options

```bash
slop                            # current folder
slop path/to/project            # a specific project
slop --model qwen3              # pick a model by partial name
slop --effort off               # no thinking: fastest for long tool loops
slop --mode auto                # never ask for approval
slop --ctx 16384                # cap the context window
slop --web                      # browser UI (see below)
slop -p "fix the failing test"  # headless: run one prompt, print the transcript, exit
slop -p "build the app" --verify "npm test"   # headless with an acceptance command
slop --loop auto                # pick loop_passes per task (default)
slop --loop never               # never send loop_passes (plain Ollama/LM Studio)
slop --loop-passes 3            # passes used for deep-thinking tasks
```

With `--verify`, the command has to pass before the run counts as done. Failures go back to the agent to repair, six attempts by default. `--verify-attempts 12` allows more.

## Loop-adapter mode (`loop_passes`)

Servers that expose Strata's loop adapter on the OpenAI-compatible endpoint accept an extra
per-request field in the `/v1/chat/completions` body: `loop_passes: 1` skips the adapter's
extra passes (raw model speed), `loop_passes: 2` (or more) asks it to think deeper.
smolcoder picks this **per request** based on the task text, once per turn, so every model
call in the turn's tool loop carries the same value.

| Mode | When | Field sent |
|---|---|---|
| Fast (1 pass, `loop_direct_t1: true`) | routine work: comments, renames, formatting, "quickly …", greetings | `loop_passes: 1` |
| Loop (N passes, default 2) | design, architecture, debugging "find the cause", invariants, refactors, "analyze/think deeply" | `loop_passes: 2` |
| Never | `--loop never` or a plain server | nothing — the request body stays exactly as before |

Choose the policy with (highest first): `--loop auto|always|never` and `--loop-passes N`,
then `SMOLCODER_LOOP_POLICY` / `SMOLCODER_LOOP_PASSES` (the older `SLOPCODER_*` names work
too), then `loopPolicy` / `loopPasses` in `~/.slopcoder.json`, then the defaults
(`auto` / `2`). `always` forces N for every turn; `never` disables the feature entirely.

If a server rejects the unknown field with a 4xx naming it, the provider remembers that and
omits `loop_passes` / `loop_direct_t1` on every later call — the same fallback ladder the
`reasoning_effort` flag already uses, so plain Ollama and LM Studio keep working untouched.
Manual choices stay authoritative: `/effort` and `--mode` are unaffected, and `--loop never`
overrides any auto classification.

Try it against Strata: the prompt "быстро добавь комментарии" goes out with
`loop_passes: 1`, while "спроектируй сетевой протокол" carries `loop_passes: 2`.
The rules are plain regexes in [loop-policy.ts](src/loop-policy.ts) — extend them freely.

Implementation: [loop policy](src/loop-policy.ts) (classifier + config merge),
[LM Studio provider](src/providers/lmstudio.ts) (body + unsupported-field latch),
[agent loop](src/agent.ts) (one decision per turn, forwarded on every call).

## Using models on another machine

The models do not have to run on the computer you code on. A desktop with a big GPU can serve a laptop, and you can add as many machines as you have. Everything below happens inside slopcoder. There is no file to edit and no command to run.

### 1. Let the other machine accept connections

Ollama and LM Studio only answer their own computer until you tell them otherwise. Do this once, on the machine that runs the models.

| Server | What to turn on |
|---|---|
| Ollama (Windows, macOS) | Settings → **Expose Ollama to the network** |
| Ollama (Linux, headless) | Set `OLLAMA_HOST=0.0.0.0` for the service and restart it |
| LM Studio | Developer → Local Server → **Serve on Local Network** |

On Windows the firewall asks the first time the server listens on the network. Allow it for Private networks.

### 2. Find it from slopcoder

Open the model picker: type `/models` in the terminal, or click the model name in the web UI. Choose **Find models on another machine**.

- **Search my network** shows the range it is about to search, for example `192.168.1.0/24`, then looks for Ollama and LM Studio on it. This takes a few seconds. Every machine it finds is listed with what it runs, such as `gpu-box (192.168.1.50) · Ollama · 12 models`. Pick one and its models join your list. Pick again to add more.
- **Enter an address** is for machines a search cannot reach: a VPN or Tailscale address, another subnet, or a server on the internet. Type an IP (`192.168.1.50`), a name (`gpu-box.local`), a host and port (`gpu-box:4321`) or a URL (`https://llm.example.com`). For a bare IP or name, slopcoder tries both servers' usual ports and works out which one is there.

If no server is running on your own computer, slopcoder offers to find one on another machine at startup instead of exiting.

### 3. Use it like any other model

Models from other machines appear in the picker with the machine's name next to them, below the ones on your own computer. The status line shows where the current model runs, for example `qwen3:32b ollama @ gpu-box`.

- Added machines are remembered and checked every time slopcoder starts. One that is switched off is skipped, and its models come back when it does.
- The model you used last is remembered together with its machine, so the same model name on two machines is never confused.
- In the web UI, sessions on different machines run at the same time. Sessions on the same machine take turns.
- **Network hosts** in the model picker renames or removes a machine. If one stops answering because your router gave it a new address, **Look for it again** finds it and keeps its name.
- Headless runs (`slop -p`) use the machines you already added. They never search the network.

### Before you add a machine

slopcoder sends your code and prompts to the server you choose, and runs the tool calls that come back. A machine found by a search is never used until you pick it, so only pick machines you trust. For an address outside your own network over plain `http://`, slopcoder warns that the traffic is unencrypted and asks again before adding it.

### If nothing is found

- The server on the other machine is not accepting connections yet. Check step 1, and that the machine is awake.
- On macOS, allow your terminal app under System Settings → Privacy & Security → Local Network. Without that, nothing on the network is visible and no error is shown.
- The search covers the private network your computer is on. On a very large network it searches the 254 addresses around your own. Use **Enter an address** for anything further away.
- A server that needs an API key or login in front of it is not supported yet.

## The web UI

`slop --web` opens a browser UI and prints a private link. The server only listens on your machine, and the link carries a random key.

- **Workspaces and sessions.** The sidebar lists your project folders, each with its own sessions. Run several at once and switch between them while they work.
- **Sessions survive restarts.** Past sessions stay in the sidebar and resume with a click. Transcripts live under `~/.slopcoder/sessions/`.
- **Paste screenshots and files.** Paste an image with `ctrl+v` or right-click and choose Paste, drop files onto the chat, or click the paperclip. Images go to the model when it can see them, and the chip warns you when it cannot. Text files are added to your message.
- **Browser and terminal panels.** Preview the dev server the agent started, or open a shell in the workspace, next to the chat.
- **One server for everything.** Running `slop --web` in another folder adds it to the UI that is already open.

## MCP servers (optional)

slopcoder can start [MCP](https://modelcontextprotocol.io) servers over stdio. Their tools join the agent's toolset as `mcp_<server>_<tool>`, so even a Blender viewport or a design tool can be driven from the same chat. Add them to `~/.slopcoder.json`:

```json
{
  "mcpServers": {
    "blender": { "command": "uvx", "args": ["mcp-for-blender"] }
  }
}
```

- Adding an entry is the trust decision: everything a server exposes is callable without further prompts. Only configure servers you would run their commands from.
- Up to twelve MCP tools are added by default, in config order — every schema is billed against the model's context window on every request. Raise the total with `"maxMcpTools"` in `~/.slopcoder.json` (for example `28` for two 14-tool servers).
- Plan mode hides MCP tools unless the server sets `"allowInPlan": true`.
- Per server: `command` (required), `args`, `env`, `timeoutMs` (default 120000), `enabled: false` to keep an entry but skip it.
- Servers start with the first message of a session. A server that fails to start is reported in one line and the session continues without it.
- When a tool returns an image — a Blender render, a screenshot — it is saved under `.slopcoder/mcp/` in the workspace and attached to the conversation so a vision model can look at the result.
- On Windows, if `uvx` is not found directly, use `"command": "cmd", "args": ["/c", "uvx", "mcp-for-blender"]`.

## Skills (optional)

A skill is a reusable workflow saved as markdown — a `<name>/SKILL.md` folder with a small frontmatter, the same shape Claude Code uses:

```markdown
---
name: retopology
description: Clean up a sculpted mesh with a retopology pass before UV unwrapping.
---

1. Inspect the mesh for n-gons and uneven density.
2. ...
```

Put skills anywhere slopcoder looks: `.slopcoder/skills/` or `.claude/skills/` in the workspace, or `~/.slopcoder/skills/` and `~/.claude/skills/` for every project. On a name clash the more specific folder wins.

- Every skill's name and description ride in the system prompt (capped, so a small context window stays usable); the full text loads only when the agent needs it, through the `skill` tool.
- The agent loads a skill automatically when a task matches its description. "Use the retopology skill" also works.
- The `skill` tool works in plan mode too — skills are read-only instructions.
- A skill added while a session is running is found without a restart.
- When a long session compacts, the loaded skill's text drops out with the history, so the hand-over note keeps a line saying which skills are still in force and to re-load one if its steps are gone.

## Why it works well with local models

Local models are free and private, but they give you less to work with. The context window is small, generation is slower, and long instructions get lost. slopcoder is built around those limits.

- **It stays out of the model's way.** A short system prompt and ten simple tools (six in plan mode) leave most of the window for your code. Optional MCP tools join the same set, capped at twelve by default (`"maxMcpTools"` raises it).
- **It watches the real window.** It asks the server how much context is actually loaded, shows a meter, and keeps room for the reply. A model that advertises a 128k window is often loaded with 4k, and slopcoder budgets for the 4k.
- **It tidies up as it goes, not just before the window fills.** Once a large file is written, its body is dropped from the conversation immediately — the code is on disk and can be re-read. Old file reads and command output are cleared next. Only then does it ask the model for a short handover. Your request and the checklist are never summarized away.
- **It keeps the plan outside the conversation.** The to-do list and the notes for the current step live in slopcoder itself, so they survive any summary. If a long run has no plan, the agent is reminded once to make one; step text is kept short.
- **It uses the waiting time.** While a long command runs, the same model can prepare that handover in the background. Coding always comes first.
- **It recovers from hiccups.** A stalled stream, a cut-off reply or a tool call that keeps failing gets retried or stopped with a clear message. Large files are written in appendable parts, and a cut-off write keeps what it already generated instead of starting over.

The full mechanics are in [docs/how-it-works.md](docs/how-it-works.md): the context budget, compaction, planning, checks, and how this compares with other agents.

## Tips

- **Give it a memory.** Put your conventions and commands in an `AGENTS.md` file at the project root. It is loaded every session and survives compaction.
- **Turn thinking off for long jobs.** `/effort off` leaves more of each reply for tool calls and code.
- **Let it run things in the background.** Dev servers and watchers run as background tasks. Check them with `/tasks` and `/logs`, stop them with `/stop`.
- **Backend notes.** Benchmarks and Ollama versus LM Studio tuning are in [docs/backend-notes.md](docs/backend-notes.md).

## Contributing

Issues and pull requests are welcome at [github.com/LeolanMagnus/slopcoder](https://github.com/LeolanMagnus/slopcoder). Clone it, run `npm install`, then `npm test`.

## License

[MIT](LICENSE)
