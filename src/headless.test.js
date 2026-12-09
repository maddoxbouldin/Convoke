'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { main } = require('./headless');

const exec = promisify(execFile);
const fixtureToken = 'headless-fixture-token';

async function workspace(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-headless-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const config = {
    prompt: 'Review this source.', lead: { provider: 'compatible', model: 'fixture' },
    workers: [{ label: 'Verifier', provider: 'compatible', model: 'fixture', instructions: 'Verify the source.' }],
    files: ['source.txt'],
  };
  const write = values => fs.writeFile(path.join(cwd, 'convoke.json'), JSON.stringify({ ...config, ...values }));
  await write();
  await fs.writeFile(path.join(cwd, 'source.txt'), 'source fixture 1582');
  return { cwd, write };
}

async function provider(t, answer) {
  const calls = [];
  let catalogs = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === '/v1/models') {
      catalogs++;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const data of request) chunks.push(data);
    const body = JSON.parse(Buffer.concat(chunks));
    const prompt = body.messages[0].content;
    calls.push({ prompt, body });
    const text = answer(prompt);
    if (text === undefined) { response.writeHead(429).end(); return; }
    response.setHeader('Content-Type', 'text/event-stream');
    response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { calls, catalogChecks: () => catalogs, env: { ...process.env,
    CONVOKE_API_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, GH_TOKEN: fixtureToken } };
}

test('the CLI runs planner, worker, and lead in a terminal and produces a clean CI report', async t => {
  const { cwd, write } = await workspace(t);
  await write({ autoDelegate: true });
  const { calls, catalogChecks, env } = await provider(t, prompt => prompt.startsWith('You are the lead agent in Convoke.')
    ? '{"agents":[]}' : prompt.includes('Worker assignment\n') ? 'Verified source.' : `Final result. ${fixtureToken}`);
  const { stdout, stderr } = await exec(process.execPath, [path.join(__dirname, 'headless.js'), 'run', '--ci', '--json', '--output', 'report.md'], { cwd, env });
  const result = JSON.parse(stdout);
  assert.equal(stderr, '');
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.totalTokens, 30);
  assert.deepEqual(result.agents.map(agent => agent.status), ['completed', 'completed']);
  assert.equal(catalogChecks(), 1);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ prompt, body }) => prompt.includes('source fixture 1582') && !body.tools && !prompt.includes(fixtureToken)));
  assert.match(calls[2].prompt, /Verified source/);
  assert.equal(result.text, 'Final result. [redacted]');
  const markdown = await fs.readFile(path.join(cwd, 'report.md'), 'utf8');
  assert.match(markdown, /Final result\. \[redacted\]/);
  assert.doesNotMatch(markdown, new RegExp(fixtureToken));
});

test('a pipeline without delegation or a worker roster uses the lead once', async t => {
  const { cwd, write } = await workspace(t);
  await write({ workers: [] });
  const { calls, env } = await provider(t, () => 'Reviewed source.');
  assert.equal(await main(['run', '--cwd', cwd, '--json'], { env, stdout: { write() {} } }), 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /Respond directly/);
});

test('a pipeline accepts larger rosters and more providers for delegation', async t => {
  const { cwd, write } = await workspace(t);
  const providers = Array.from({ length: 15 }, (_, index) => `fixture-${index}`);
  const instructions = 'Verify the source. '.repeat(400).trim();
  const workers = providers.map((provider, index) => ({ provider, model: 'fixture', instructions, label: `Reviewer ${index}` }));
  await write({ providers, workers });
  const lines = [];
  const calls = [];
  const status = await main(['run', '--cwd', cwd, '--json'], {
    stdout: { write: line => lines.push(line) },
    createProviders: () => ({
      describe: async id => ({ id, authenticated: true, models: [{ id: 'fixture' }] }),
      async run(call) { calls.push(call); return { text: 'Verified.' }; },
    }),
  });
  assert.equal(status, 0);
  assert.equal(JSON.parse(lines.at(-1)).agents.filter(agent => agent.role === 'worker').length, workers.length);
  const dispatched = calls.filter(call => call.sessionInfo.phase === 'worker');
  assert.deepEqual(new Set(dispatched.map(call => call.provider)), new Set(providers));
  assert.ok(dispatched.every(call => call.prompt.includes(instructions)));
});

test('PR publication receives only the finished report and is skipped on failed or paused pipelines', async t => {
  const { cwd } = await workspace(t);
  const { env } = await provider(t, prompt => prompt.includes('Worker assignment\n') && prompt.includes('fail this worker') ? undefined
    : prompt.includes('pause for input') ? '[[CONVOKE_NEEDS_INPUT]]\nWhich version?' : 'Review finished.');
  const reports = [];
  const lines = [];
  const options = { env, stdout: { write: value => lines.push(value) }, stderr: { write() {} },
    publish: async input => {
      reports.push(input);
      return { url: 'https://github.com/example/convoke/pull/1' };
    } };
  const args = ['run', '--cwd', cwd, '--json', '--pr', '--base', 'main'];
  assert.equal(await main(args, options), 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].base, 'main');
  assert.match(reports[0].markdown, /Review finished/);
  assert.equal(JSON.parse(lines.at(-1)).pullRequest.url, 'https://github.com/example/convoke/pull/1');
  assert.equal(await main([...args, '--prompt', 'fail this worker'], options), 1);
  assert.equal(JSON.parse(lines.at(-1)).status, 'failed');
  assert.equal(await main([...args, '--prompt', 'pause for input'], options), 2);
  assert.equal(JSON.parse(lines.at(-1)).status, 'needs-input');
  assert.equal(reports.length, 1);
});

test('the pipeline rejects outside paths and preexisting report files before provider work starts', async t => {
  const { cwd, write } = await workspace(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'fixture.txt'), 'Outside the workspace.');
  await write({ files: [path.relative(cwd, path.join(outside, 'fixture.txt'))] });
  const args = ['run', '--cwd', cwd];
  const config = { createProviders: () => assert.fail('Unexpected provider discovery.') };
  await assert.rejects(main(args, config), /inside the workspace/);
  await assert.rejects(main([...args, '--output', 'source.txt'], config), /new report file/);
});

test('a provider setup failure still writes the CI report and returns a JSON result', async t => {
  const { cwd, write } = await workspace(t);
  await write({ lead: { provider: 'openai' }, workers: [] });
  const lines = [];
  const exit = await main(['run', '--cwd', cwd, '--ci', '--json', '--output', 'failure.md', '--pr'], {
    env: { GH_TOKEN: fixtureToken }, stdout: { write: value => lines.push(value) }, stderr: { write() {} },
    publish: () => assert.fail('Failed setup must never publish.'),
  });
  assert.equal(exit, 1);
  assert.equal(JSON.parse(lines.at(-1)).status, 'failed');
  assert.match(await fs.readFile(path.join(cwd, 'failure.md'), 'utf8'), /Set OPENAI_API_KEY/);
});
