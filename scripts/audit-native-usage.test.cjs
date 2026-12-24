'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { audit, prepare } = require('./audit-native-usage.cjs');

const day = '2026-12-20';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-audit-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const roots = [{provider:'codex',root}];
  async function add({id = randomUUID(), header={}, events=[], finish={}, dir='chat', unfinished=false} = {}) {
    const folder = path.join(root,dir,'run');
    await fs.mkdir(folder,{recursive:true});
    const lines = [
      {type:'session_started', version:1, provider:'codex', model:'gpt-test', conversationId:dir,
        runId:'run', callId:id, phase:'worker', agentId:'art', prompt:'private text', ...header},
      ...events.map(event => ({type:'provider_event',event})),
      ...(!unfinished ? [{type:'session_finished', at:day+'T10:00:00Z', text:'private answer', status:'completed',
        usage:{inputTokens:9,outputTokens:2,cachedInputTokens:4,cacheCreationInputTokens:1,totalTokens:11}, ...finish}] : [])
    ];
    await fs.writeFile(path.join(folder,id+'.jsonl'),lines.map(r => JSON.stringify(r)).join('\n'));
    return id;
  }
  return {roots,add};
}
test('the historical audit never treats a missing ID, linked session, or estimate as exclusion evidence',async t=>{
  const {roots,add} = await fixture(t);
  const id = await add();
  await add({header:{phase:'agent_chat'}});
  await add({header:{phase:'direct',agentId:'lead'}});
  await add({header:{historyRequest:'usage'}});
  await add({events:[{type:'native_usage_session',sessionId:'other'}]});
  await add({finish:{usage:{estimatedTokens:6}}});
  await add({unfinished:true});
  const report = await audit(roots);
  assert.deepEqual(report.candidates.map(c=>c.callId),[id]);
  assert.equal(JSON.stringify(report).includes('private'),false);
  assert.deepEqual(prepare(report.candidates,{format:'Convoke reconciliation v1',records:[]}).dailyAggregates,[]);
});

test('Claude reconciliation keeps historical versions separate and rejects aliases or conflicting evidence', async t => {
  const {roots,add} = await fixture(t);
  roots[0].provider = 'claude';
  const header = {provider:'claude', model:'opus'};
  const connected = version => ({type:'status',text:'Connected to claude-opus-5-' + version + '.'});
  for (const version of [5,6]) await add({header,events:[connected(version)]});
  await add({header,events:[connected(5),connected(6)]});
  const {candidates,skipped} = await audit(roots);
  assert.equal(skipped.conflictingModels,1);
  assert.deepEqual(candidates.map(c=>c.resolvedModel).sort(),['claude-opus-5-5','claude-opus-5-6']);
  const rows = override => prepare(candidates,{format:'Convoke reconciliation v1',
    records:candidates.map(call=>({...call,day,disposition:'never-counted',persistence:'ephemeral',
      persistenceReference:'archive',exclusionReference:'ledger',...override}))}).dailyAggregates;
  assert.equal(rows({resolvedModel:'opus'}).length,0);
  assert.equal(rows({resolvedModel:'claude-opus-5-6'}).length,1);
  assert.equal(rows({}).length,2);
});

test('conflicting copies in old conversations are quarantined',async t=>{
  const {roots,add} = await fixture(t);
  const id = await add();
  await add({id,dir:'another-chat'});
  const report = await audit(roots);
  assert.equal(report.candidates.length,0);
  assert.equal(report.skipped.conflictingRecord,1);
});

test('verified records export once with no double counting of cached tokens',async t=>{
  const {roots,add} = await fixture(t);
  await add({header:{phase:'coordination',agentId:'lead'}});
  const {candidates} = await audit(roots);
  const {provider,callId,archiveSha256,totalTokens} = candidates[0];
  const proof = {provider,callId,archiveSha256,totalTokens,disposition:'never-counted',persistence:'ephemeral',
    exclusionReference:'external ledger 1',persistenceReference:'verified release 2',day,resolvedModel:'gpt-test'};
  const rows = (...records) => prepare([...candidates,...candidates],{format:'Convoke reconciliation v1',records}).dailyAggregates;
  for (const override of [{totalTokens:10},{archiveSha256:'unchecked'},{disposition:'credited'},
    {exclusionReference:''},{day:'2026-01-01'},{persistence:'linked'}]) {
    assert.equal(rows({...proof,...override}).length,0);
  }
  assert.equal(rows(proof,{...proof,disposition:'credited'}).length,0);
  const result=rows(proof);
  assert.equal(result.length,1);
  const [row]=result;
  assert.deepEqual([row.inputTokens,row.outputTokens,row.cacheReadTokens,row.cacheCreationTokens],[4,2,4,1]);
  assert.equal(JSON.stringify(result).includes(callId),false);
  assert.deepEqual(rows(proof),result);
});
