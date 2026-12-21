const test = require('node:test');
const assert = require('node:assert/strict');
const {openCodeError} = require('./opencode-connection');
const {detectUsageLimit} = require('../usage-limit');
test('OpenCode unwraps a quota error and forwards its retry time',()=>{
  const now = Date.now();
  const err = openCodeError(502,{status:429,reason:'rate_limit',message:'Free usage limit reached. private',retryAfterMs:4462000},now);
  assert.match(err.message,/free usage limit reached.*Try again after/);
  assert.doesNotMatch(err.message,/private|login/);
  assert.deepEqual(detectUsageLimit(err,null,now),{resetAt:new Date(now+4462000).toISOString()});
  assert.match(openCodeError(502,{status:401}).message,/login/);
  assert.doesNotMatch(openCodeError(502,null).message,/login/);
});
test('native session declines requests and waits for completion',async()=>{
  const {waitForReply}=require('./opencode-connection');
  let finish;
  const pending=new Promise(resolve=>{finish=resolve});
  const keepAlive=setTimeout(finish,3000);
  const actions=[];
  try{
    await waitForReply(async (path,body)=>{
      if(path.endsWith('/wait'))return pending;
      if(path.endsWith('/permission'))return {data:[{id:'ask1'}]};
      actions.push([path,body.decision]);
      finish();
    },'/api/session/ses_test','ses_test');
    assert.deepEqual(actions,[['/api/session/ses_test/permission/ask1/reply','reject']]);
  }finally{clearTimeout(keepAlive)}
});

test('session usage counts cache and reasoning once, replacing provisional estimates', () => {
  const {sessionUsage} = require('./opencode-connection');
  const answer = {type:'assistant',content:[{text:'12345678'}]};
  assert.deepEqual(sessionUsage([answer],40), {estimatedTokens:12});
  answer.tokens = {input:90,output:50,reasoning:20,cache:{read:60,write:5}};
  assert.deepEqual(sessionUsage([answer,{type:'user'},answer],40),{
    inputTokens:310,outputTokens:140,totalTokens:450,reasoningTokens:40,cachedInputTokens:120,cacheCreationInputTokens:10,
  });
  assert.deepEqual(sessionUsage([{...answer,tokens:{input:NaN,output:-2}}],40),{estimatedTokens:12});
});

test('a stale permission reply refreshes the queue without abandoning or resending the turn', async()=>{
  const {waitForReply}=require('./opencode-connection');
  let finish, polls=0, waits=0;
  const pending = new Promise(resolve=>{finish=resolve});
  const keepAlive = setTimeout(finish,4000);
  const actions=[];
  try {
    await waitForReply(async (path,body)=>{
      if(path.endsWith('/wait')){waits++;return pending;}
      if(path.endsWith('/permission'))return {data:++polls===1?[{id:'expired'},{id:'stale'}]:[{id:'current'}]};
      actions.push([path.split('/').at(-2),body.decision]);
      if(path.includes('/expired/'))throw Object.assign(new Error('not found'),{httpStatus:404});
      finish();
    },'/api/session/ses_test','ses_test');
    assert.equal(waits,1);
    assert.deepEqual(actions,[['expired','reject'],['current','reject']]);
  }finally{clearTimeout(keepAlive)}
});

test('persistent permission failures are bounded and unrelated errors still surface',async()=>{
  const {waitForReply}=require('./opencode-connection');
  for(const status of [404,403]){
    const keepAlive=setTimeout(()=>{},4000);
    let attempts=0;
    try{
      await assert.rejects(waitForReply(async(path)=>{
        if(path.endsWith('/wait'))return new Promise(()=>{});
        if(path.endsWith('/permission'))return {data:[{id:'same'}]};
        attempts++;
        throw Object.assign(new Error('denied'),{httpStatus:status});
      },'/api/session/ses_test','ses_test'),status===404?/pending tool permission/:/denied/);
      assert.equal(attempts,status===404?2:1);
    }finally{clearTimeout(keepAlive)}
  }
});
