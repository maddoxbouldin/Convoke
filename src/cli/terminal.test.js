"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { runTerminal } = require("./terminal");

function start(argv, rpc, { input, onOutput } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let output = "";
  let errors = "";
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  stdout.on("data", (chunk) => {
    output += chunk;
    onOutput?.(output, stdin);
  });
  stderr.on("data", (chunk) => { errors += chunk; });
  const done = runTerminal({ argv, rpc, stdin, stdout, stderr })
    .then((code) => ({ code, output, errors }));
  if (input !== undefined) stdin.end(input);
  return { done, stdin };
}

function chat(run, changes = {}) {
  return {
    id: "chat-a",
    title: "Terminal chat",
    lead: { provider: "codex", model: "default" },
    accessMode: "ask",
    queued: 0,
    agents: [],
    messages: [],
    run,
    ...changes,
  };
}

test("help and parse errors do not call the desktop", async () => {
  const rpc = () => assert.fail("Unexpected RPC");
  const help = await start(["--help"], rpc).done;
  assert.equal(help.code, 0);
  assert.match(help.output, /convoke -p/);
  assert.match(help.output, /\/steer/);
  const invalid = await start(["--resume", "chat-a", "--continue"], rpc).done;
  assert.equal(invalid.code, 1);
  assert.match(invalid.errors, /either --resume or --continue/);
  const unsafe = await start(["remote", "status", "--desktop-permissions"], rpc).done;
  assert.equal(unsafe.code, 1);
});

test("one-shot resolves working directory and attachments, polls, and outputs JSON", async () => {
  const calls = [];
  const final = chat({ id: "turn-a", status: "completed", text: "First\nFinal answer", running: false });
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "send") return chat({ id: "turn-a", status: "running", text: "First", running: true });
    assert.equal(method, "view");
    return final;
  };
  const result = await start([
    "-p", "hello", "--json", "--provider", "codex", "--model", "example",
    "--reasoning", "high", "--speed", "fast", "--cwd", "workspace",
    "--file", "notes.txt", "--file", "more notes.txt",
  ], rpc).done;
  assert.deepEqual(result, { code: 0, output: `${JSON.stringify(final)}\n`, errors: "" });
  assert.deepEqual(calls, [
    ["send", {
      text: "hello", provider: "codex", model: "example", reasoningMode: "high",
      serviceTier: "fast", cwd: path.resolve("workspace"),
      files: [path.resolve("notes.txt"), path.resolve("more notes.txt")], requireIdle: true,
    }],
    ["view", { id: "chat-a", runId: "turn-a" }],
  ]);
});

test("continue chooses the most recent chat and supports a prompt from stdin", async () => {
  const rpc = async (method, params) => {
    if (method === "chats") return [
      { id: "old", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "recent", updatedAt: "2026-02-01T00:00:00Z" },
    ];
    assert.equal(method, "send");
    assert.deepEqual(params, { id: "recent", text: "first\nsecond\n", requireIdle: true });
    return chat({ id: "turn-a", status: "completed", text: "\x1b[31mHello\x1b[0m\r\nWorld\x1b]52;c;secret\x07\x00", running: false });
  };
  const result = await start(["-p", "-", "--continue"], rpc, { input: "first\nsecond\n" }).done;
  assert.deepEqual(result, { code: 0, output: "Hello\nWorld\n", errors: "" });
});

test("one-shot approvals stay pending and report how to resume", async () => {
  const rpc = async (method, params) => {
    assert.equal(method, "send");
    assert.equal(params.cwd, process.cwd());
    return chat({ id: "turn-a", status: "running", text: "Waiting", running: true, approval: { id: "approval-a" } });
  };
  const result = await start(["-p", "hello"], rpc).done;
  assert.equal(result.code, 2);
  assert.equal(result.output, "Waiting\n");
  assert.match(result.errors, /approval.*convoke --resume chat-a/);
});

test("one-shot does not report an unrelated turn as its answer", async () => {
  const rpc = async (method) => method === "send"
    ? chat({ id: "turn-a", status: "running", text: "", running: true })
    : chat({ id: "turn-b", status: "completed", text: "Another turn", running: false });
  const result = await start(["-p", "hello"], rpc).done;
  assert.equal(result.code, 1);
  assert.equal(result.output, "");
  assert.match(result.errors, /could not retrieve this turn/);
});

test("remote requests preserve the mode and require an explicit desktop-permissions flag", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    return { enabled: true, status: "ready", mode: params.mode, url: "https://example.test/" };
  };
  const first = await start(["remote", "start", "lan"], rpc).done;
  const second = await start(["remote", "start", "internet", "--desktop-permissions", "--json"], rpc).done;
  assert.equal(first.code, 0);
  assert.match(first.output, /ready \(lan\)/);
  assert.equal(JSON.parse(second.output).mode, "internet");
  assert.deepEqual(calls, [
    ["remote", { action: "start", mode: "lan", useDesktopPermissions: false }],
    ["remote", { action: "start", mode: "internet", useDesktopPermissions: true }],
  ]);
});

test("interactive commands route prompts and explicit approval to the selected agent", async () => {
  const calls = [];
  const agents = [{ id: "worker", label: "Worker", status: "ready" }];
  const question = { id: "question-a", prompt: "Choose", options: ["A", "B"] };
  const approval = { id: "approval-a", description: "Allow an operation?" };
  const approved = { id: "turn-a", status: "completed", text: "Done", running: false };
  const rpc = async (method, params) => {
    calls.push([method, params]);
    switch (method) {
      case "view": return chat(undefined, { agents, messages: [{ role: "assistant", text: "History" }] });
      case "send": return chat({ id: "turn-a", running: true, question }, { agents });
      case "answer": return chat({ id: "turn-a", running: true, approval }, { agents });
      case "approve": return chat(approved, { agents });
      default: assert.fail(`Unexpected RPC ${method}`);
    }
  };
  const result = await start(["--resume", "chat-a"], rpc, {
    input: [
      "/agents", "/agent worker", "/model codex example", "/reasoning high",
      "/attach \"notes file.txt\"", "/steer Follow up", "/answer 2", "/deny",
      "/permissions full", "/exit", "",
    ].join("\n"),
  }).done;
  assert.equal(result.code, 0);
  assert.equal(result.errors, "");
  assert.match(result.output, /assistant: History/);
  assert.match(result.output, /worker  Worker  \(ready\)/);
  assert.match(result.output, /Use \/answer/);
  assert.match(result.output, /Use \/approve or \/deny/);
  assert.match(result.output, /Done/);
  assert.match(result.output, /Change the permission mode in the Convoke desktop settings/);
  assert.deepEqual(calls, [
    ["view", { id: "chat-a" }],
    ["view", { id: "chat-a", agentId: "worker" }],
    ["send", {
      id: "chat-a", text: "Follow up", agentId: "worker", provider: "codex", model: "example",
      reasoningMode: "high", files: [path.resolve("notes file.txt")], followUpMode: "steer",
    }],
    ["answer", { id: "chat-a", agentId: "worker", runId: "turn-a", questionId: "question-a", text: "B" }],
    ["approve", { id: "chat-a", agentId: "worker", approvalId: "approval-a", decision: "deny" }],
  ]);
});

test("interactive polling prints new output once and keeps input responsive during a turn", { timeout: 3000 }, async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    switch (method) {
      case "send": return chat({ id: "turn-a", status: "running", text: "First line\n", running: true });
      case "view": return chat({ id: "turn-a", status: "running", text: "First line\nSecond line\n", running: true });
      case "stop": return chat({ id: "turn-a", status: "stopped", text: "First line\nSecond line\n", running: false });
      default: assert.fail(`Unexpected RPC ${method}`);
    }
  };
  let exitRequested = false;
  const { done, stdin } = start([], rpc, {
    onOutput(output, input) {
      if (!exitRequested && output.includes("Second line")) {
        exitRequested = true;
        input.end("/stop\n/exit\n");
      }
    },
  });
  stdin.write("hello\n");
  const result = await done;
  assert.equal(result.code, 0);
  assert.equal(result.output.match(/First line/g)?.length, 1);
  assert.equal(result.output.match(/Second line/g)?.length, 1);
  assert.match(result.output, /Turn stopped/);
  assert.deepEqual(calls.map(([method]) => method), ["send", "view", "stop"]);
});

test("interactive stop does not wait for an in-flight poll", { timeout: 3000 }, async () => {
  const calls = [];
  let completePoll;
  const rpc = async (method) => {
    calls.push(method);
    switch (method) {
      case "send": return chat({ id: "turn-a", status: "running", text: "", running: true });
      case "view": {
        stdin.write("/stop\n");
        return new Promise((resolve) => { completePoll = resolve; });
      }
      case "stop":
        completePoll(chat({ id: "turn-a", status: "running", text: "Stale update\n", running: true }));
        return chat({ id: "turn-a", status: "stopped", text: "Final", running: false });
    }
  };
  const { done, stdin } = start([], rpc, {
    onOutput(output, input) {
      if (output.includes("Turn stopped")) input.end("/exit\n");
    },
  });
  stdin.write("hello\n");
  const result = await done;
  assert.deepEqual(calls, ["send", "view", "stop"]);
  assert.match(result.output, /Final/);
  assert.doesNotMatch(result.output, /Stale update/);
});

test("interactive polling recovers a completed reply when a queued turn starts", { timeout: 3000 }, async () => {
  const rpc = async (method) => {
    if (method === "send") return chat({ id: "turn-a", status: "running", text: "First line\n", running: true });
    assert.equal(method, "view");
    return chat({ id: "turn-b", status: "running", text: "Next reply\n", running: true }, {
      messages: [{ id: "reply-a", runId: "turn-a", role: "assistant", text: "First line\nFinal line" }],
    });
  };
  const { done, stdin } = start([], rpc, {
    onOutput(output, input) {
      if (output.includes("Next reply")) input.end("/exit\n");
    },
  });
  stdin.write("hello\n");
  const result = await done;
  assert.equal(result.code, 0);
  assert.match(result.output, /First line\nFinal line\nNext reply/);
  assert.equal(result.output.match(/First line/g)?.length, 1);
});
