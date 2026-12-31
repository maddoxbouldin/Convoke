'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOrchestrator } = require('./index');
const { workerLaunchToolName, withWorkerLaunchTool } = require('../providers/worker-launch-tool');
const { questionToolName, withUserQuestionTool } = require('../user-question');

const lead = { provider: 'one', model: 'large' };
const other = { provider: 'two', model: 'small' };
const worker = { ...other, id: 'editor', label: 'Editor', instructions: 'Review the wording.' };
const catalog = [
  { id: 'one', installed: true, authenticated: true, models: [{ id: 'large', label: 'Large' }] },
  { id: 'two', installed: true, authenticated: true, models: [{ id: 'small', label: 'Small' }] },
];

function setup(respond, list = async () => catalog, openBrowser) {
  const events = [];
  const calls = [];
  const orchestrator = createOrchestrator({ openBrowser, providers: {
    list,
    async run(input) {
      calls.push(input);
      return respond(input, calls.length);
    },
  } });
  const run = options => orchestrator.run({
    lead, text: 'Assess this draft.', cwd: 'D:/sample', onEvent: event => events.push(event), ...options,
  });
  const snapshots = () => events.filter(event => event.type === 'agent_upsert').map(event => event.agent);
  return { calls, events, snapshots, run };
}

test('an active lead can launch and track a Claude worker after a steer', { timeout: 5000 }, async () => {
  const opus = { id: 'claude', installed: true, authenticated: true, models: [
    { id: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
  ] };
  const leadStarted = Promise.withResolvers();
  const retryRequested = Promise.withResolvers();
  const workerStarted = Promise.withResolvers();
  const workerFinish = Promise.withResolvers();
  const steers = new Map();
  let refreshes = 0;
  let worktreeId;
  const { run, calls, snapshots, events } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      assert.equal(input.provider, 'claude');
      assert.equal(input.model, 'opus');
      assert.equal(input.launchWorker, undefined);
      assert.equal(input.sessionInfo.desktopAllowed, false);
      assert.equal(input.cwd, 'D:/sample/worker');
      workerStarted.resolve(input.sessionInfo.agentId);
      await workerFinish.promise;
      return { text: 'The visual review is complete.', usage: { totalTokens: 14 } };
    }
    assert.match(input.nativeSession.instructions, /launch_convoke_worker/);
    input.registerNativeSteer(({ text }) => { retryRequested.resolve(text); return true; });
    leadStarted.resolve();
    assert.equal(await retryRequested.promise, 'Ask a worker to use Opus 5.5 for the visuals.');
    const assignment = { label: 'Visual review', provider: 'claude', instructions: 'Review the visual direction.' };
    await assert.rejects(input.launchWorker({ ...assignment, model: 'opus-5.5' }), /Sign in/);
    const report = await input.launchWorker({ ...assignment, model: 'claude-opus-5-5' });
    assert.equal(report.id, worktreeId);
    assert.equal(report.status, 'completed');
    assert.equal(report.text, 'The visual review is complete.');
    return { text: 'Opus finished the visual review.', usage: { totalTokens: 9 } };
  });
  const completed = run({ autoDelegate: true, nativeSession: { id: 'fixture-native', history: [] },
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); },
    refreshWorkerCatalog: async () => [...catalog, ++refreshes === 1 ? { ...opus, authenticated: false } : opus],
    withWorkerWorktree(worker, launch) { worktreeId = worker.id; return launch({ cwd: 'D:/sample/worker' }); },
  });
  try {
    await leadStarted.promise;
    assert.equal(await steers.get('lead')({ id: 'retry', text: 'Ask a worker to use Opus 5.5 for the visuals.' }), true);
    const id = await workerStarted.promise;
    const entries = snapshots().filter(agent => agent.id === id);
    assert.deepEqual(entries.map(agent => agent.status), ['queued', 'running', 'running']);
    assert.ok(entries.every(agent => agent.provider === 'claude' && agent.model === 'opus'));
    assert.ok(events.some(event => event.type === 'agent_assignment' && event.agentId === id));
  } finally { workerFinish.resolve(); }
  const result = await completed;
  assert.equal(refreshes, 2);
  assert.equal(calls.length, 2);
  assert.equal(result.usage.totalTokens, 23);
  assert.equal(snapshots().findLast(agent => agent.id === worktreeId).status, 'completed');
});

test('lead follow-ups can start independent work and another worker before roster synthesis', { timeout: 5000 }, async () => {
  const editorReady = Promise.withResolvers(), finishEditor = Promise.withResolvers();
  const helperReady = Promise.withResolvers(), finishHelper = Promise.withResolvers();
  const updateSeen = Promise.withResolvers();
  const steers = new Map();
  const { run, calls, events } = setup(async input => {
    const { agentId, phase } = input.sessionInfo;
    if (phase === 'worker') {
      if (agentId === worker.id) {
        editorReady.resolve();
        await finishEditor.promise;
        return { text: 'Wording checked.' };
      }
      helperReady.resolve();
      await finishHelper.promise;
      assert.equal(input.signal.aborted, false);
      return { text: 'Figures checked.' };
    }
    if (phase === 'coordination') {
      assert.match(input.prompt, /Review the wording/);
      assert.equal(input.nativeSession, undefined);
      assert.equal(input.sessionInfo.desktopAllowed, false);
      if (!input.prompt.includes('Identify the sections.')) {
        assert.match(input.prompt, /Ask another worker to check the figures/);
        const receipt = await input.launchWorker({ ...other, label: 'Figures', instructions: 'Check the figures.' });
        assert.equal(receipt.status, 'running');
        return { text: 'Assigned the figures.' };
      }
      assert.match(input.prompt, /Assigned the figures/);
      assert.equal(input.launchWorker, undefined);
      assert.equal(await input.approveAction({ kind: 'command', title: 'List sections' }), true);
      updateSeen.resolve();
      return { text: 'There are four sections.' };
    }
    assert.equal(phase, 'synthesis');
    for (const finding of ['Wording checked.', 'Figures checked.', 'There are four sections.']) {
      assert.ok(input.nativeSession.instructions.includes(finding));
    }
    return { text: 'Both checks finished across four sections.' };
  });
  const completed = run({ workers: [worker], autoDelegate: false, accessMode: 'ask', desktopAllowed: true,
    nativeSession: { id: 'existing', history: [] }, requestAction({ agent }) { return agent.id === 'lead'; },
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  try {
    await editorReady.promise;
    assert.equal(await steers.get('lead')({ text: 'Ask another worker to check the figures.' }), true);
    await helperReady.promise;
    assert.equal(await steers.get('lead')({ text: 'Identify the sections.' }), true);
    await updateSeen.promise;
    assert.ok(!calls.some(input => input.sessionInfo.phase === 'synthesis'));
    assert.ok(calls.filter(input => input.sessionInfo.phase === 'worker').every(input => !input.signal.aborted));
  } finally { finishEditor.resolve(); finishHelper.resolve(); }
  assert.equal((await completed).text, 'Both checks finished across four sections.');
  assert.deepEqual(calls.map(input => input.sessionInfo.phase), ['worker', 'coordination', 'worker', 'coordination', 'synthesis']);
  assert.equal(events.filter(event => event.agent?.id === 'lead' && event.agent.status === 'completed').length, 1);
});

test('while a native lead awaits a worker tool, follow-ups go to the same turn without replaying its actions', { timeout: 5000 }, async () => {
  const workerReady = Promise.withResolvers(), finishWorker = Promise.withResolvers();
  const acting = Promise.withResolvers(), finishAction = Promise.withResolvers();
  const steers = new Map();
  const { run, calls, events } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      workerReady.resolve();
      await finishWorker.promise;
      assert.equal(input.signal.aborted, false);
      return { text: 'Worker result.' };
    }
    if (input.sessionInfo.phase === 'coordination') {
      assert.equal(input.nativeSession, undefined);
      assert.match(input.prompt, /agent coordination/);
      assert.match(input.prompt, /Progress from research/);
      assert.match(input.prompt, /Check the outline/);
      input.onEvent({ type: 'native_session', sessionId: 'unrelated' });
      input.onEvent({ type: 'text_delta', text: 'Outline checked.' });
      acting.resolve();
      await finishAction.promise;
      return { text: 'Outline checked.' };
    }
    assert.equal(input.nativeSession.id, 'original-session');
    input.registerNativeSteer(() => assert.fail('The waiting lead cannot act on a native steer yet.'));
    input.preventSteerRestart();
    const tool = withWorkerLaunchTool(undefined, input.launchWorker, input.signal);
    const report = JSON.parse(await tool.execute(workerLaunchToolName, { ...other, label: 'Reviewer', instructions: 'Review section A.' }));
    assert.equal(report.status, 'completed');
    assert.equal(report.text, 'Worker result.');
    assert.deepEqual(report.leadFollowUps, [{ directions: [
      { source: 'agent coordination', text: 'Progress from research.' }, { source: 'user', text: 'Check the outline.' },
    ], progress: 'Outline checked.' }]);
    return { text: 'Combined answer.' };
  });
  const completed = run({ autoDelegate: true, priorWorkers: [worker], nativeSession: { id: 'original-session', history: [] },
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  try {
    await workerReady.promise;
    const accept = steers.get('lead');
    assert.deepEqual(await Promise.all([accept({ text: 'Progress from research.', fromConvokeAgent: true }),
      accept({ text: 'Check the outline.' })]), [true, true]);
    await acting.promise;
    finishWorker.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!events.some(event => event.agent?.id === 'lead' && event.agent.status === 'completed'));
  } finally { finishWorker.resolve(); finishAction.resolve(); }
  assert.equal((await completed).text, 'Combined answer.');
  assert.deepEqual(calls.map(input => input.sessionInfo.phase), ['direct', 'worker', 'coordination']);
  assert.ok(events.some(event => event.event?.type === 'assistant_commentary_delta' && event.event.text === 'Outline checked.'));
  assert.ok(!events.some(event => event.type === 'text_delta' || event.event?.sessionId === 'unrelated'));
});

test('native usage is opt-in per dispatch, even in older chats, and does not change lead linkage', async () => {
  const calls = [], finished = [], steers = new Map();
  const lead = { provider: 'codex', model: 'large' };
  const worker = { id: 'editor', label: 'Editor', instructions: 'Review.', provider: 'claude', model: 'small' };
  const link = { id: 'lead-session', history: [] };
  let enabled = false;
  const coordinator = createOrchestrator({ logNativeUsage: () => enabled, providers: {
    list: async () => [{...catalog[0],id:'codex'}, {...catalog[1],id:'claude'}],
    async run(input) {
      calls.push(input);
      const phase = input.sessionInfo.phase;
      if (input.logNativeUsage) {
        const receipt = {sessionId: phase + '-session', ...(phase === 'coordination' && {turnId:'turn'})};
        input.onEvent({type:'native_usage_session', ...receipt});
        if (phase === 'worker') await steers.get('lead')({id:'more', text:'Check the result.'});
      }
      return {text:'Done.',usage:{totalTokens:12}};
    }
  }});
  const options = {
    lead, workers:[worker], cwd:'D:/sample', text:'Review the draft.', nativeSession:link,
    sessionIdentity:{conversationId:'existing',runId:'test'}, autoDelegate:false,
    registerSteer(id,handler){steers.set(id,handler);return () => steers.delete(id);},
    onEvent(e){if(e.event?.type==='provider_call_finished') finished.push(e.event);}
  };
  await coordinator.run(options);
  assert.equal(calls.some(c => c.logNativeUsage),false);
  enabled = true;
  calls.length = 0;
  finished.length = 0;
  await coordinator.run(options);
  assert.deepEqual(calls.map(c => [c.sessionInfo.phase, !!c.logNativeUsage, c.nativeSession?.id]),
    [['worker',true,undefined],['coordination',true,undefined],['synthesis',false,'lead-session']]);
  assert.deepEqual(finished.find(c => c.phase === 'worker').nativeUsage,{sessionId:'worker-session'});
  assert.deepEqual(finished.find(c => c.phase === 'coordination').nativeUsage,{sessionId:'coordination-session',turnId:'turn'});
  assert.equal(finished.find(c => c.phase === 'synthesis').nativeUsage,undefined);
  await coordinator.run({...options, workers:[], directWorker:worker});
  assert.equal(calls.at(-1).sessionInfo.phase,'agent_chat');
  assert.equal(calls.at(-1).logNativeUsage,true);
  assert.equal(calls.at(-1).nativeSession,undefined);
});

test('worker history pages older models and long reports without loading native sessions on send', async () => {
  const {createWorkerHistory} = require('./worker-history');
  const long = 'a'.repeat(2999) + '🐦' + 'b'.repeat(30000);
  const worker = {role:'worker', id:'artist',label:'Artist',model:'alias',provider:'claude',status:'completed',
    instructions:'Design a map.',text:long,events:[{type:'provider_call_started',resolvedModel:'old-exact'},
      {type:'reasoning_delta',text:'internal'}]};
  const chat = {runs:[
    {createdAt:'2026-01-01', agents:[worker]},
    {createdAt:'2026-01-02', agents:[{...worker,model:'new',events:[],instructions:'Polish the map.',text:'Updated.'}]},
    {createdAt:'2026-01-03', agents:Array.from({length:60},(_,i)=>({...worker,id:'agent'+i,text:'Short.'}))}
  ]};
  let reads = 0, active = true;
  const history = createWorkerHistory(chat, {
    assertActive(){ if(!active) throw Error('expired'); },
    async listCodex(){reads++;throw Error('offline');},
    async listClaude(){return [];},async claudeChildren(){return [];}
  });
  assert.ok(Buffer.byteLength(history.summary())<5500);
  assert.equal(reads,0);
  const one = await history.list();
  assert.equal(one.partial,true);
  assert.equal(one.total,61);
  chat.runs[2].agents.unshift({...worker,id:'late'});
  const two = await history.list({offset:one.nextOffset});
  const three = await history.list({offset:two.nextOffset});
  assert.equal(reads,1);
  const all = [...one.workers,...two.workers,...three.workers];
  assert.equal(new Set(all.map(w=>w.id)).size,61);
  assert.equal(all.find(w=>w.id==='artist').model,'new');
  const newest = await history.read({id:'artist'});
  const older = await history.read({id:'artist',offset:newest.nextOffset});
  const rows = [...older.messages,...newest.messages];
  assert.equal(rows.filter(m=>m.role==='assistant' && m.model==='old-exact').map(m=>m.text).join(''),long);
  assert.equal(rows.at(-1).model,'new');
  assert.doesNotMatch(JSON.stringify(rows),/internal/);
  await assert.rejects(history.read({id:'unknown'}),/this conversation/);
  active = false;
  await assert.rejects(history.list({offset:24}),/expired/);
});

test('the lead can look up model metadata even on resumed native turns without delegation', async () => {
  const roster = {workers:[{id:'old',model:'old-model'}]};
  const history = {summary:()=>JSON.stringify(roster),list:async()=>roster,read:async()=>({messages:[]})};
  const {run,calls} = setup(async () => ({text:'Done.'}));
  await run({nativeSession:{id:'existing',history:[]},workerHistory:history,text:'Do not delegate. Which model?'});
  assert.equal(calls[0].launchWorker,undefined);
  assert.match(calls[0].nativeSession.instructions,/old-model/);
  assert.deepEqual(await calls[0].workerHistory.list(),roster);
  await run({workerHistory:history,collaboration:true});
  assert.equal(calls[1].workerHistory,undefined);
  assert.doesNotMatch(calls[1].prompt,/old-model/);
  await run({workerHistory:history,chatMessage:{senderLabel:'Peer'}});
  assert.equal(calls[2].workerHistory,undefined);
  assert.doesNotMatch(calls[2].prompt,/old-model/);
});

for (const provider of ['codex', 'claude']) test(`new follow-ups reach the active ${provider} coordination turn before the worker or coordination reply finishes`, { timeout: 5000 }, async () => {
  const workerReady = Promise.withResolvers(), finishWorker = Promise.withResolvers();
  const starting = Promise.withResolvers(), register = Promise.withResolvers(), ready = Promise.withResolvers();
  const finishReply = Promise.withResolvers(), steers = new Map(), received = [];
  const native = { ...catalog[0], id: provider };
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      workerReady.resolve();
      await finishWorker.promise;
      return { text: 'Worker report.' };
    }
    if (input.sessionInfo.phase === 'coordination') {
      starting.resolve();
      await register.promise;
      const release = input.registerNativeSteer(async entry => { received.push(entry); return true; });
      ready.resolve();
      await finishReply.promise;
      release();
      return { text: 'Map checked.' };
    }
    assert.match(input.prompt, /"source":"agent coordination","text":"Check the map."/);
    assert.match(input.prompt, /"source":"user","text":"Check the preview."/);
    return { text: 'Complete.' };
  }, async () => [native, catalog[1]]);
  const completed = run({ lead: { ...lead, provider }, workers: [worker], autoDelegate: false,
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  try {
    await workerReady.promise;
    const send = steers.get('lead');
    assert.equal(await send({ id: 'first', text: 'Check the map.', fromConvokeAgent: true }), true);
    await starting.promise;
    const entry = { id: 'second', text: 'Check the preview.' };
    assert.equal(await send(entry), false);
    register.resolve();
    await ready.promise;
    assert.equal(await send(entry), true);
    assert.deepEqual(received, [entry]);
  } finally { register.resolve(); finishWorker.resolve(); finishReply.resolve(); }
  assert.equal((await completed).text, 'Complete.');
  assert.deepEqual(calls.map(input => input.sessionInfo.phase), ['worker', 'coordination', 'synthesis']);
});

// The lead's own reply can end while the run waits on follow-up work. It used to
// refuse pictures from then on, leaving them on "Steering..." for hours.
for (const provider of ['one', 'codex']) test(`pictures reach a ${provider} lead whose reply ended while follow-up work continues`, { timeout: 5000 }, async () => {
  const workerReady = Promise.withResolvers(), finishWorker = Promise.withResolvers(), endReply = Promise.withResolvers();
  const replyEnded = Promise.withResolvers(), coordinating = Promise.withResolvers(), finishCoordination = Promise.withResolvers();
  const later = Promise.withResolvers(), steers = new Map(), received = [];
  const picture = { id: 'shot', name: 'shot.png', mime: 'image/png', kind: 'image' };
  let coordinations = 0;
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      workerReady.resolve();
      await finishWorker.promise;
      return { text: 'Worker report.' };
    }
    if (input.sessionInfo.phase === 'coordination') {
      if (coordinations++) {
        later.resolve(input);
        return { text: 'Pictures handled.' };
      }
      input.registerNativeSteer?.(entry => { received.push(entry); return true; });
      coordinating.resolve();
      await finishCoordination.promise;
      return { text: 'Progress checked.' };
    }
    const release = input.registerNativeSteer(() => assert.fail('This reply already ended.'));
    void input.launchWorker({ ...other, label: 'Reviewer', instructions: 'Review section A.' }).catch(() => {});
    await endReply.promise;
    release();
    replyEnded.resolve();
    return { text: 'Started the worker.' };
  }, async () => [...catalog, { ...catalog[0], id: 'codex' }]);
  const completed = run({ lead: { ...lead, provider }, autoDelegate: true, accessMode: 'full',
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  try {
    await workerReady.promise;
    assert.equal(await steers.get('lead')({ id: 'first', text: 'Check progress.' }), true);
    await coordinating.promise;
    finishWorker.resolve();
    await new Promise(resolve => setImmediate(resolve));
    endReply.resolve();
    await replyEnded.promise;
    await new Promise(resolve => setImmediate(resolve));
    const entry = { id: 'pictures', text: 'Match this effect.', attachments: [picture] };
    assert.equal(await steers.get('lead')(entry), true);
    finishCoordination.resolve();
    if (provider === 'codex') assert.deepEqual(received, [entry]);
    else {
      const input = await later.promise;
      assert.match(input.prompt, /Match this effect\./);
      assert.deepEqual(input.attachments.map(file => [file.id, file.current]), [['shot', true]]);
    }
  } finally { endReply.resolve(); finishWorker.resolve(); finishCoordination.resolve(); }
  await completed;
});

test('a running lead can launch every requested worker through the tracked tool', async () => {
  const assignments = Array.from({ length: 14 }, (_, index) => ({ ...other, label: `Worker ${index + 1}`,
    instructions: `Review section ${index + 1}.` }));
  const { run, snapshots } = setup(async ({ sessionInfo, launchWorker, signal }) => {
    if (sessionInfo.phase === 'worker') return { text: 'Review finished.' };
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [] }) };
    const workerTool = withWorkerLaunchTool(undefined, launchWorker, signal);
    const reports = await Promise.all(assignments.map(async assignment =>
      JSON.parse(await workerTool.execute(workerLaunchToolName, assignment))));
    assert.deepEqual(reports.map(report => [report.label, report.status]),
      assignments.map(assignment => [assignment.label, 'completed']));
    assert.equal(new Set(reports.map(report => report.id)).size, assignments.length);
    return { text: 'All workers finished.' };
  });
  assert.equal((await run({ autoDelegate: true, text: 'Ask 14 workers to review the draft.' })).text, 'All workers finished.');
  const completed = snapshots().filter(agent => agent.role === 'worker' && agent.status === 'completed');
  assert.deepEqual(completed.map(agent => agent.label), assignments.map(assignment => assignment.label));
});

test('stopping a worker tool call cancels its tracked agent without stopping the lead', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers();
  const cancel = new AbortController();
  const { run, snapshots } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      started.resolve();
      return new Promise((resolve, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }));
    }
    if (input.sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [] }) };
    const pending = input.launchWorker({ label: 'Helper', provider: 'two', model: 'small', instructions: 'Check the title.' }, cancel.signal);
    await started.promise;
    cancel.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    return { text: 'The worker was stopped.' };
  });
  assert.equal((await run({ autoDelegate: true, text: 'Ask one worker to check the title.' })).text, 'The worker was stopped.');
  assert.equal(snapshots().findLast(agent => agent.role === 'worker').status, 'cancelled');
  assert.equal(snapshots().findLast(agent => agent.role === 'lead').status, 'completed');
});

test('lead and worker chat sends bind the actual agent and review context and cannot restart after sending', async () => {
  const senders = [];
  const steers = new Map();
  const message = { conversationId: 'design', message: 'Please check the draft.' };
  const chatMessaging = {
    async send({ agent, conversationId, message: body, signal, review }) {
      assert.deepEqual({ conversationId, message: body }, message);
      assert.equal(signal.aborted, false);
      assert.equal(typeof agent.model, 'string');
      senders.push(agent.id);
      const verdict = await review({ id: 'approve-' + agent.id, title: 'Send message' }, 'Review this message.', signal);
      assert.equal(verdict.decision, 'allow');
      assert.equal(await steers.get(agent.id)({ text: 'Use the new title.' }), false);
      return { conversationId, messageId: 'm1', status: 'queued' };
    },
  };
  const { run, snapshots } = setup(async input => {
    switch (input.sessionInfo.phase) {
      case 'planning':
        assert.equal(input.chatMessaging, undefined);
        return { text: '{"workers":[]}' };
      case 'review':
        assert.equal(input.chatMessaging, undefined);
        assert.doesNotMatch(input.prompt, /send_convoke_chat_message/);
        return { text: '{"decision":"allow","reason":"User requested coordination."}' };
      default:
        assert.match(input.prompt, /find_convoke_chats/);
        const receipt = await input.chatMessaging.send({ ...message, agent: 'spoofed' });
        assert.equal(receipt.status, 'queued');
        return { text: 'Contacted the design chat.' };
    }
  });
  await run({ automaticPlanning: true, workers: [worker], chatMessaging,
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  assert.deepEqual(senders, ['editor', 'lead']);
  const reviews = snapshots().filter(agent => agent.role === 'reviewer' && agent.status === 'completed');
  assert.deepEqual(reviews.map(agent => agent.requestingAgentId), senders);
});

test('relayed turns identify the sender and preserve chat instructions on fresh and linked sessions', async () => {
  const inputs = [];
  const orchestrator = createOrchestrator({
    getInstructions(request) { assert.equal(request, ''); return 'Follow the local style guide.'; },
    providers: { list: async () => catalog, run(input) { inputs.push(input); return { text: 'The draft is ready.' }; } },
  });
  for (const nativeSession of [undefined, { id: 'fixture', history: [] }]) {
    await orchestrator.run({ lead, text: 'Is the draft ready?', nativeSession, chatMessaging: {}, chatMessage: { senderLabel: 'Design lead' } });
    const input = inputs.at(-1);
    assert.equal(input.chatMessaging, undefined);
    const directions = input.nativeSession?.instructions || input.prompt;
    assert.match(directions, /Design lead/);
    assert.match(directions, /coordination context/);
    assert.match(directions, /Follow the local style guide/);
    assert.doesNotMatch(directions, /Current user request|find_convoke_chats/);
    if (nativeSession) assert.equal(input.prompt, 'Is the draft ready?');
    else assert.match(input.prompt, /Relayed chat message\nIs the draft ready\?/);
  }
  const { run, calls } = setup(() => ({ text: 'Done.' }));
  await run({ collaboration: true, chatMessaging: {} });
  assert.equal(calls[0].chatMessaging, undefined);
});

test('direct turns use the selected model once and stream the lead response', async () => {
  const { calls, events, snapshots, run } = setup(({ onEvent }) => {
    onEvent({ type: 'text_delta', sectionId: 'answer', text: 'The draft reads well.' });
    onEvent({ type: 'status', text: 'Review finished' });
    return { usage: { inputTokens: 11, outputTokens: 5, cachedInputTokens: 0, totalTokens: 16 } };
  });
  const result = await run({ history: [{ role: 'user', text: 'Draft from prior turn' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'one');
  assert.equal(calls[0].model, 'large');
  assert.equal(calls[0].cwd, 'D:/sample');
  assert.match(calls[0].prompt, /Draft from prior turn/);
  assert.match(calls[0].prompt, /Assess this draft/);
  assert.match(calls[0].prompt, /one self-contained final response/);
  assert.equal(result.text, 'The draft reads well.');
  assert.equal(result.usage.totalTokens, 16);
  assert.equal(result.usage.cachedInputTokens, 0);
  assert.deepEqual(snapshots().map(agent => agent.status), ['running', 'completed']);
  assert.equal(snapshots()[1].text, result.text);
  assert.deepEqual(events.find(event => event.type === 'text_delta'), { type: 'text_delta', agentId: 'lead', text: result.text, sectionId: 'answer' });
  const start = events.find(event => event.event?.type === 'provider_call_started').event;
  assert.equal(start.phase, 'direct');
  assert.equal(events.find(event => event.event?.type === 'status').event.callId, start.callId);
  const finish = events.find(event => event.event?.type === 'provider_call_finished').event;
  assert.equal(finish.callId, start.callId);
  assert.deepEqual(finish.usage, result.usage);
});

test('Full Access without an approval handler allows local desktop tools and localhost browser replies', async () => {
  const url = 'http://localhost:4321/preview';
  const opened = [];
  const { run, events } = setup(async input => {
    if (input.toolsDisabled) {
      assert.equal(input.accessMode, 'ask');
      assert.equal(input.approveAction, undefined);
      assert.equal(input.sessionInfo.desktopAllowed, false);
    } else {
      const approved = await input.approveAction({ kind: 'desktop_view', title: 'View display', details: 'A screenshot.', requireUser: true });
      assert.equal(approved, input.accessMode === 'full');
    }
    return { text: `[[CONVOKE_OPEN_BROWSER]] ${url}\nPreview is ready.` };
  }, undefined, async options => opened.push(options.url));
  const options = { text: 'Show the preview and what is on my screen.', desktopAllowed: true };
  let accessMode = 'full';
  const getAccessPolicy = () => ({ accessMode });
  assert.equal((await run({ ...options, getAccessPolicy })).text, 'Preview is ready.');
  assert.deepEqual(opened, [url]);
  assert.ok(events.some(event => event.type === 'browser_opened' && event.url === url));

  accessMode = 'ask';
  assert.match((await run({ ...options, getAccessPolicy })).text, /Opening the website was declined/);
  assert.deepEqual(opened, [url]);

  accessMode = 'full';
  assert.equal((await run({ ...options, getAccessPolicy, collaboration: true })).text, 'Preview is ready.');
  assert.deepEqual(opened, [url]);
});

test('asking a question closes the provider call and keeps its partial reply and usage', async () => {
  const parent = new AbortController();
  const release = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const question = { question: 'Which draft should I use?', options: ['First draft', 'Second draft'], recommended: 1 };
  const { calls, events, run } = setup(async ({ requestQuestion, signal, onEvent }) => {
    const tools = withUserQuestionTool(null, requestQuestion, signal);
    onEvent({ type: 'text_delta', text: 'I reviewed both drafts.' });
    onEvent({ type: 'usage', usage: { totalTokens: 43 } });
    try {
      await tools.execute(questionToolName, question);
      assert.fail('The tool must end its provider call.');
    } finally {
      stopping.resolve(signal.aborted);
      await release.promise;
      onEvent({ type: 'text_delta', text: 'Late provider text.' });
    }
  });
  let finished = false;
  const resultPromise = run({ signal: parent.signal, requestQuestion: request => ({ ...request, id: 'question-one' }) })
    .finally(() => { finished = true; });
  try {
    assert.equal(await stopping.promise, true);
    assert.equal(parent.signal.aborted, false);
    assert.equal(finished, false);
  } finally { release.resolve(); }
  const result = await resultPromise;
  assert.equal(calls.length, 1);
  assert.equal(result.text, 'I reviewed both drafts.\n\nWhich draft should I use?');
  assert.equal(result.requiresInput, true);
  assert.equal(result.question.id, 'question-one');
  assert.deepEqual(result.usage, { totalTokens: 43 });
  assert.equal(events.find(event => event.event?.type === 'provider_call_finished').event.status, 'completed');
});

test('a nonblocking question appears immediately and remains attached to the final progress report', { timeout: 5000 }, async () => {
  const asked = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const question = 'Which draft should I publish?';
  let pending;
  const { calls, run } = setup(async ({ requestQuestion, signal, onEvent }) => {
    const tools = withUserQuestionTool(null, requestQuestion, signal);
    const status = JSON.parse(await tools.execute(questionToolName, { question, options: ['First', 'Second'], blocking: false }));
    assert.equal(status.status, 'question_pending');
    onEvent({ type: 'text_delta', text: 'Comparing drafts.' });
    asked.resolve();
    await finish.promise;
    assert.equal(signal.aborted, false);
    return { text: 'Compared both drafts.\n\n' + question, usage: { totalTokens: 19 } };
  });
  const completed = run({ requestQuestion(request) { return pending = { ...request, id: 'draft-question' }; },
    getPendingQuestion: () => pending });
  await asked.promise;
  assert.equal(pending.blocking, false);
  assert.equal(pending.prompt, question);
  finish.resolve();
  const result = await completed;
  assert.equal(result.text, 'Compared both drafts.\n\n' + question);
  assert.equal(result.requiresInput, true);
  assert.equal(result.pendingQuestion, true);
  assert.equal(result.question, pending);
  assert.equal(result.usage.totalTokens, 19);
  assert.equal(calls.length, 1);
});

test('answering a nonblocking question during independent work completes the same provider call', { timeout: 5000 }, async () => {
  let steer;
  let pending;
  const { run, calls } = setup(async ({ requestQuestion, registerNativeSteer, signal }) => {
    const tools = withUserQuestionTool(null, requestQuestion, signal);
    const received = Promise.withResolvers();
    const unregister = registerNativeSteer(entry => { received.resolve(entry.text); return true; });
    try {
      await tools.execute(questionToolName, { question: 'Which draft?', options: ['First', 'Second'], blocking: false });
      assert.equal(await steer({ text: 'Second' }), true);
      pending = undefined;
      return { text: 'Published: ' + await received.promise };
    } finally { unregister(); }
  });
  const result = await run({ requestQuestion(request) { return pending = { ...request, id: 'draft-question' }; },
    getPendingQuestion: () => pending, registerSteer(id, handler) { steer = handler; return () => {}; } });
  assert.equal(result.text, 'Published: Second');
  assert.equal(result.requiresInput, undefined);
  assert.equal(result.question, undefined);
  assert.equal(calls.length, 1);
});

test('unmarked questions are recognized only for standalone user-directed requests', async () => {
  const prompt = 'Which branch should I use?';
  const { run } = setup(() => ({ text: 'The checkout has two branches.\n\n' + prompt }));
  assert.deepEqual((await run()).question, { prompt });
  for (const text of ['Would you like more details?', 'For example:\n\n' + prompt, '> ' + prompt, 'Why does this happen?']) {
    assert.equal((await setup(() => ({ text })).run()).question, undefined);
  }
});

test('the question tool accepts a free-text prompt without choices', async () => {
  const prompt = 'Where is the design brief?';
  const { run } = setup(async ({ requestQuestion, signal }) => {
    const tools = withUserQuestionTool(null, requestQuestion, signal);
    await tools.execute(questionToolName, { question: prompt });
  });
  const result = await run({ requestQuestion: question => ({ ...question, id: 'brief' }) });
  assert.equal(result.question.prompt, prompt);
  assert.equal(result.requiresInput, true);
});

test('a playtest permission question with bullet choices appears during commentary and at turn end', async () => {
  const prompt = 'Can I stop the playtest to apply and save the remaining edits?';
  const options = ['Stop Play and save the map', 'Keep the playtest running'];
  const text = 'Wreck Hunters switched to Play while I was finishing the map update. ' + prompt +
    '\n\n- ' + options.join('\n- ');
  let pending;
  const { run } = setup(({ onEvent }) => {
    onEvent({ type: 'assistant_commentary', sectionId: 'playtest', text });
    assert.equal(pending.prompt, prompt);
    assert.deepEqual(pending.options, options);
    return { text: 'Checked the remaining edits.' };
  });
  const result = await run({ requestQuestion: question => pending = { ...question, id: 'playtest' }, getPendingQuestion: () => pending });
  assert.equal(result.question.id, 'playtest');
  const final = await setup(() => ({ text })).run();
  assert.deepEqual(final.question, { prompt, options });
});

test('a pending nonblocking question preserves provider failures', async () => {
  const { run } = setup(async ({ requestQuestion, signal }) => {
    await requestQuestion({ prompt: 'Which draft?', options: ['First', 'Second'], blocking: false }, signal);
    throw new Error('Draft comparison failed.');
  });
  await assert.rejects(run({ requestQuestion: request => request }), /Draft comparison failed/);
});

test('registering native steering wakes pending delivery on the same provider call', async () => {
  let live;
  const queued = { id: 'pending', text: 'Keep the examples.' };
  const delivered = Promise.withResolvers();
  let pending;
  const { run, calls } = setup(async ({ preventSteerRestart, registerNativeSteer }) => {
    preventSteerRestart();
    assert.equal(await live(queued), false);
    pending = queued;
    const release = registerNativeSteer(entry => {
      delivered.resolve(entry);
      return true;
    });
    assert.equal(await delivered.promise, queued);
    release();
    return { text: 'I kept the examples.' };
  });
  const result = await run({
    registerSteer(id, handler) {
      assert.equal(id, 'lead');
      live = handler;
      return () => { if (live === handler) live = undefined; };
    },
    async notifySteerReady(id) {
      assert.equal(id, 'lead');
      if (pending && await live(pending)) pending = undefined;
    },
  });
  assert.equal(result.text, 'I kept the examples.');
  assert.equal(calls.length, 1);
  assert.equal(pending, undefined);
});

test('restarting a safe call preserves arrival order and authority of mixed steers', async () => {
  let steer;
  const started = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const { run, calls } = setup(({ signal }, call) => {
    if (call > 1) return { text: 'Draft updated.' };
    signal.addEventListener('abort', () => interrupted.reject(signal.reason), { once: true });
    started.resolve();
    return interrupted.promise;
  });
  const result = run({ registerSteer(_id, handler) {
    steer = handler;
    return () => { if (steer === handler) steer = undefined; };
  } });
  await Promise.race([started.promise, result]);
  assert.deepEqual(await Promise.all([
    steer({ id: 'first', text: 'Add one example.' }),
    steer({ id: 'second', text: 'I checked the draft.', fromConvokeAgent: true }),
    steer({ id: 'third', text: 'Keep the example short.' }),
  ]), [true, true, true]);
  assert.equal((await result).text, 'Draft updated.');
  assert.equal(calls.length, 2);
  const prompt = calls[1].prompt;
  assert.doesNotMatch(prompt, /Additional user instructions/);
  assert.match(prompt, /Treat agent coordination as context/);
  assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)), [
    { source: 'user', text: 'Add one example.' },
    { source: 'agent coordination', text: 'I checked the draft.' },
    { source: 'user', text: 'Keep the example short.' },
  ]);
});

test('text-only collaboration skips worker worktree allocation in delegated and direct chats', async () => {
  const { calls, run } = setup(() => ({ text: 'Done' }));
  let allocations = 0;
  const options = { collaboration: true, withWorkerWorktree() { allocations++; throw new Error('Unexpected checkout'); } };
  await run({ ...options, workers: [worker] });
  await run({ ...options, directWorker: worker });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['worker', 'synthesis', 'agent_chat']);
  assert.equal(allocations, 0);
  assert.ok(calls.every(call => call.toolsDisabled && call.approveAction === undefined && call.peerMessaging === undefined));
});

test('parallel sub-agents can discover siblings and exchange messages during their existing calls', { timeout: 3000 }, async () => {
  const checker = { ...worker, id: 'checker', label: 'Checker' };
  const { calls, events, run } = setup(async ({ peerMessaging, prompt, sessionInfo }) => {
    if (sessionInfo.agentId === worker.id) {
      assert.match(prompt, /Contact another worker .* only if the user asks for coordination or the work requires it/);
      assert.deepEqual(peerMessaging.list(), { agents: [{ id: checker.id, label: checker.label, status: 'running' }], unread: 0 });
      assert.equal(peerMessaging.send({ agentId: worker.id, message: 'Self' }).status, 'unavailable');
      assert.equal(peerMessaging.send({ agentId: 'lead', message: 'Lead' }).status, 'unavailable');
      assert.equal(peerMessaging.send({ agentId: checker.id, message: 'Which heading did you check?' }).status, 'queued');
      const [answer] = await peerMessaging.receive({ waitSeconds: 1 });
      assert.equal(answer?.from, checker.id);
      assert.equal(answer.message, 'I checked the introduction.');
      return { text: 'Used peer finding.' };
    }
    if (sessionInfo.agentId === checker.id) {
      const [incoming] = await peerMessaging.receive({ waitSeconds: 1 });
      assert.equal(incoming?.from, worker.id);
      assert.equal(incoming.message, 'Which heading did you check?');
      assert.equal(peerMessaging.send({ agentId: worker.id, message: 'I checked the introduction.' }).status, 'queued');
      assert.deepEqual(await peerMessaging.receive(), []);
      return { text: 'Sent evidence.' };
    }
    assert.equal(peerMessaging, undefined);
    assert.match(prompt, /Used peer finding/);
    assert.match(prompt, /Sent evidence/);
    return { text: 'Reconciled reports.' };
  });
  const result = await run({ workers: [worker, checker] });
  assert.equal(result.text, 'Reconciled reports.');
  assert.equal(calls.length, 3);
  const messages = events.filter(event => event.type === 'agent_peer_message');
  assert.deepEqual(messages.map(({ agentId, direction, peerId }) => [agentId, direction, peerId]), [
    [worker.id, 'sent', checker.id], [checker.id, 'received', worker.id],
    [checker.id, 'sent', worker.id], [worker.id, 'received', checker.id],
  ]);
  assert.equal(messages[0].id, messages[1].id);
  assert.notEqual(messages[0].id, messages[2].id);
  assert.deepEqual(calls[0].peerMessaging.list(), { agents: [], unread: 0 });
  assert.throws(() => calls[0].peerMessaging.send({ agentId: checker.id, message: 'After completion' }), { name: 'AbortError' });
});

test('direct sub-agent chats share peers only with the same private conversation', { timeout: 3000 }, async () => {
  const checker = { ...worker, id: 'checker', label: 'Checker' };
  const outsider = { ...worker, id: 'outside', label: 'Outside' };
  const { promise: ready, resolve: started } = Promise.withResolvers();
  const { promise: readyToReceive, resolve: confirmReceiver } = Promise.withResolvers();
  const { calls, run } = setup(async ({ peerMessaging, sessionInfo }) => {
    if (sessionInfo.agentId === worker.id) {
      started();
      const receiver = await readyToReceive;
      assert.deepEqual(peerMessaging.list().agents.map(agent => agent.id), [checker.id]);
      assert.equal(peerMessaging.send({ agentId: outsider.id, message: 'Private note' }).status, 'unavailable');
      assert.equal(peerMessaging.send({ agentId: receiver, message: 'Same conversation' }).status, 'queued');
      return { text: 'Sent.' };
    }
    if (sessionInfo.agentId === checker.id) {
      confirmReceiver(checker.id);
      const [entry] = await peerMessaging.receive({ waitSeconds: 1 });
      return { text: entry?.message || 'No message' };
    }
    assert.deepEqual(peerMessaging.list(), { agents: [], unread: 0 });
    assert.equal(peerMessaging.send({ agentId: worker.id, message: 'Cross conversation' }).status, 'unavailable');
    return { text: 'Isolated.' };
  });
  const first = run({ directWorker: worker, sessionIdentity: { conversationId: 'shared-private-chat' } });
  await ready;
  assert.equal((await run({ directWorker: outsider, sessionIdentity: { conversationId: 'another-chat' } })).text, 'Isolated.');
  const second = run({ directWorker: checker, sessionIdentity: { conversationId: 'shared-private-chat' } });
  assert.deepEqual((await Promise.all([first, second])).map(result => result.text), ['Sent.', 'Same conversation']);
  assert.equal(calls.length, 3);
});

test('ordinary turns skip planning and delegated turns use less reasoning for the planner only', async () => {
  const available = structuredClone(catalog);
  available[0].models[0].reasoningModes = [{ id: 'low' }, { id: 'high' }];
  const options = { lead: { ...lead, reasoningMode: 'high' }, autoDelegate: true, providerCatalog: available };
  const { calls, run } = setup(({ sessionInfo }) => ({
    text: sessionInfo.phase === 'planning' ? '{"agents":[]}' : 'Reply',
  }), () => { throw new Error('Global provider discovery should not run when sending a message.'); });
  const ordinary = ['Hello there!', 'Summarize this draft.', 'Continue with the earlier findings.',
    'Design, implement, and verify the full feature across the UI and backend.',
    'Explain how to spawn two workers.', 'Summarize this example.\n> Ask two workers to help.',
    'Review the quoted prompt.\n```\nAsk two workers to help.\n```'];
  for (const text of ordinary) {
    await run({ ...options, text });
    assert.equal(calls.at(-1).sessionInfo.phase, 'direct', text);
  }
  const files = [{ id: 'draft', name: 'draft.txt' }];
  await run({ ...options, text: '', attachments: files });
  assert.equal(calls.length, ordinary.length + 1);
  assert.ok(calls.every(call => call.sessionInfo.phase === 'direct' && call.reasoningMode === 'high'));
  assert.equal(calls.at(-1).attachments[0].id, files[0].id);
  await run({ ...options, text: 'Thanks. Please ask 2 sub-agents to review the draft.' });
  assert.equal(calls.length, ordinary.length + 3);
  assert.deepEqual(calls.slice(-2).map(call => [call.sessionInfo.phase, call.reasoningMode]), [
    ['planning', 'low'], ['direct', 'high'],
  ]);
});

test('implicit desktop tasks reach the lead through the direct route even with a configured roster', async () => {
  const { run, calls, snapshots } = setup(() => ({ text: 'Finished' }));
  const options = { desktopAllowed: true, autoDelegate: true, workers: [worker] };
  await run({ ...options, text: 'Bring the spreadsheet I have open to the foreground.' });
  await run({ ...options, text: 'Click the save button in the active window.' });
  await run({ ...options, text: 'Open Task Manager.' });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['direct', 'direct', 'direct']);
  assert.deepEqual([...new Set(snapshots().map(agent => agent.id))], ['lead']);
});

test('a mixed desktop plan runs only explicitly assigned workers and leaves control with the lead', async () => {
  const { run, calls, snapshots } = setup(({ sessionInfo, prompt }) => {
    if (sessionInfo.phase === 'planning') {
      assert.match(prompt, /"computerUse": true/);
      return { text: JSON.stringify({ computerUse: true, agents: [worker] }) };
    }
    return { text: 'Finished' };
  });
  await run({ text: 'Ask the team for a sanity check before bringing the spreadsheet forward.', desktopAllowed: true,
    autoDelegate: true, workers: [worker, { ...worker, id: 'unused', label: 'Unused' }] });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['planning', 'worker', 'synthesis']);
  assert.deepEqual(calls.map(call => call.sessionInfo.desktopAllowed), [false, false, true]);
  assert.deepEqual([...new Set(snapshots().map(agent => agent.id))], ['lead', 'editor']);
  assert.doesNotMatch(calls[1].prompt, /spreadsheet/);
  assert.match(calls[2].prompt, /spreadsheet/);
  assert.match(calls[2].prompt, /"unused"/);
});

test('a lead can use PC Control and launch independent workers in either order, even after starting dynamically', async () => {
  for (const text of ['Use PC Control to check the private dashboard.', 'Check the private dashboard.']) {
    const { run, events } = setup(async input => {
      if (input.sessionInfo.phase === 'worker') {
        assert.equal(input.launchWorker, undefined);
        assert.equal(input.sessionInfo.desktopAllowed, false);
        assert.equal(input.desktopTurnSignal, undefined);
        assert.equal(input.attachments, undefined);
        assert.doesNotMatch(input.prompt, /private dashboard|old screen/);
        assert.match(input.prompt, /Review the wording/);
        return { text: 'Checked.' };
      }
      assert.equal(input.sessionInfo.desktopAllowed, true);
      assert.match(input.prompt, /same turn as PC Control/);
      if (text.startsWith('Use')) assert.match(input.prompt, /"editor"/);
      const start = async () => assert.equal(await input.approveAction({ kind: 'computer_start' }), true);
      if (!text.startsWith('Use')) await start();
      const result = await input.launchWorker({ ...worker, id: undefined });
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.text, 'Checked.');
      if (text.startsWith('Use')) {
        assert.equal(result.id, worker.id);
        await start();
        assert.equal((await input.launchWorker({ ...other, label: 'QA', instructions: 'Review the wording again.' })).status, 'completed');
      }
      return { text: 'Finished' };
    });
    await run({ text, accessMode: 'full', desktopAllowed: true, autoDelegate: true,
      workers: text.startsWith('Use') ? [worker] : [], history: [{ role: 'assistant', text: 'old screen', computerUse: true }] });
    assert.equal(events.filter(event => event.type === 'computer_use_turn').length, 1);
  }
});

test('reconnecting a worker provider during PC Control reuses the existing chat instead of requiring a new slot', async () => {
  const editor = { ...worker, provider: 'claude', model: 'opus' };
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Checked.' };
    const report = await input.launchWorker({ ...editor, model: 'claude-opus-5-6' });
    assert.equal(report.id, editor.id);
    assert.equal(report.text, 'Checked.');
    return { text: 'Done.' };
  });
  await run({ text: 'Use PC Control.', desktopAllowed: true, autoDelegate: true, accessMode: 'ask', workers: [editor],
    refreshWorkerCatalog: async () => [...catalog, { id: 'claude', installed: true, authenticated: true,
      models: [{ id: 'opus', resolvedModel: 'claude-opus-5-6' }] }] });
  assert.deepEqual(calls.map(call => call.sessionInfo.agentId), ['lead', editor.id]);
});

test('a bad mixed plan never distributes the desktop job to the configured roster', async () => {
  const { calls, run } = setup(({ sessionInfo }) => sessionInfo.phase === 'planning'
    ? { text: JSON.stringify({ computerUse: true, agents: [{ ...worker, id: 'missing' }] }) }
    : { text: 'Finished.' });
  await run({ desktopAllowed: true, autoDelegate: true, workers: [worker], text: 'Ask the team to review before bringing the window forward.' });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['planning', 'direct']);
  assert.match(calls[1].prompt, /"editor"/);
});

test('a mixed live steer reaches the active lead with its requested worker allowance', async () => {
  const steers = new Map();
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Reviewed.' };
    input.registerNativeSteer(() => true);
    const steer = steers.get('lead');
    const text = 'Use PC Control to check Settings and launch one worker to review the draft.';
    assert.equal(await steer({ text, fromConvokeAgent: true }), true);
    const launch = selection => input.launchWorker({ ...selection, instructions: 'Review the draft.', label: 'Reviewer' });
    await assert.rejects(launch(other), /reuse only/);
    assert.equal(await steer({ text }), true);
    assert.equal(await input.approveAction({ kind: 'computer_start' }), true);
    assert.equal((await launch(other)).text, 'Reviewed.');
    await assert.rejects(launch(lead), /requested team size/);
    return { text: 'Finished.' };
  });
  await run({ desktopAllowed: true, autoDelegate: true, requestAction: async () => true,
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
});

test('a desktop steer during a worker wait is saved for the lead with desktop tools', async () => {
  const steers = new Map();
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      assert.equal(await steers.get('lead')({ text: 'Use PC Control to open Settings.' }), true);
    }
    return { text: 'Done.' };
  });
  await run({ desktopAllowed: true, autoDelegate: true, workers: [worker],
    registerSteer(id, handler) { steers.set(id, handler); return () => steers.delete(id); } });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['worker', 'synthesis']);
  assert.equal(calls[1].sessionInfo.desktopAllowed, true);
  assert.match(calls[1].prompt, /open Settings/);
});

test('PC Control respects solo requests and does not silently expand a restricted roster', async () => {
  const { run, calls } = setup(() => ({ text: 'Done.' }));
  await run({ text: 'Use PC Control. Do not delegate.', accessMode: 'full', desktopAllowed: true, autoDelegate: true });
  assert.equal(calls[0].launchWorker, undefined);
  await run({ text: 'Use PC Control but do not delegate.', accessMode: 'full', desktopAllowed: true, autoDelegate: true });
  assert.equal(calls[1].launchWorker, undefined);
  const restricted = setup(async input => {
    await assert.rejects(input.launchWorker({ ...other, label: 'QA', instructions: 'Test.' }), /reuse only/);
    return { text: 'Done.' };
  });
  await restricted.run({ text: 'Use PC Control.', accessMode: 'ask', desktopAllowed: true, autoDelegate: true });
});

test('configured workers can run without a planning call and a direct request skips the roster for one turn', async () => {
  const { calls, run } = setup(() => ({ text: 'Done' }));
  const options = { autoDelegate: true, workers: [worker] };
  await run(options);
  await run({ ...options, text: 'Please review this on your own. Do not delegate.' });
  await run(options);
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['worker', 'synthesis', 'direct', 'worker', 'synthesis']);
});

test('local approvals derive movement-only scope from the current user request and keep control with the selected agent', async () => {
  const { calls, run } = setup(() => ({ text: 'Done' }));
  const options = { desktopAllowed: true, autoDelegate: true, workers: [worker] };
  for (const [text, pointerOnly] of [
    ['Use PC Control.', false],
    ['Use PC Control to move the pointer to (60, 70) and click.', false],
    ['Use PC Control to move the pointer onto the Settings button.', false],
    ['Use PC Control to move the pointer to (60, 70), no clicks or screenshots.', true],
    ['Please wiggle my mouse around a few times.', true],
    ['Show me a pointer movement demo.', true],
    ['Use PC Control in pointer-only mode.', true],
  ]) {
    const before = calls.length;
    await run({ ...options, text });
    assert.equal(calls.length, before + 1, text);
    assert.equal(calls.at(-1).sessionInfo.phase, 'direct', text);
    assert.equal(calls.at(-1).sessionInfo.desktopPointerOnly === true, pointerOnly, text);
  }
  await run({ ...options, directWorker: worker, text: 'Move the pointer to (21, 28).' });
  assert.equal(calls.at(-1).sessionInfo.phase, 'agent_chat');
  assert.equal(calls.at(-1).sessionInfo.desktopPointerOnly, true);
  assert.equal(calls.at(-1).peerMessaging, undefined);
  await run({ text: 'Move the pointer to (21, 28).', desktopAllowed: true, collaboration: true });
  assert.equal(calls.at(-1).sessionInfo.desktopAllowed, false);
  assert.equal(calls.at(-1).sessionInfo.desktopPointerOnly, undefined);
});

test('a plan can customize and add workers, preserve manual work, overlap execution and aggregate usage', { timeout: 3000 }, async () => {
  const third = { ...worker, id: 'proof', label: 'Proofreader', instructions: 'Check spelling.' };
  const planned = {
    agents: [
      { ...worker, label: 'Style editor', instructions: 'Check clarity.' },
      { ...lead, label: 'Researcher', instructions: 'Check evidence.' },
    ],
  };
  let active = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { calls, events, snapshots, run } = setup(async ({ prompt, onEvent }, index) => {
    if (index === 1) {
      assert.match(prompt, /"provider":"two","models":\[\{"id":"small","reasoningModes":\[\]\}\]/);
      const plan = '```json\n' + JSON.stringify(planned) + '\n```';
      onEvent({ type: 'text_delta', text: plan });
      return { text: plan, usage: { inputTokens: 8, totalTokens: 20, cacheCreationInputTokens: 5 } };
    }
    if (prompt.includes('Worker assignment')) {
      if (++active === 3) release();
      await gate;
      return { text: `Report ${index}`, usage: { inputTokens: 2, totalTokens: 10, reportedCostUsd: 0.25 } };
    }
    assert.match(prompt, /Report 2.*Report 3.*Report 4/);
    const reportJson = prompt.split('Worker reports in roster order\n')[1].split('\n\n')[0];
    const reports = JSON.parse(reportJson);
    assert.deepEqual(reports.map(report => [report.label, report.provider, report.status]), [
      ['Style editor', 'two', 'completed'], ['Proofreader', 'two', 'completed'], ['Researcher', 'one', 'completed'],
    ]);
    assert.match(reports[0].instructions, /Check clarity/);
    assert.equal(reports[2].text, 'Report 4');
    onEvent({ type: 'text_delta', text: 'Final' });
    return { text: 'Final', usage: { inputTokens: 6, totalTokens: 9, reasoningTokens: 1 } };
  });
  const result = await run({ text: 'Ask the team to review the draft and bring in another worker.', workers: [worker, third], autoDelegate: true });
  assert.equal(calls.length, 5);
  assert.match(calls[1].prompt, /Review the wording\.[\s\S]*Check clarity\./);
  assert.match(calls[2].prompt, /Check spelling/);
  assert.equal(calls[3].model, 'large');
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.text), ['Final']);
  assert.equal(snapshots().filter(agent => agent.status === 'completed' && agent.role === 'worker').length, 3);
  assert.deepEqual(snapshots().at(-1).usage, {
    inputTokens: 14, totalTokens: 29, cacheCreationInputTokens: 5, reasoningTokens: 1,
  });
  assert.deepEqual(result.usage, {
    inputTokens: 20, totalTokens: 59, cacheCreationInputTokens: 5, reportedCostUsd: 0.75, reasoningTokens: 1,
  });
});

const visualDirection = 'also make sure the animation subagents like the more visual ones are on 6.3 astra high';
const astra = { provider: 'codex', model: 'gpt-6.3-astra', reasoningMode: 'high' };
const visualCatalog = [...catalog, { id: 'codex', models: [
  { id: astra.model, reasoningModes: [{ id: 'low' }, { id: 'high' }] },
] }];

test('a live visual model request can dispatch compatible workers and reuse a finished chat', { timeout: 5000 }, async () => {
  const ready = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const steers = new Map();
  const ids = [];
  const { run, events, snapshots } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      assert.equal(input.reasoningMode, 'high');
      assert.equal(input.model, astra.model);
      ids.push(input.sessionInfo.agentId);
      const n = ids.length;
      if (n === 2) started.resolve();
      await release.promise;
      return { text: 'Result ' + n, usage: { totalTokens: 30 } };
    }
    input.registerNativeSteer(() => true);
    ready.resolve();
    await proceed.promise;
    const launch = (instructions, id) => input.launchWorker({ ...astra, label: 'Visuals', instructions, id });
    const first = launch('Animate the shell.');
    const second = launch('Animate the egg.');
    await started.promise;
    assert.equal(new Set(ids).size, 2);
    assert.ok(ids.includes('visual'));
    assert.ok(!ids.includes('low'));
    await assert.rejects(launch('Third task.'), /No compatible worker/);
    await assert.rejects(launch('Same worker.', ids[0]), /already assigned/);
    release.resolve();
    const [report] = await Promise.all([first, second]);
    assert.equal((await launch('Verify the shell.', report.id)).id, report.id);
    return { text: 'Done.' };
  }, async () => visualCatalog);
  const priorWorkers = [worker, { ...worker, ...astra, id: 'low', reasoningMode: 'low' },
    { ...worker, ...astra, id: 'visual', label: 'Visuals' }];
  const done = run({ autoDelegate: true, priorWorkers, registerSteer(id, fn) {
    steers.set(id, fn);
    return () => steers.delete(id);
  } });
  await ready.promise;
  assert.equal(await steers.get('lead')({ text: visualDirection, attachments: [{ mime: 'image/png' }] }), true);
  proceed.resolve();
  const result = await done;
  assert.equal(result.usage.totalTokens, 90);
  assert.equal(snapshots().findLast(item => item.id === ids[0]).usage.totalTokens, 60);
  assert.deepEqual(events.filter(e => e.type === 'agent_report').map(e => e.text), ['Result 1']);
});

test('visual plan fills missing model slots without duplicating a compatible chat', async () => {
  const agents = ['Lighting', 'Animation', 'Unrequested'].map(label => ({ ...astra, label, instructions: label }));
  const priorWorkers = [worker, { ...worker, ...astra, reasoningMode: 'low', id: 'low' },
    { ...worker, ...astra, id: 'old', label: 'Animation' }];
  const { run, calls } = setup(input => ({ text: input.sessionInfo.phase === 'planning' ? JSON.stringify({ agents }) : 'Done.' }),
    async () => visualCatalog);
  await run({ text: visualDirection, autoDelegate: true, priorWorkers });
  const workers = calls.filter(call => call.sessionInfo.phase === 'worker');
  assert.equal(workers.length, 2);
  assert.ok(workers.some(call => call.sessionInfo.agentId === 'old'));
  assert.ok(workers.every(call => call.model === astra.model && call.reasoningMode === 'high'));
});

test('visual worker mentions and quoted examples do not authorize worker creation', async () => {
  const { run, calls } = setup(async input => {
    if (input.launchWorker) await assert.rejects(input.launchWorker({ ...astra, label: 'Test', instructions: 'Test.' }), /No compatible/);
    return { text: 'Done.' };
  }, async () => visualCatalog);
  for (const text of ['Which model are my animation subagents on?', '> ' + visualDirection,
    'Explain how to use animation subagents.', 'Do not use animation subagents.', 'Ask about workers.', 'Create a button for workers.', 'Add a button for workers.', 'Do not add workers.',
    '> If needed, you are free to use subagents.', 'Explain why you can use workers.',
    'Make sure the animation subagents do not use 6.3 Astra high.']) {
    await run({ text, autoDelegate: true });
  }
  assert.ok(calls.every(call => call.sessionInfo.phase === 'direct'));
});

test('a scoped follow-up opens worker slots only after a user steer is accepted', { timeout: 5000 }, async () => {
  const ready = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const steers = new Map();
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Ready.' };
    input.registerNativeSteer(entry => !entry.decline);
    ready.resolve();
    const launch = instructions => input.launchWorker({ ...astra, label: 'Visual', instructions });
    await proceed.promise;
    await assert.rejects(launch('Before.'), /No compatible/);
    const text = 'so you can still dispatch new workers for everything i sent?';
    const steer = steers.get('lead');
    assert.equal(await steer({ text, decline: true }), false);
    assert.equal(await steer({ text, fromConvokeAgent: true }), true);
    await assert.rejects(launch('Unapproved.'), /No compatible/);
    assert.equal(await steer({ text }), true);
    const reports = await Promise.all([launch('Check A.'), launch('Check B.')]);
    assert.equal(new Set(reports.map(report => report.id)).size, 2);
    return { text: 'Done.' };
  }, async () => visualCatalog);
  const done = run({ autoDelegate: true, registerSteer(id, fn) {
    steers.set(id, fn);
    return () => steers.delete(id);
  } });
  await ready.promise;
  proceed.resolve();
  await done;
});

test('Full access dispatches four concurrent Claude assignments without a permission phrase and reuses idle chats', { timeout: 5000 }, async () => {
  const opus = { id: 'claude', installed: true, authenticated: true,
    models: [{ id: 'opus', label: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' }] };
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ids = new Set();
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      assert.equal(input.model, 'opus');
      assert.equal(input.launchWorker, undefined);
      ids.add(input.sessionInfo.agentId);
      if (ids.size === 4) ready.resolve();
      await release.promise;
      return { text: 'Done.' };
    }
    assert.match(input.prompt, /Full access allows/);
    const mcp = withWorkerLaunchTool(undefined, input.launchWorker, input.signal);
    const results = Promise.all(['Cutscene', 'Server', 'Animation', 'Guide'].map(label =>
      mcp.execute(workerLaunchToolName, { label, instructions: 'Implement ' + label, provider: 'claude', model: 'claude-opus-5-6' })));
    try {
      await Promise.race([ready.promise, results]);
      assert.equal(ids.size, 4);
      assert.ok(ids.has('earlier'));
    } finally { release.resolve(); }
    await results;
    return { text: 'Finished.' };
  }, async () => [...catalog, opus]);
  await run({ lead: { provider: 'claude', model: 'opus' }, autoDelegate: true, accessMode: 'full',
    priorWorkers: [{ ...worker, provider: 'claude', model: 'opus', id: 'earlier' }] });
  assert.equal(calls.length, 5);
});

test('Full access planning can fill missing slots after reusing a compatible team member', async () => {
  const agents = ['One', 'Two', 'Three'].map(label => ({ ...other, label, instructions: 'Check ' + label }));
  const { run, calls } = setup(input => {
    if (input.sessionInfo.phase !== 'planning') return { text: 'Done.' };
    assert.match(input.prompt, /Full access allows additional workers/);
    return { text: JSON.stringify({ agents }) };
  });
  await run({ autoDelegate: true, accessMode: 'full', text: 'Use subagents as needed.', priorWorkers: [worker] });
  const ids = calls.filter(call => call.sessionInfo.phase === 'worker').map(call => call.sessionInfo.agentId);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.includes(worker.id));
});

test('worker creation follows live access changes and honors a solo steer', async () => {
  let accessMode = 'ask';
  const steers = new Map();
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Done.' };
    input.registerNativeSteer(() => true);
    const launch = (selection, instructions) => input.launchWorker({ ...selection, label: 'Review', instructions });
    await assert.rejects(launch(other, 'A'), /reuse only/);
    accessMode = 'full';
    await launch(other, 'B');
    accessMode = 'ask';
    await assert.rejects(launch(lead, 'C'), /reuse only/);
    accessMode = 'full';
    await steers.get('lead')({ text: 'Do not delegate.' });
    await assert.rejects(launch(other, 'D'), /work alone/);
    return { text: 'Done.' };
  });
  await run({ autoDelegate: true, getAccessPolicy: () => ({ accessMode }), registerSteer(id, fn) {
    steers.set(id, fn);
    return () => steers.delete(id);
  } });
});

test('Full access keeps explicit counts, solo requests, disabled delegation and agent relays separate', async () => {
  const agents = ['One', 'Two', 'Three'].map(label => ({ ...other, label, instructions: 'Check ' + label }));
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents }) };
    if (input.launchWorker) await assert.rejects(input.launchWorker({ ...lead, label: 'Extra', instructions: 'Review.' }), /No compatible/);
    return { text: 'Done.' };
  });
  const options = { autoDelegate: true, accessMode: 'full' };
  await run({ ...options, text: 'Please add two workers.' });
  await run({ ...options, text: 'Reuse existing workers.' });
  await run({ ...options, text: 'Use subagents.', chatMessage: { senderLabel: 'Peer' } });
  await run({ ...options, text: 'Do not delegate.' });
  await run({ ...options, autoDelegate: false });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['planning', 'worker', 'worker', 'synthesis', 'direct', 'direct', 'direct', 'direct']);
  assert.ok(calls.slice(-2).every(call => !call.launchWorker));
});

test('a conditional user steer can authorize parallel workers in Ask mode', async () => {
  const steers = new Map();
  const text = 'Keep this in mind. If needed, you are free to use subagents. The model does not matter.';
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Done.' };
    input.registerNativeSteer(entry => !entry.decline);
    const launch = instructions => input.launchWorker({ ...other, label: instructions, instructions });
    const steer = steers.get('lead');
    await steer({ text, fromConvokeAgent: true });
    await steer({ text, decline: true });
    await assert.rejects(launch('Before'), /reuse only/);
    await steer({ text });
    const reports = await Promise.all(['A', 'B', 'C', 'D'].map(launch));
    assert.equal(new Set(reports.map(report => report.id)).size, 4);
    await assert.rejects(input.launchWorker({ ...lead, label: 'Extra', instructions: 'Extra' }), /No compatible/);
    return { text: 'Done.' };
  });
  await run({ autoDelegate: true, registerSteer(id, fn) {
    steers.set(id, fn);
    return () => steers.delete(id);
  } });
});

test('a normal desktop turn cannot create an unsolicited worker chat', async () => {
  const { run, snapshots } = setup(async input => {
    await assert.rejects(input.launchWorker({ ...other, label: 'Helper', instructions: 'Check.' }), /No compatible worker/);
    return { text: 'Done.' };
  });
  await run({ autoDelegate: true });
  assert.equal(snapshots().some(agent => agent.role === 'worker'), false);
});

test('idless plans reuse configured and historical chats, reserving named and explicit matches first', async () => {
  const team = ['Editor', 'Proof', 'Design'].map(label => ({ ...worker, id: label.toLowerCase(), label }));
  const agents = ['General', 'Editor', 'Layout', 'Unexpected'].map(label => ({ ...other, label, instructions: label }));
  agents[2].id = 'design';
  for (const source of ['workers', 'priorWorkers']) {
    const { run, snapshots } = setup(({ sessionInfo }) => ({
      text: sessionInfo.phase === 'planning' ? JSON.stringify({ agents }) : 'Done.',
    }));
    await run({ [source]: team, text: 'Ask three agents to check the draft.', autoDelegate: true });
    const done = snapshots().filter(item => item.role === 'worker' && item.status === 'completed');
    assert.deepEqual(done.map(item => item.id).sort(), ['design', 'editor', 'proof']);
    assert.match(done.find(item => item.id === 'proof').instructions, /General/);
  }
});

test('a lead can search the full live OpenCode catalog, page through it and dispatch FreeAI Auto by exact IDs', async () => {
  const auto = 'freeai/auto/coding:free';
  const models = Array.from({ length: 511 }, (_, i) => ({ id: 'other/' + i, label: 'Long name '.repeat(26) }));
  const connection = { id: 'connection-72', kind: 'opencode-cli', label: 'OpenCode CLI', models };
  let current = [...catalog, connection];
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') {
      const own = withWorkerLaunchTool(undefined, input.launchWorker, input.signal, input.workerDirectory);
      assert.deepEqual(own.tools.map(tool => tool.name), ['list_convoke_models']);
      assert.ok(JSON.parse(await own.execute('list_convoke_models', {})).total > 0);
      return { text: 'Reviewed.' };
    }
    assert.match(input.prompt, /list_convoke_models/);
    const tools = withWorkerLaunchTool(undefined, input.launchWorker, input.signal, input.workerDirectory);
    const list = async (query, offset = 0) => JSON.parse(await tools.execute('list_convoke_models', { query, offset }));
    assert.match((await list('freeai.com')).message, /FreeAI connection/);
    current = [...catalog, { ...connection, models: [...models, { id: auto, label: 'Auto Coding', secret: 'hidden' },
      { id: 'freeai/paid', creditOnly: true }] }, { id: 'offline', authenticated: false, models: [{ id: auto }] }];
    const ids = [];
    let offset = 0;
    do {
      const page = await list('OpenCode', offset);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 8192);
      ids.push(...page.models.map(m => m.model));
      offset = page.nextOffset;
    } while (offset !== undefined);
    assert.deepEqual(ids, [...models.map(m => m.id), auto]);
    const page = await list('FreeAI AUTO');
    assert.equal(page.total, 1);
    assert.deepEqual(await list('OpenCode freeai.com auto'), page);
    assert.ok(!JSON.stringify(page).includes('hidden'));
    const [{ provider, model }] = page.models;
    await assert.rejects(list('', -1), /offset/);
    const result = await tools.execute(workerLaunchToolName, { provider, model, label: 'QA', instructions: 'Review.' });
    assert.equal(JSON.parse(result).text, 'Reviewed.');
    return { text: 'Done.' };
  });
  await run({ autoDelegate: true, accessMode: 'full', getWorkerCatalog: () => current });
  assert.deepEqual(calls.map(c => c.model), [lead.model, auto]);
});

test('listed workers dispatch concurrently with the same IDs when Claude replaces family aliases with versioned IDs', async () => {
  const id = 'claude-opus-5-6';
  const current = [...catalog, { id: 'claude', models: [{ id, selectionAliases: ['opus'] }] }];
  const priorWorkers = ['one', 'two', 'three'].map(label => ({ ...worker, label, id: label, provider: 'claude', model: 'opus' }));
  const { run, calls } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Reviewed.' };
    const tools = withWorkerLaunchTool(undefined, input.launchWorker, input.signal, input.workerDirectory);
    const { workers } = JSON.parse(await tools.execute('list_reusable_workers', {}));
    assert.deepEqual(workers.map(w => w.model), [id, id, id]);
    await Promise.all(workers.map((w, i) => tools.execute(workerLaunchToolName,
      { ...w, model: ['opus', 'Claude Opus 5.6', id][i], instructions: 'Review ' + i })));
    return { text: 'Done.' };
  }, async () => current);
  await run({ priorWorkers, autoDelegate: true });
  assert.deepEqual(calls.slice(1).map(c => c.sessionInfo.agentId), ['one', 'two', 'three']);
});

test('concurrent tool launches reuse distinct prior chats and cannot silently grow the team', async () => {
  const priorWorkers = ['Editor', 'Proof', 'Design'].map(label => ({ ...worker, id: label.toLowerCase(), label }));
  const { run } = setup(async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Done.' };
    const mcp = withWorkerLaunchTool({}, input.launchWorker, input.signal);
    const launch = args => mcp.execute(workerLaunchToolName, { ...other, label: 'Review', instructions: 'Check.', ...args });
    const reports = await Promise.all([launch({ id: 'design' }), launch({}), launch({})]);
    assert.deepEqual(reports.map(report => JSON.parse(report).id).sort(), ['design', 'editor', 'proof']);
    await assert.rejects(launch({}), /No compatible worker/);
    await assert.rejects(launch({ id: 'editor' }), /already assigned/);
    return { text: 'Done.' };
  });
  await run({ priorWorkers, autoDelegate: true });
});

test('asking for four agents with three available creates just one chat', async () => {
  const team = ['Editor', 'Proof', 'Design'].map(label => ({ ...worker, id: label.toLowerCase(), label }));
  const agents = Array.from({ length: 5 }, (_, i) => ({ ...other, label: 'Task ' + i, instructions: 'Review.' }));
  const { run, snapshots } = setup(({ sessionInfo }) => ({
    text: sessionInfo.phase === 'planning' ? JSON.stringify({ agents }) : 'Done.',
  }));
  await run({ priorWorkers: team, text: 'Ask four agents to review.', autoDelegate: true });
  const done = snapshots().filter(item => item.role === 'worker' && item.status === 'completed');
  assert.equal(done.length, 4);
  assert.ok(team.every(worker => done.some(item => item.id === worker.id)));
});

test('planning keeps all requested new and previously dispatched workers', async () => {
  const priorWorker = { ...worker, id: 'prior-worker', label: 'Earlier editor', status: 'completed', text: 'First review finished.' };
  const assignments = [
    { ...other, id: priorWorker.id, label: priorWorker.label, instructions: 'Review the revision.' },
    ...Array.from({ length: 13 }, (_, index) => ({ ...other, label: `Worker ${index + 1}`, instructions: `Review section ${index + 1}.` })),
  ];
  const { run, events, snapshots } = setup(({ prompt, sessionInfo }) => {
    if (sessionInfo.phase === 'planning') {
      assert.match(prompt, /Honor the user’s delegation request and their requested worker count/);
      assert.match(prompt, /"id":"prior-worker"/);
      return { text: JSON.stringify({ agents: assignments }) };
    }
    return { text: 'Review finished.' };
  });
  await run({ text: 'Ask 14 workers to review the revised draft.', autoDelegate: true, priorWorkers: [priorWorker] });
  assert.equal(events.some(event => event.event?.type === 'warning'), false);
  const completed = snapshots().filter(agent => agent.role === 'worker' && agent.status === 'completed');
  assert.deepEqual(completed.map(agent => agent.label), assignments.map(assignment => assignment.label));
  assert.equal(completed[0].id, priorWorker.id);
});

test('invalid planner output falls back to explicit workers without dispatching any part of the proposal', async () => {
  const { calls, events, run } = setup((_, index) => {
    if (index === 1) return { text: JSON.stringify({ agents: [
      { ...other, label: 'Valid', instructions: 'Review.' },
      { ...other, model: 'made-up', label: 'Invalid', instructions: 'Edit.' },
    ] }) };
    return { text: `Response ${index}` };
  });
  const result = await run({ text: 'Start another worker to review the draft.', autoDelegate: true, workers: [worker] });
  assert.deepEqual(calls.map(item => item.model), ['large', 'small', 'large']);
  assert.equal(events.some(event => event.event?.type === 'warning'), true);
  assert.deepEqual(result, { text: 'Response 3', usage: {} });
});

const claudeModels = [
  { id: 'default', label: 'Default', resolvedModel: 'claude-opus-5-5' },
  { id: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', reasoningModes: [{ id: 'medium' }] },
  { id: 'opus[1m]', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5[1m]', reasoningModes: [{ id: 'medium' }] },
  { id: 'haiku', label: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5', creditOnly: true },
];

test('the planner resolves advertised Claude model names to worker IDs without changing the requested context window', async () => {
  const available = [...catalog, { id: 'claude', installed: true, authenticated: true, models: claudeModels }];
  for (const [name, id] of [['opus-5.5', 'opus'], ['claude-opus-5-5', 'opus'], ['Opus 5.5', 'opus'], ['Opus 5.5 [1M]', 'opus[1m]']]) {
    const { calls, events, run } = setup(({ prompt, sessionInfo }) => {
      if (sessionInfo.phase === 'planning') {
        assert.match(prompt, /"id":"opus".*"label":"Opus 5\.5","resolvedModel":"claude-opus-5-5"/);
        assert.doesNotMatch(prompt, /claude-haiku-5-5/);
        return { text: JSON.stringify({ agents: [{ provider: 'claude', model: name, label: 'Reviewer', instructions: 'Review.', reasoningMode: 'medium' }] }) };
      }
      return { text: 'Review finished.' };
    });
    await run({ text: 'Ask a sub-agent to review the draft.', autoDelegate: true, providerCatalog: available });
    assert.equal(events.some(event => event.event?.type === 'warning'), false, name);
    assert.deepEqual(calls.filter(call => call.sessionInfo.phase === 'worker').map(call => [call.provider, call.model, call.reasoningMode]),
      [['claude', id, 'medium']], name);
  }
});

test('Claude names cannot dispatch unavailable, excluded, ambiguous, or other-provider worker models', async () => {
  const claude = { id: 'claude', installed: true, authenticated: true, models: claudeModels };
  for (const [provider, model, row] of [
    ['claude', 'opus-5.6', claude],
    ['claude', 'haiku-5.5', claude],
    ['claude', 'claude-haiku-5-5', claude],
    ['claude', 'opus-5.5', { ...claude, authenticated: false }],
    ['claude', 'opus-5.5', { ...claude, models: [...claudeModels, { id: 'alternate', resolvedModel: 'claude-opus-5-5' }] }],
    ['two', 'opus-5.5', claude],
  ]) {
    const { calls, events, run } = setup(({ sessionInfo }) => ({ text: sessionInfo.phase === 'planning'
      ? JSON.stringify({ agents: [{ provider, model, label: 'Reviewer', instructions: 'Review.' }] }) : 'Done.' }));
    await run({ text: 'Ask a sub-agent to review the draft.', autoDelegate: true, providerCatalog: [...catalog, row] });
    assert.equal(events.some(event => event.event?.type === 'warning'), true, model);
    assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['planning', 'direct'], model);
  }
});

test('manual worker failure retains partial output and usage and allows synthesis', async () => {
  const { calls, snapshots, run } = setup(({ prompt, onEvent }, index) => {
    if (index === 1) {
      onEvent({ type: 'text_delta', text: 'Draft finding' });
      throw Object.assign(new Error('Interrupted worker'), { usage: { totalTokens: 6 } });
    }
    assert.match(prompt, /"status":"failed"/);
    assert.match(prompt, /Draft finding/);
    assert.match(prompt, /Interrupted worker/);
    return { text: 'Incomplete review', usage: { totalTokens: 3 } };
  });
  const result = await run({ workers: [worker] });
  assert.equal(calls.length, 2);
  assert.equal(snapshots().find(agent => agent.status === 'failed').text, 'Draft finding');
  assert.equal(result.usage.totalTokens, 9);
});

test('cancelling settles the run, closes open agents, and drops late provider events', async () => {
  const controller = new AbortController();
  let workerStarted;
  const started = new Promise(resolve => { workerStarted = resolve; });
  let emit;
  const { calls, events, snapshots, run } = setup(({ onEvent, signal }) => {
    assert.equal(signal, controller.signal);
    emit = onEvent;
    onEvent({ type: 'text_delta', text: 'Partial' });
    workerStarted();
    return new Promise(() => {});
  });
  const pending = run({ workers: [worker], signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR' });
  const count = events.length;
  emit({ type: 'text_delta', text: 'Too late' });
  assert.equal(events.length, count);
  assert.equal(calls.length, 1);
  assert.deepEqual(snapshots().filter(agent => agent.status === 'cancelled').map(agent => agent.id), ['lead', 'editor']);
  assert.equal(snapshots().at(-1).text, 'Partial');
});

test('bad manual selections and duplicate ids fail validation before any provider run', async () => {
  const { calls, run } = setup(() => { throw new Error('Unexpected call'); });
  await assert.rejects(run({ workers: [{ ...worker, model: 'large' }] }), /unavailable/);
  await assert.rejects(run({ workers: [worker, worker] }), /distinct/);
  const missing = setup(() => {}, async () => [{ ...catalog[0], authenticated: false }]);
  await assert.rejects(missing.run({}), /Sign in/);
  assert.equal(calls.length + missing.calls.length, 0);
});

test('a lead failure reports terminal state and includes the usage from prior calls', async () => {
  const { snapshots, run } = setup((_, index) => {
    if (index === 1) return { text: '{"agents":[]}', usage: { totalTokens: 4 } };
    throw Object.assign(new Error('Provider unavailable'), { usage: { totalTokens: 1 } });
  });
  await assert.rejects(run({ text: 'Ask a worker to assess this draft.', autoDelegate: true }), error => {
    assert.equal(error.usage.totalTokens, 5);
    assert.equal(error.message, 'Provider unavailable');
    return true;
  });
  assert.equal(snapshots().at(-1).status, 'failed');
  assert.equal(snapshots().at(-1).usage.totalTokens, 5);
});

test('model context budgets compact the prompt without altering the saved conversation or losing the latest turn', async () => {
  const rows = [
    { role: 'user', text: 'Original request ' + 'A'.repeat(5000) },
    { role: 'assistant', text: 'B'.repeat(5000) },
    { role: 'user', text: 'Match the latest revision', attachments: [{ id: 'drawing', name: 'revision.png', size: 9 }] },
  ];
  const original = structuredClone(rows);
  const available = structuredClone(catalog);
  available[1].models[0].contextWindow = 1400;
  available[1].models[0].serviceTiers = [{ id: 'priority', label: 'Fast' }];
  const { calls, events, run } = setup(() => ({ text: 'Done' }), async () => available);
  await run({ lead: { ...other, serviceTier: 'priority' }, history: rows });
  assert.equal(calls[0].serviceTier, 'priority');
  assert.match(calls[0].prompt, /Original request/);
  assert.match(calls[0].prompt, /Match the latest revision/);
  assert.match(calls[0].prompt, /revision\.png/);
  assert.match(calls[0].prompt, /Assess this draft/);
  assert.ok(calls[0].prompt.length < 3400);
  assert.deepEqual(rows, original);
  assert.ok(events.some(event => event.event?.text?.includes('Compacted earlier')));
  await assert.rejects(run({ lead: { ...other, serviceTier: 'ultrafast' }, history: rows }), /speed is unavailable/);
  assert.equal(calls.length, 1);
});

test('context overflow retries input rejection and preserves partial turns after output begins', async () => {
  const history = [{ role: 'assistant', text: 'earlier context '.repeat(700) }];
  const tooLong = Object.assign(new Error('Request rejected'), { code: 'context_length_exceeded' });
  const { run, calls } = setup((_options, attempt) => {
    if (attempt === 1) throw tooLong;
    return { text: 'Completed' };
  });
  await run({ history });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].prompt.length < calls[0].prompt.length);
  assert.notEqual(calls[0].sessionInfo.callId, calls[1].sessionInfo.callId);
  const inProgress = setup(({ onEvent }) => {
    onEvent({ type: 'text_delta', text: 'Partial result' });
    throw tooLong;
  });
  await assert.rejects(inProgress.run({ history }), /Request rejected/);
  assert.equal(inProgress.calls.length, 1);
});

test('suggestions obey opt-out and never replace a user question', async () => {
  let enabled = false;
  const providers = {list:async () => catalog, async run({prompt}) {
    assert.equal(prompt.includes('<!--convoke-next:'),enabled);
    return {text:'Can you choose a layout?\n- Narrow\n- Wide\n<!--convoke-next: show me the narrow layout -->'};
  }};
  const orchestrator = createOrchestrator({providers,suggestMessages:()=>enabled});
  for (enabled of [false,true]) {
    const answer = await orchestrator.run({lead,text:'design an interface',cwd:process.cwd()});
    assert.equal(answer.suggestion,undefined);
    assert.doesNotMatch(answer.text,/convoke-next/);
    assert.equal(answer.requiresInput,true);
  }
});

test('title and draft metadata stay out of streamed replies and native history in either order', () => {
  const { splitReplyMetadata, splitSuggestion, footerFilter } = require('../reply-suggestion');
  const lines = ['<!--convoke-title: Harbor design -->', '<!--convoke-next: show the harbor -->'];
  const links = '\n\n![Generated image](harbor.png)';
  for (const rows of [lines, [...lines].reverse()]) {
    const raw = 'Answer\n  ' + rows.join('\r\n  ') + links;
    const saved = { text: 'Answer' + links, suggestion: 'show the harbor' };
    assert.deepEqual(splitReplyMetadata(raw), { ...saved, chatTitle: 'Harbor design' });
    assert.deepEqual(splitSuggestion(raw), saved);
    for (let i = 0; i <= raw.length; i++) {
      const filter = footerFilter();
      const visible = filter(raw.slice(0, i)) + filter(raw.slice(i));
      assert.doesNotMatch(visible, /convoke-|Harbor design|show the harbor/);
      assert.ok(visible.endsWith(links));
    }
  }
  const example = 'Example:\n' + lines[0] + '\nMore prose.';
  assert.deepEqual(splitReplyMetadata(example), { text: example });
  assert.deepEqual(splitReplyMetadata('Answer\n<!--convoke-title: TITLE -->'), { text: 'Answer' });
});

test('generated image links survive a suggested reply and every split of the footer', () => {
  const { splitSuggestion, footerFilter } = require('../reply-suggestion');
  const suggestion = 'show the bridge from the harbor';
  const links = '\n\n![Generated image](images/bridge.png)';
  const raw = 'Bridge concept.\n<!--convoke-next: ' + suggestion + ' -->' + links;
  assert.deepEqual(splitSuggestion(raw),{text:'Bridge concept.' + links,suggestion});
  for (let i = 0; i <= raw.length; i++) {
    const filter = footerFilter();
    const visible = filter(raw.slice(0,i)) + filter(raw.slice(i));
    assert.doesNotMatch(visible,/convoke-next|harbor/);
    assert.ok(visible.endsWith(links));
  }
});

test('providers without usage get display estimates without altering recorded analytics', async () => {
  const {run,events} = setup(async ({prompt,onEvent}) => {
    assert.equal(events.at(-1).event.usage.estimatedTokens,Math.ceil(prompt.length/4));
    onEvent({type:'text_delta',text:'Done'});
    return {text:'Done',usage:{}};
  });
  const result = await run({});
  const counts = events.filter(e=>e.event?.usage?.estimatedTokens).map(e=>e.event.usage.estimatedTokens);
  assert.equal(counts[1],counts[0]+1);
  assert.deepEqual(result.usage,{});
});
