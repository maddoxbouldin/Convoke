"use strict";

const path = require("node:path");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs, stripVTControlCharacters } = require("node:util");

const POLL_INTERVAL = 500;
const REMOTE_MODES = ["internet", "lan", "tailscale"];

const COMMANDS = [
  ["/new [directory]", "Start a chat in a working directory"],
  ["/chats", "List chats"],
  ["/resume <chat-id>", "Open a chat and show its transcript"],
  ["/models", "List available providers, models, and settings"],
  ["/model [provider] <model>", "Select the model for new prompts"],
  ["/reasoning <mode>", "Set reasoning for new prompts"],
  ["/speed <tier>", "Set speed for new prompts"],
  ["/permissions", "Display the desktop permission mode"],
  ["/agents", "List the chat's agents"],
  ["/agent <id|lead>", "Select an agent or return to the lead"],
  ["/attach <path>", "Attach a file to the next prompt"],
  ["/queue <prompt>", "Queue a follow-up"],
  ["/steer <prompt>", "Steer the current turn"],
  ["/stop", "Stop the active turn"],
  ["/answer <text|option-number>", "Answer the current question"],
  ["/approve", "Allow the pending approval"],
  ["/deny", "Deny the pending approval"],
  ["/remote <start|status|stop>", "Manage remote access"],
  ["/exit", "Exit the terminal"],
  ["/help", "Show commands"],
];

function commandHelp() {
  return COMMANDS.map(([command, description]) => `  ${command.padEnd(30)} ${description}`).join("\n");
}

const HELP = `Convoke terminal

Usage
  convoke [--resume <chat-id> | --continue] [options]
  convoke -p <prompt> [--resume <chat-id> | --continue] [options]
  convoke chats [--json]
  convoke models [--json]
  convoke remote start [internet|lan|tailscale] [--desktop-permissions]
  convoke remote status [--json]
  convoke remote stop [--json]

Options
  -p, --prompt <prompt>     Send one prompt and exit. Use - to read stdin.
  --cwd <directory>         Working directory for a new chat
  --provider <provider>     Provider for prompts
  --model <model>           Model for prompts
  --reasoning <mode>        Reasoning mode for prompts
  --speed <tier>            Service tier for prompts
  --file <path>             Attach a file. Can be repeated.
  --json                    Print the result as JSON (one-shot commands)
  -h, --help                Show help

Interactive commands
${commandHelp()}

Press Ctrl+C to stop an active turn. Press Ctrl+D to leave the terminal.
`;

const OPTIONS = {
  prompt: { type: "string", short: "p" },
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  resume: { type: "string" },
  continue: { type: "boolean" },
  provider: { type: "string" },
  model: { type: "string" },
  reasoning: { type: "string" },
  speed: { type: "string" },
  file: { type: "string", multiple: true },
  cwd: { type: "string" },
  "desktop-permissions": { type: "boolean" },
};

function fail(message) {
  throw new Error(message);
}

function parseTerminalArgs(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  if (values.help || positionals[0] === "help") return { command: "help" };
  const [command = "chat", ...args] = positionals;
  const allowed = {
    chat: ["prompt", "json", "resume", "continue", "provider", "model", "reasoning", "speed", "file", "cwd"],
    chats: ["json"],
    models: ["json"],
    remote: ["json", "desktop-permissions"],
  };
  if (!Object.hasOwn(allowed, command)) fail(`Unknown command: ${command}. See convoke --help.`);
  for (const name of Object.keys(values)) {
    if (!allowed[command].includes(name)) fail(`--${name} is unavailable with ${command}.`);
  }
  if (command !== "remote" && args.length) fail(`Unexpected argument: ${args[0]}.`);
  if (values.resume && values.continue) fail("Choose either --resume or --continue.");
  if (values.json && command === "chat" && values.prompt === undefined) fail("--json requires --prompt.");
  for (const [name, value] of Object.entries(values)) {
    if ([value].flat().some((item) => typeof item === "string" && !item.trim())) {
      fail(`--${name} requires a value.`);
    }
  }
  return { command, args, ...values };
}

function clean(value) {
  return stripVTControlCharacters(String(value ?? "")
    .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/\r\n/g, "\n"))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function writeLine(output, value) {
  output.write(`${clean(value)}\n`);
}

function writeJson(output, value) {
  output.write(`${JSON.stringify(value).replace(/[\x7f-\x9f]/g, (item) => `\\u${item.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
}

function formatChats(chats) {
  return chats.map((chat) => `${chat.id}  ${chat.title || "Untitled chat"}${chat.running ? "  (running)" : ""}`).join("\n")
    || "No chats yet.";
}

function formatModels(models) {
  return models.map(({ provider, model, label, reasoningModes = [], serviceTiers = [] }) => {
    const description = label && label !== model ? `  ${label}` : "";
    const reasoning = reasoningModes.length ? `  reasoning: ${reasoningModes.join(", ")}` : "";
    const speed = serviceTiers.length ? `  speed: ${serviceTiers.join(", ")}` : "";
    return `${provider} ${model}${description}${reasoning}${speed}`;
  }).join("\n") || "No models are available.";
}

function formatRemote(remote) {
  return [
    `Remote access: ${remote.status || (remote.enabled ? "enabled" : "off")}${remote.enabled && remote.mode ? ` (${remote.mode})` : ""}`,
    remote.url,
    remote.error,
  ].filter(Boolean).join("\n");
}

function remoteRequest(args, useDesktopPermissions = false) {
  const [action, mode, ...extra] = args;
  if (!["start", "status", "stop"].includes(action) || extra.length
      || (action === "start" ? mode && !REMOTE_MODES.includes(mode) : mode || useDesktopPermissions)) {
    fail("Usage: remote start [internet|lan|tailscale] [--desktop-permissions], remote status, or remote stop.");
  }
  return action === "start" ? { action, mode: mode || "lan", useDesktopPermissions } : { action };
}

function settingsFor(options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  return {
    cwd,
    files: (options.file || []).map((file) => path.resolve(file)),
    provider: options.provider,
    model: options.model,
    reasoningMode: options.reasoning,
    serviceTier: options.speed,
  };
}

function sendParams(id, text, { cwd, files, ...selection }, agentId, followUpMode) {
  const params = { text };
  for (const [key, value] of Object.entries(selection)) {
    if (value !== undefined) params[key] = value;
  }
  if (id) params.id = id;
  else params.cwd = cwd;
  if (files.length) params.files = files;
  if (agentId) params.agentId = agentId;
  if (followUpMode) params.followUpMode = followUpMode;
  return params;
}

async function resolveChat(rpc, options) {
  if (!options.continue) return options.resume;
  const chats = await rpc("chats", {});
  if (!chats.length) fail("There are no chats to continue.");
  const updated = (chat) => Number(chat.updatedAt) || Date.parse(chat.updatedAt) || 0;
  return chats.reduce((latest, chat) => updated(chat) > updated(latest) ? chat : latest).id;
}

function activeRun(run) {
  return Boolean(run?.running || run?.question || run?.approval);
}

function turnError(run) {
  return run?.error?.message || run?.error;
}

function turnExitCode(run) {
  if (run?.question || run?.approval) return 2;
  if (/^(?:cancelled|canceled|interrupted|aborted|stopped)$/i.test(run?.status)) return 130;
  if (turnError(run) || /^(?:failed|error)$/i.test(run?.status)) return 1;
  return 0;
}

async function runPrompt(rpc, options, id, { stdin, stdout, stderr }) {
  let prompt = options.prompt;
  if (prompt === "-") {
    stdin.setEncoding("utf8");
    prompt = "";
    for await (const chunk of stdin) prompt += chunk;
    if (!prompt.trim()) fail("Enter a prompt on standard input.");
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  try {
    let view = await rpc("send", { ...sendParams(id, prompt, settingsFor(options)), requireIdle: true });
    const turn = { id: view.id, runId: view.run?.id };
    if (!turn.runId) fail("Convoke did not start a turn.");
    while (view.run?.running && !view.run.question && !view.run.approval && !controller.signal.aborted) {
      await delay(POLL_INTERVAL, undefined, { signal: controller.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      if (!controller.signal.aborted) {
        view = await rpc("view", turn);
        if (view.run?.id !== turn.runId) fail("Convoke could not retrieve this turn.");
      }
    }
    if (controller.signal.aborted && view.run?.running) {
      view = await rpc("stop", turn);
      if (view.run?.id !== turn.runId) return 130;
    }
    if (options.json) writeJson(stdout, view);
    else if (view.run?.text) writeLine(stdout, clean(view.run.text).trimEnd());
    const code = controller.signal.aborted ? 130 : turnExitCode(view.run);
    if (code === 2) {
      const needs = view.run.question ? "an answer" : "an approval";
      writeLine(stderr, `This turn needs ${needs}. Open it with convoke --resume ${view.id}.`);
    } else if (code === 1) {
      writeLine(stderr, turnError(view.run) || "The turn failed.");
    }
    return code;
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
}

function interactiveDisplay(rl, stdout, terminal) {
  let visible = false;
  let closed = false;
  let prompt = "convoke> ";
  function clear() {
    if (!terminal || !visible) return;
    const { rows } = rl.getCursorPos();
    if (rows) readline.moveCursor(stdout, 0, -rows);
    readline.cursorTo(stdout, 0);
    readline.clearScreenDown(stdout);
    // The cursor was already moved up, so Readline can repaint from this row.
    rl.prevRows = 0;
    visible = false;
  }
  function redraw() {
    if (terminal && !closed) {
      rl.setPrompt(prompt);
      rl.prompt(true);
      visible = true;
    }
  }
  rl.on("line", () => { visible = false; });
  rl.on("close", () => { closed = true; });
  return {
    update(text = "", nextPrompt = prompt) {
      if (visible && !text && prompt === nextPrompt) return;
      clear();
      if (text) stdout.write(clean(text));
      prompt = nextPrompt;
      redraw();
    },
    close() {
      clear();
      rl.close();
    },
  };
}

function describeQuestion({ prompt, options = [] }) {
  return [
    prompt,
    ...options.map((option, index) => `  ${index + 1}. ${option}`),
    "Use /answer <text|option-number> to respond.",
  ].join("\n");
}

function turnOutput(run, previous) {
  if (!run) return { text: "", state: undefined };
  const current = previous?.id === run.id ? previous : { id: run.id, emitted: "", text: "" };
  const text = clean(run.text);
  let newOutput = "";
  let emitted = current.emitted;
  if (!text.startsWith(emitted)) emitted = "";
  const end = run.running && !run.question && !run.approval ? text.lastIndexOf("\n") + 1 : text.length;
  if (end > emitted.length) {
    const addition = text.slice(emitted.length, end);
    newOutput += addition.endsWith("\n") ? addition : `${addition}\n`;
    emitted = text.slice(0, end);
  }
  if (!activeRun(run) && current.status !== run.status) {
    if (turnExitCode(run) === 130) newOutput += "Turn stopped.\n";
    if (turnExitCode(run) === 1) newOutput += `${turnError(run) || "The turn failed."}\n`;
  }
  const questionKey = run.question?.id ?? run.question?.prompt;
  if (run.question && current.questionKey !== questionKey) {
    newOutput += `${describeQuestion(run.question)}\n`;
  }
  if (run.approval && current.approvalId !== run.approval.id) {
    newOutput += `${run.approval.description || "Approval requested"}\nUse /approve or /deny.\n`;
  }
  return {
    text: newOutput,
    state: { id: run.id, emitted, text, status: run.status, questionKey, approvalId: run.approval?.id },
  };
}

function completedReplies(view, previous, runState) {
  const known = new Set(previous?.messages?.map(({ id }) => id));
  return (view.messages || []).flatMap((message) => {
    if (message.role !== "assistant" || !message.runId || message.runId === view.run?.id) return [];
    const priorRun = message.runId === runState?.id;
    if (known.has(message.id) && !priorRun) return [];
    const text = clean(message.text);
    const emitted = priorRun ? runState.emitted : "";
    const addition = text.startsWith(emitted) ? text.slice(emitted.length) : text;
    return addition ? [addition.endsWith("\n") ? addition : `${addition}\n`] : [];
  }).join("");
}

function promptLabel(view, runState, agentId, width) {
  const agent = view?.agents?.find((item) => item.id === agentId);
  const prefix = agentId ? (agent?.label || agentId) : "convoke";
  const run = view?.run;
  if (!activeRun(run)) return `${clean(prefix).replace(/\s+/g, " ").slice(0, 20)}> `;
  const pending = runState?.text.slice(runState.emitted.length).trim();
  const activity = pending || run.activity || (run.question ? "question" : run.approval ? "approval" : "working");
  const flat = clean(`${prefix} · ${activity}`).replace(/\s+/g, " ");
  const limit = Math.max(8, Math.min(56, Math.floor((width || 80) / 2) - 3));
  return `${flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat}> `;
}

async function runInteractive(rpc, options, initialId, { stdin, stdout }) {
  const terminal = Boolean(stdin.isTTY && stdout.isTTY);
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal, crlfDelay: Infinity });
  const display = interactiveDisplay(rl, stdout, terminal);
  const settings = settingsFor(options);
  const initialCwd = settings.cwd;
  let view;
  let agentId;
  let runState;
  let polling;
  let pollError;
  let work = Promise.resolve();
  let closed = false;
  let exiting = false;
  let revision = 0;
  let pending = 0;

  function say(message) {
    display.update(`${message}\n`);
  }
  function requireChat() {
    if (!view?.id) fail("Start a chat or use /resume <chat-id> first.");
    return agentId ? { id: view.id, agentId } : { id: view.id };
  }
  function enqueue(task) {
    revision++;
    pending++;
    work = work.then(async () => {
      if (!exiting) await task();
    }).catch((error) => say(error.message)).finally(() => {
      pending--;
      schedulePoll();
    });
  }
  function schedulePoll() {
    if (polling !== undefined || pending || closed || !activeRun(view?.run)) return;
    polling = setTimeout(async () => {
      const pollRevision = revision;
      try {
        if (pending || closed || !activeRun(view?.run)) return;
        const response = await rpc("view", requireChat());
        if (revision !== pollRevision || closed) return;
        pollError = undefined;
        showView(response);
      } catch (error) {
        if (revision !== pollRevision || closed) return;
        if (pollError !== error.message) say(error.message);
        pollError = error.message;
      } finally {
        polling = undefined;
        schedulePoll();
      }
    }, POLL_INTERVAL);
  }
  function showView(nextView, transcript = false) {
    const previous = view;
    view = nextView;
    let output = "";
    if (transcript) {
      runState = undefined;
      output += `${view.title || "Untitled chat"} (${view.id})\n`;
      for (const message of view.messages || []) {
        output += `\n${message.role}: ${message.text}\n`;
      }
      const lastReply = view.run && (view.messages || []).findLast(({ role, runId }) =>
        role === "assistant" && runId === view.run.id);
      if (lastReply) {
        const text = clean(lastReply.text);
        runState = { id: view.run.id, emitted: text, text, status: view.run.status };
      }
    } else {
      if (!previous) output += `Chat ${view.id}\n`;
      output += completedReplies(view, previous, runState);
    }
    if (previous && previous.queued !== view.queued && view.queued) {
      output += `${view.queued} queued follow-up${view.queued === 1 ? "" : "s"}.\n`;
    }
    const update = turnOutput(view.run, runState);
    runState = update.state;
    display.update(output + update.text, promptLabel(view, runState, agentId, stdout.columns));
    schedulePoll();
  }
  async function send(text, followUpMode) {
    if (!text) fail("Enter a prompt.");
    const nextView = await rpc("send", sendParams(view?.id, text, settings, agentId, followUpMode));
    settings.files = [];
    showView(nextView);
  }
  async function stop() {
    if (!view?.run?.running) {
      say("There is no active turn.");
      return;
    }
    showView(await rpc("stop", { ...requireChat(), runId: view.run.id }));
  }
  async function resume(id, target) {
    if (!id) fail("Use /resume <chat-id>.");
    const nextView = await rpc("view", target ? { id, agentId: target } : { id });
    agentId = target;
    showView(nextView, true);
  }
  function select(name, property, value) {
    if (value) settings[property] = value;
    const configured = settings[property] || view?.lead?.[property] || "desktop default";
    say(`${name}: ${configured}`);
  }
  async function handleLine(line) {
    const input = line.trim();
    if (!input) return;
    if (!input.startsWith("/") || input.startsWith("//")) {
      await send(input.startsWith("//") ? input.slice(1) : input);
      return;
    }
    const [, command, argument = ""] = /^\/(\S*)(?:\s+([\s\S]*))?$/.exec(input);
    switch (command) {
      case "help":
        say(commandHelp());
        break;
      case "new":
        view = undefined;
        agentId = undefined;
        runState = undefined;
        settings.cwd = argument ? path.resolve(unquote(argument)) : initialCwd;
        settings.files = [];
        display.update(`New chat in ${settings.cwd}\n`, "convoke> ");
        break;
      case "chats":
        say(formatChats(await rpc("chats", {})));
        break;
      case "resume":
        await resume(argument);
        break;
      case "models":
        say(formatModels(await rpc("models", {})));
        break;
      case "model": {
        const [, provider, model] = /^(\S+)\s+(\S+)$/.exec(argument) || [];
        if (provider) settings.provider = provider;
        select("Model", "model", model || argument);
        break;
      }
      case "reasoning":
        select("Reasoning", "reasoningMode", argument);
        break;
      case "speed":
        select("Speed", "serviceTier", argument);
        break;
      case "permissions":
        if (argument) fail("Change the permission mode in the Convoke desktop settings.");
        say(`Permissions: ${view?.accessMode || "desktop default"}`);
        break;
      case "attach": {
        if (!argument) fail("Use /attach <path>.");
        const file = path.resolve(unquote(argument));
        settings.files.push(file);
        say(`Attached ${file} to the next prompt.`);
        break;
      }
      case "agents":
        requireChat();
        say((view.agents || []).map((agent) => `${agent.id}  ${agent.label || agent.model || "Agent"}${agent.status ? `  (${agent.status})` : ""}`).join("\n") || "This chat has no worker agents.");
        break;
      case "agent": {
        const { id } = requireChat();
        if (!argument) fail("Use /agent <id|lead>.");
        await resume(id, argument === "lead" ? undefined : argument);
        break;
      }
      case "queue":
      case "steer":
        await send(argument, command);
        break;
      case "stop":
        await stop();
        break;
      case "answer": {
        const question = view?.run?.question;
        if (!question) fail("There is no pending question.");
        if (!argument) fail("Use /answer <text|option-number>.");
        const number = /^\d+$/.test(argument) ? Number(argument) : 0;
        const text = question.options?.[number - 1] ?? argument;
        showView(await rpc("answer", { ...requireChat(), runId: view.run.id, questionId: question.id, text }));
        break;
      }
      case "approve":
      case "deny": {
        const approval = view?.run?.approval;
        if (!approval) fail("There is no pending approval.");
        if (argument) fail(`Use /${command} to resolve the displayed approval.`);
        const decision = command === "approve" ? "allow" : "deny";
        showView(await rpc("approve", { ...requireChat(), approvalId: approval.id, decision }));
        break;
      }
      case "remote": {
        const words = argument ? argument.split(/\s+/) : ["status"];
        const flag = "--desktop-permissions";
        const args = words.filter((arg) => arg !== flag);
        say(formatRemote(await rpc("remote", remoteRequest(args, args.length !== words.length))));
        break;
      }
      case "quit":
      case "exit":
        exiting = true;
        display.close();
        break;
      default:
        fail(`Unknown command: /${command}. Use /help for available commands.`);
    }
  }

  function onInterrupt() {
    enqueue(async () => {
      if (activeRun(view?.run)) await stop();
      else if (rl.line) {
        rl.write(null, { ctrl: true, name: "u" });
        display.update();
      } else {
        exiting = true;
        display.close();
      }
    });
  }

  const completion = new Promise((resolve) => {
    rl.once("close", () => {
      closed = true;
      clearTimeout(polling);
      resolve();
    });
  });
  say("Convoke terminal. Use /help for commands.");
  if (initialId) enqueue(() => resume(initialId));
  rl.on("line", (line) => enqueue(async () => {
    try {
      await handleLine(line);
    } finally {
      if (!exiting) display.update();
    }
  }));
  rl.on("SIGINT", onInterrupt);
  process.on("SIGINT", onInterrupt);
  try {
    await completion;
    await work;
    return 0;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

function unquote(value) {
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

async function runTerminal({ argv, rpc, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr }) {
  try {
    const options = parseTerminalArgs(argv);
    switch (options.command) {
      case "help":
        stdout.write(HELP);
        return 0;
      case "chats": {
        const chats = await rpc("chats", {});
        if (options.json) writeJson(stdout, chats);
        else writeLine(stdout, formatChats(chats));
        return 0;
      }
      case "models": {
        const models = await rpc("models", {});
        if (options.json) writeJson(stdout, models);
        else writeLine(stdout, formatModels(models));
        return 0;
      }
      case "remote": {
        const params = remoteRequest(options.args, options["desktop-permissions"]);
        const remote = await rpc("remote", params);
        if (options.json) writeJson(stdout, remote);
        else writeLine(stdout, formatRemote(remote));
        return remote.error ? 1 : 0;
      }
      case "chat": {
        const id = await resolveChat(rpc, options);
        const io = { stdin, stdout, stderr };
        return options.prompt !== undefined ? await runPrompt(rpc, options, id, io) : await runInteractive(rpc, options, id, io);
      }
    }
  } catch (error) {
    writeLine(stderr, error.message);
    return 1;
  }
}

module.exports = { runTerminal };
