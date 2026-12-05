#!/usr/bin/env node
// slopcoder — a slop, zero-config CLI coding agent for local models.
//
// Interactive: an opencode-style inline TUI. No upfront questions — the last
// (or first) detected model is picked automatically; switch with /models,
// cycle modes with shift+tab, set reasoning effort with /effort.
// Web: slop --web serves a browser UI with a workspace sidebar — many
// projects and sessions side by side, started from anywhere.
// Headless: slop -p "prompt" for people and automations.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Agent } from "./agent";
import { DATA_DIR, loadConfig, migrateLegacyBranding } from "./config";
import { ContextManager } from "./context";
import { EventBus } from "./events";
import { terminalLogo } from "./logo";
import { Plan } from "./plan";
import { buildSystemPrompt, loadAgentsMd } from "./prompt";
import { discoverSkills, renderSkillsPrompt } from "./skills";
import { Effort } from "./providers/types";
import { LoopConfig, LoopPolicy, resolveLoopConfig } from "./loop-policy";
import {
  effortAdvice,
  makeProvider,
  noBackendsMessage,
  prepareModel,
  reportCompactions,
  Session,
  SessionPrefs,
  sessionLine,
  setupWithoutLocalModels,
} from "./session";
import { Mode, ToolContext } from "./tools/index";
import { shutdownMcp } from "./mcp";
import { pickShell } from "./tools/shell";
import { TaskManager } from "./tools/tasks";
import { SessionStore } from "./store";
import { resolveMode } from "./theme";
import { Tui } from "./tui/tui";
import { UI } from "./ui";
import { c } from "./util";
import { askHubToOpen, pingHub, readHubRecord, WebHub } from "./web/hub";

const VERSION = require("../package.json").version as string;
const DEFAULT_WEB_PORT = 7433;

interface CliArgs {
  workspace: string;
  /** A folder was given on the command line (vs. defaulting to the cwd). */
  workspaceGiven?: boolean;
  mode?: Mode;
  model?: string;
  ctx?: number;
  print?: string;
  verify?: string;
  verifyAttempts?: number;
  effort?: Effort | null; // null = explicit "default"
  /** Strata loop-adapter policy override (else env / config / auto). */
  loop?: LoopPolicy;
  loopPasses?: number;
  web?: boolean;
  webPort?: number;
  help?: boolean;
  version?: boolean;
}

/** Parse a --ctx value: plain tokens ("65536") or a k suffix ("64k", "128k").
 * Returns NaN for anything else so the caller can reject it. */
function parseCtxValue(raw: string | undefined): number {
  const m = (raw ?? "").trim().toLowerCase().match(/^(\d+)(k)?$/);
  if (!m) return NaN;
  return Number(m[1]) * (m[2] ? 1024 : 1);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { workspace: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--version" || a === "-v") args.version = true;
    else if (a === "--mode" || a === "-m") {
      const v = argv[++i];
      const key = (v ?? "").toLowerCase();
      if (key === "plan" || key === "ro" || key === "read-only" || key === "readonly") args.mode = "plan";
      else if (key === "build" || key === "edit" || key === "e" || key === "write" || key === "w") args.mode = "build";
      else if (key === "auto" || key === "bypass" || key === "bypass-permissions" || key === "b" || key === "yolo" || key === "y")
        args.mode = "auto";
      else {
        console.error(`Unknown mode "${v}". Use plan, build, or auto.`);
        process.exit(1);
      }
    } else if (a === "--bypass" || a === "--bypass-permissions" || a === "--yolo") args.mode = "auto";
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--ctx") {
      args.ctx = parseCtxValue(argv[++i]);
      if (!Number.isSafeInteger(args.ctx) || args.ctx < 1024) {
        console.error("--ctx must be a whole number of at least 1024 tokens (a 64k / 128k suffix is accepted).");
        process.exit(1);
      }
    }
    else if (a === "--effort") {
      const v = argv[++i];
      if (v === "off" || v === "low" || v === "medium" || v === "high") args.effort = v;
      else if (v === "default") args.effort = null;
      else {
        console.error(`Unknown effort "${v}". Use off, low, medium, high, or default.`);
        process.exit(1);
      }
    } else if (a === "--loop") {
      const v = argv[++i];
      if (v === "auto" || v === "always" || v === "never") args.loop = v;
      else {
        console.error(`Unknown loop policy "${v}". Use auto, always, or never.`);
        process.exit(1);
      }
    } else if (a === "--loop-passes") {
      const v = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(v) || v < 1) {
        console.error("--loop-passes needs a positive integer.");
        process.exit(1);
      }
      args.loopPasses = v;
    } else if (a === "--verify") {
      args.verify = argv[++i];
      if (!args.verify?.trim()) throw new Error('--verify needs an acceptance command');
    } else if (a === "--verify-attempts") {
      args.verifyAttempts = Number(argv[++i]);
      if (!Number.isSafeInteger(args.verifyAttempts) || args.verifyAttempts < 1) throw new Error('--verify-attempts must be a positive whole number');
    } else if (a === "--print" || a === "-p") args.print = argv[++i];
    else if (a === "--web") {
      args.web = true;
      if (argv[i + 1] && /^\d+$/.test(argv[i + 1])) args.webPort = Number(argv[++i]);
    } else if (!a.startsWith("-")) {
      args.workspace = path.resolve(a);
      args.workspaceGiven = true;
    } else {
      console.error(`Unknown option "${a}". Try slop --help.`);
      process.exit(1);
    }
  }
  return args;
}

const HELP = `
${c.bold("slopcoder")} v${VERSION} — a slop, zero-config coding agent for local models.

Detects Ollama and LM Studio on this computer automatically — any port, Docker
containers included. Models on other machines: /models → "Find models on
another machine" searches your network or takes an address, and remembers it.

${c.bold("Usage:")}
  slop [workspace] [options]

${c.bold("Options:")}
  -m, --mode <plan|build|auto> plan: read and search files only. build: read/write
                               files and run commands inside the workspace;
                               anything reaching outside it asks y/n. auto: no
                               approvals at all.
  --model <name>               pick a model by (partial) name
  --ctx <tokens>               force a context window (Ollama: sends num_ctx). Accepts 65536 or 64k
  --verify <command>           headless acceptance gate; automatically repair failures
  --verify-attempts <count>     maximum acceptance checks (default 6; requires --verify)
  --effort <level>             reasoning effort: off, low, medium, high, default
  --loop <policy>              Strata loop_passes: auto (classify per task),
                               always (N passes), never (omit the field)
  --loop-passes <N>            passes used in loop mode (default 2)
  --web [port]                 browser UI (default port ${DEFAULT_WEB_PORT}): a sidebar of your
                               workspaces and sessions, an embedded browser and
                               terminal panel. Run it from anywhere; a second
                               slop --web adds its folder to the running UI.
  -p, --print "<prompt>"       headless: run a single prompt and exit
  -h, --help                   this help
  -v, --version                version

${c.bold("Keys:")}
  shift+tab   cycle mode (plan → build → auto), also mid-run
  /           slash commands (autocomplete menu)
  click       expand/collapse a tool call or the plan checklist
  esc         cancel a running turn · clear the input
  ctrl+c ×2   quit

${c.bold("Slash commands:")}
  /models     switch model         /tasks        background tasks
  /mode       set mode             /logs <id>    task output
  /effort     reasoning effort     /stop <id>    kill a task
  /context    context usage        /sessions     switch or manage saved sessions
  /compact    compact now          /clear        start a fresh session
  /statistic  project token usage  /exit         quit
`;

/** Node fires 'exit' on normal termination but NOT on a killing signal, so
 * background tasks (dev servers) survive a closed terminal (SIGHUP) or `kill`
 * (SIGTERM) unless we handle those explicitly. Runs synchronous cleanup then
 * re-exits so the 'exit' path is still reached. */
function installSignalCleanup(cleanup: () => void): void {
  let done = false;
  const run = (code: number) => {
    if (done) return;
    done = true;
    try {
      cleanup();
    } catch {
      /* best effort */
    }
    process.exit(code);
  };
  process.on("SIGTERM", () => run(143));
  process.on("SIGHUP", () => run(129));
  process.on("SIGINT", () => run(130));
}

function prefsOf(args: CliArgs): SessionPrefs {
  return { mode: args.mode, model: args.model, ctx: args.ctx, effort: args.effort, loop: args.loop, loopPasses: args.loopPasses };
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  migrateLegacyBranding();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (args.verify && (!args.print || args.web)) throw new Error('--verify requires a headless -p run');
  if (args.verifyAttempts !== undefined && !args.verify) throw new Error('--verify-attempts requires --verify');
  if (!fs.existsSync(args.workspace) || !fs.statSync(args.workspace).isDirectory()) {
    console.error(`Workspace folder does not exist: ${args.workspace}`);
    process.exit(1);
  }

  if (args.print !== undefined) await runHeadless(args);
  else if (args.web) await runWeb(args);
  else await runInteractive(args);
}

// ---- headless (-p) ---------------------------------------------------------

async function runHeadless(args: CliArgs): Promise<void> {
  const ui = new UI();
  const bus = new EventBus();
  const cfg = loadConfig();
  const chosen = await prepareModel(prefsOf(args), cfg);
  if (!chosen) {
    ui.println(noBackendsMessage());
    ui.close();
    process.exit(1);
  }
  const mode = args.mode ?? cfg.lastMode ?? "build";

  const shell = pickShell();
  const provider = makeProvider(chosen);
  provider.setEffort(args.effort !== undefined ? args.effort : (cfg.effort ?? null));
  const taskManager = new TaskManager(args.workspace);
  const toolCtx: ToolContext = {
    workspace: args.workspace,
    taskManager,
    plan: new Plan(),
    filesTouched: new Set(),
    commandsRun: [],
    skillsLoaded: new Set(),
  };
  const ctxMgr = new ContextManager(chosen.contextWindow, provider.maxOutputTokens);
  const agentsMd = loadAgentsMd(args.workspace);
  if (agentsMd) ui.status(`· AGENTS.md loaded (${agentsMd.split("\n").length} lines)`);
  const skills = discoverSkills(args.workspace);
  const skillsSection = renderSkillsPrompt(skills);
  if (skillsSection) ui.status(`· ${skills.length} skill${skills.length === 1 ? "" : "s"} available`);
  const systemPrompt = buildSystemPrompt({ workspace: args.workspace, mode, shellLabel: shell.label, agentsMd, skills: skillsSection });
  const agent = new Agent(provider, mode, systemPrompt, toolCtx, ctxMgr, bus, ui, false, 1000,
    args.verify ? { command: args.verify, maxAttempts: args.verifyAttempts } : undefined,
    resolveLoopConfig({ policy: args.loop, passes: args.loopPasses }, { policy: cfg.loopPolicy, passes: cfg.loopPasses }));
  reportCompactions(bus, ui);
  process.on("exit", () => { shutdownMcp(); taskManager.killAll(); });
  installSignalCleanup(() => { shutdownMcp(); taskManager.killAll(); });

  ui.println(sessionLine(chosen, mode));
  if (chosen.note) ui.warn(`  ${chosen.note}`);
  const effortSetting = args.effort !== undefined ? args.effort : (cfg.effort ?? null);
  ui.status(`  effort ${provider.effortLabel() ?? effortSetting ?? "default"}`);
  const advice = effortAdvice(chosen, effortSetting);
  if (advice) ui.warn(`  ${advice}`);
  try {
    await agent.runTurn(args.print!);
    if (agent.outcome !== "completed") process.exitCode = 1;
  } catch (err: any) {
    ui.error(`\n${err?.message ?? err}`);
    process.exitCode = 1;
  }
  const st = agent.lastTurnStats;
  if (st) {
    // Machine-readable summary for scripts/benchmarks comparing backends.
    process.stderr.write(
      `[stats] ${JSON.stringify({
        backend: chosen.backend,
        outcome: agent.outcome,
        verification: agent.verificationResult ? { attempts: agent.verificationResult.attempts, passed: agent.verificationResult.passed } : null,
        model: chosen.id,
        durationMs: st.durationMs,
        modelCalls: st.modelCalls,
        toolCalls: st.toolCalls,
        generatedTokens: st.generatedTokens,
        thinkingTokensEst: Math.round(st.thinkingChars / 4),
        genTokPerSec: st.genSeconds > 0 ? Math.round(st.generatedTokens / st.genSeconds) : null,
        promptTokensLast: st.promptTokensLast,
        promptTokens: agent.totalPromptTokens,
        completionTokens: agent.totalCompletionTokens,
        contextWindow: chosen.contextWindow,
        planDone: toolCtx.plan.exists ? `${toolCtx.plan.doneCount}/${toolCtx.plan.steps.length}` : null,
      })}\n`
    );
  }
  // Kill MCP servers here too: their child processes would otherwise keep
  // the event loop alive and hang the natural exit of a -p run.
  shutdownMcp();
  taskManager.killAll();
  ui.close();
}

// ---- interactive TUI -------------------------------------------------------

async function runInteractive(args: CliArgs): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error(
      'Interactive mode needs a terminal. For headless use, run: slop -p "your prompt" — or serve a browser UI with --web'
    );
    process.exit(1);
  }

  const cfg = loadConfig();
  process.stdout.write(c.dim("· looking for Ollama and LM Studio…"));
  let chosen = await prepareModel(prefsOf(args), cfg, (label) => {
    process.stdout.write("\r\x1b[2K" + c.dim(`· ${label}…`));
  });
  process.stdout.write("\r\x1b[2K");

  const tui = new Tui(await resolveMode(cfg.theme));
  // The banner lives inside the transcript, so it stays visible on the
  // alternate screen instead of being wiped when the TUI takes over.
  tui.banner = terminalLogo(process.stdout.columns || 80, VERSION);
  if (!chosen) {
    // Nothing on this computer: open the TUI early and offer to look on the
    // network. Until a session exists, esc/ctrl+c while it searches quits.
    tui.onCancel = () => {
      tui.close();
      process.exit(130);
    };
    tui.start();
    chosen = await setupWithoutLocalModels(tui, prefsOf(args));
    if (!chosen) {
      tui.close();
      console.log(noBackendsMessage());
      process.exit(1);
    }
  }

  const session = new Session(tui, {
    workspace: args.workspace,
    chosen,
    prefs: prefsOf(args),
    cfg,
    help: HELP,
    store: new SessionStore(DATA_DIR),
  });
  session.onExit = () => process.exit(0);
  process.on("exit", () => session.taskManager.killAll());
  installSignalCleanup(() => {
    session.taskManager.killAll();
    try {
      tui.close(); // restore the raw-mode terminal on signal death
    } catch {
      /* best effort */
    }
  });

  tui.start();
  session.announce();
  tui.println("");
  await session.run();
}

// ---- web hub (--web) -------------------------------------------------------

/** The home folder or a drive root is not a project: launching there opens
 * the hub with the sidebar and lets the user pick a workspace. */
function isHomeOrRoot(p: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const r = path.resolve(p);
  return norm(r) === norm(os.homedir()) || path.dirname(r) === r;
}

async function runWeb(args: CliArgs): Promise<void> {
  console.log(`${c.bold("slop")}${c.dim(c.bold("coder"))} ${c.dim("v" + VERSION + " · web")}`);
  const port = args.webPort ?? DEFAULT_WEB_PORT;
  const workspace = args.workspace;
  const autoStart = !!args.workspaceGiven || !isHomeOrRoot(workspace);

  // A hub is already running: hand it this folder instead of starting another.
  const rec = readHubRecord();
  if (rec && (args.webPort === undefined || rec.port === port) && (await pingHub(rec))) {
    const r = await askHubToOpen(rec, workspace, autoStart);
    if (r) {
      const url = `http://127.0.0.1:${rec.port}/?k=${rec.token}${r.id ? "#" + r.id : ""}`;
      console.log(
        `\n  ${autoStart ? "started a session for" : "added"} ${workspace} in the running web UI:\n  ${url}\n`
      );
      return;
    }
  }

  const hub = new WebHub({ port, prefs: prefsOf(args), help: HELP, version: VERSION });
  try {
    await hub.start();
  } catch (err: any) {
    if (err?.code === "EADDRINUSE") {
      console.error(`\nPort ${port} is already in use. Pick another with: slop --web ${port + 1}`);
      process.exit(1);
    }
    throw err;
  }
  process.on("exit", () => hub.shutdownSync());
  installSignalCleanup(() => hub.shutdownSync());

  if (autoStart) hub.openSession(workspace);
  console.log(
    `\n  slopcoder web UI:  ${hub.url()}\n  ${
      autoStart ? `workspace ${workspace}` : "pick a workspace in the sidebar"
    } · ctrl+c stops the server\n`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
