'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createProviderImport } = require('../provider-import');
const { digest } = require('../native-conversations');
const { discoverGemini, runGemini } = require('./gemini-connection');

// Model the ACP wire protocol, including its pre-response replay, using only
// throwaway credentials and the CLI's on-disk recording format.
function fixtureAgent() {
  const fs = require('node:fs');
  const path = require('node:path');
  const { randomUUID } = require('node:crypto');
  const settingsDir = path.join(process.env.GEMINI_CLI_HOME, '.gemini');
  const actualHome = path.dirname(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  const settings = JSON.parse(fs.readFileSync(path.join(settingsDir, 'settings.json')));
  if (settingsDir === actualHome || settings.hooksConfig.enabled || settings.skills.enabled) process.exit(3);
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
  const models = { currentModelId:'model', availableModels:[{modelId:'model'}] };
  let id, recording;
  function row(data) { fs.appendFileSync(recording, JSON.stringify(data) + '\n'); }
  function emit(text) {
    send({ method:'session/update',params:{ sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}} } });
  }
  require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
    const { id:requestId, method, params } = JSON.parse(line);
    let result;
    if (method === 'initialize') result = {protocolVersion:1,agentInfo:{version:'0.71.1'},agentCapabilities:{loadSession:true}};
    if (method === 'session/new' || method === 'session/load') {
      const chats = path.join(settingsDir, 'tmp', path.basename(params.cwd), 'chats');
      fs.mkdirSync(chats, {recursive:true});
      id = params.sessionId || randomUUID();
      recording = path.join(chats, 'session-2026-12-03T19-21-' + id.slice(0,8) + '.jsonl');
      if (method === 'session/load') {
        if (!fs.existsSync(recording)) return send({id:requestId,error:{message:'missing record'}});
        emit('stale replay');
        result = {models};
      } else {
        row({sessionId:id,projectHash:'fixture',kind:'main'});
        result = {sessionId:id,models};
      }
    }
    if (method === 'session/prompt') {
      const text = params.prompt[0].text;
      if (text === 'first' && !fs.readFileSync(path.join(settingsDir,settings.context.fileName),'utf8').includes('rules \\@fixture')) process.exit(4);
      row({id:randomUUID(),type:'user',timestamp:new Date().toISOString(),content:[{text}]});
      row({id:randomUUID(),type:'gemini',timestamp:new Date().toISOString(),model:'model',content:'fresh'});
      emit('fresh');
      result = {stopReason:'end_turn'};
    }
    send({jsonrpc:'2.0',id:requestId,result});
  });
}

test('Gemini links only opted-in turns and resumes the same recording without streaming old replies', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-gemini-linked-test-'));
  const home = path.join(root,'.gemini');
  const script = path.join(root,'gemini.js');
  await fs.mkdir(home);
  await fs.writeFile(path.join(home,'oauth_creds.json'),'{}');
  await fs.writeFile(script, '(' + fixtureAgent.toString() + ')()');
  const prevHome = process.env.GEMINI_CLI_HOME, prevCli = process.env.CONVOKE_GEMINI_PATH;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.GEMINI_CLI_HOME; else process.env.GEMINI_CLI_HOME = prevHome;
    if (prevCli === undefined) delete process.env.CONVOKE_GEMINI_PATH; else process.env.CONVOKE_GEMINI_PATH = prevCli;
    await fs.rm(root,{recursive:true,force:true});
  });
  process.env.GEMINI_CLI_HOME = root;
  await fs.chmod(script, 0o700);
  process.env.CONVOKE_GEMINI_PATH = script;
  const events = [];
  const turn = (prompt,nativeSession) => runGemini({prompt,model:'model',nativeSession,onEvent:event => events.push(event)});
  assert.equal((await discoverGemini()).nativeSessions,true);
  await turn('auxiliary');
  assert.deepEqual(await fs.readdir(home),['oauth_creds.json']);
  await turn('first',{instructions:'rules @fixture'});
  const linked = events.find(event => event.type === 'native_session');
  assert.equal(linked.home,home);
  const link = {id:linked.sessionId,home};
  events.length = 0;
  assert.equal((await turn('second',link)).text,'fresh');
  assert.deepEqual(events.filter(e => e.type === 'text_delta').map(e => e.text),['fresh']);
  await turn('/init',link);
  const literal = 'Convoke chat message\n\n/init';
  assert.equal(events.filter(e => e.type === 'native_session').at(-1).inputHash,digest(literal));
  const importer = createProviderImport({dataDir:root});
  const transcript = await importer.linked('gemini-cli',link);
  assert.equal(transcript.cwd,linked.cwd);
  assert.deepEqual(transcript.messages.map(m => m.text),['first','fresh','second','fresh',literal,'fresh']);
  const chats = path.join(home,'tmp',path.basename(linked.cwd),'chats');
  const [recording] = await fs.readdir(chats);
  const append = rows => fs.appendFile(path.join(chats,recording),rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await append([{id:'ctx',type:'user',content:'<session_context>internal'},
    {id:'q',type:'user',content:'from CLI'}, {id:'a',type:'gemini',content:[{thought:true,text:'private'},{text:'answer'}]},
    {$patch:{id:'a',content:[{text:'edited'}]}}, {id:'remove',type:'gemini',content:'rolled back'}, {$rewindTo:'remove'}]);
  assert.deepEqual((await importer.linked('gemini-cli',link)).messages.slice(6).map(m => m.text),['from CLI','edited']);
  assert.equal(await importer.linked('gemini-cli',{id:randomUUID(),home}),null);
  await assert.rejects(turn('orphan',{id:randomUUID(),home}),/could not open/);
  assert.deepEqual(await fs.readdir(chats),[recording]);
});
