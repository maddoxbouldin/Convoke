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
