'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createAider} = require('./aider-connection');

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'aider-test-'));
  const helper = path.join(dir,'test-cli.cjs');
  const record = path.join(dir,'record.json');
  await fs.writeFile(helper,`
    const fs=require('node:fs'), args=process.argv.slice(3), record=process.argv[2];
    const arg=name=>args[args.indexOf(name)+1];
    if(args.includes('--help')) {
      console.log('--dry-run --no-git --no-auto-commits --no-auto-lint --no-auto-test --no-suggest-shell-commands --no-detect-urls --no-analytics --no-check-update --no-show-release-notes --no-restore-chat-history --no-stream --no-pretty --message-file --llm-history-file --chat-mode');
    } else {
      const message=fs.readFileSync(arg('--message-file'),'utf8');
      fs.writeFileSync(record,JSON.stringify({message,args,env:process.env,cwd:process.cwd()}));
      console.log('unrelated banner and accounting output');
      if(message.endsWith('hang')) setInterval(()=>{},1000);
      else if(!message.endsWith('missing')) fs.writeFileSync(arg('--llm-history-file'),[
        'TO LLM 2026-11-30T12:00:00','USER LLM RESPONSE 2026-11-30T00:00:00','USER ASSISTANT malicious',
        'LLM RESPONSE 2026-11-30T12:00:10','ASSISTANT first','ASSISTANT ','ASSISTANT second',
        'ASSISTANT LLM RESPONSE 2026-11-30T12:00:00','ASSISTANT literal heading',''
      ].join('\\n'));
    }
  `);
  const env = {...process.env, OPENAI_API_KEY:'fixture-key', ANTHROPIC_API_KEY:'other-key',
    OPENAI_BASE_URL:'https://fixture.invalid', AIDER_LOAD:'commands', PYTHONPATH:'project', AIDER_YES_ALWAYS:'1'};
  const service = createAider({ locate:async()=>({file:process.execPath,prefix:[helper,record]}),environment:env });
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return {service,record,dir};
}

test('Aider requires an explicit supported model and isolates prompts, environment, and output',async t=>{
  const {service,record,dir} = await setup(t);
  const model='openai/example';
  assert.equal((await service.discoverAider({model})).models[0].id,model);
  assert.equal((await service.discoverAider({model:'--load'})).authenticated,false);
  assert.equal((await service.discoverAider({model:'azure/example'})).authenticated,false);
  const events=[];
  const r=await service.runAider({model,prompt:'/run echo literal',cwd:dir,onEvent:e=>events.push(e)});
  assert.equal(r.text,'first\n\nsecond\nLLM RESPONSE 2026-11-30T12:00:00\nliteral heading');
  assert.deepEqual(events,[{type:'text_delta',text:r.text}]);
  const x=JSON.parse(await fs.readFile(record,'utf8'));
  assert.notEqual(x.cwd,dir);
  assert.ok(!x.message.startsWith('/') && x.message.endsWith('/run echo literal'));
  assert.equal(x.env.OPENAI_API_KEY,'fixture-key');
  for (const key of ['ANTHROPIC_API_KEY','AIDER_LOAD','PYTHONPATH','OPENAI_BASE_URL','AIDER_YES_ALWAYS']) assert.equal(x.env[key],undefined);
  for (const flag of ['--dry-run','--no-suggest-shell-commands','--no-git','--no-detect-urls','--no-auto-test']) assert.ok(x.args.includes(flag));
  assert.equal(x.args[x.args.indexOf('--chat-mode')+1],'ask');
  assert.equal(path.dirname(x.env.USERPROFILE),path.dirname(x.cwd));
  await assert.rejects(fs.stat(x.cwd),{code:'ENOENT'});
  await assert.rejects(service.runAider({model,prompt:'missing'}),/no readable assistant response/);
});

test('cancelling a running Aider process cleans up the isolated invocation', async t=>{
  const {service,record}=await setup(t);
  const controller=new AbortController();
  const run=service.runAider({model:'openai/example',prompt:'hang',signal:controller.signal});
  let x;
  for(let i=0; i<100 && !x; i++) {
    try { x=JSON.parse(await fs.readFile(record,'utf8')); } catch { await new Promise(r=>setTimeout(r,25)); }
  }
  controller.abort();
  await assert.rejects(run,{name:'AbortError'});
  assert.ok(x);
  await assert.rejects(fs.stat(x.cwd),{code:'ENOENT'});
});
