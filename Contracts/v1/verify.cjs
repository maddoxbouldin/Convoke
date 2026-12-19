// Run against a trusted local Convoke checkout. Only synthetic data goes on the wire.
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const {createRemoteControl} = require(path.resolve(process.argv[2], 'src/remote-control.js'))
const chat = { id:'sample', title:'Sample', updatedAt:'2026-01-01T00:00:00Z', runs:[], messages:[] }
const remote = createRemoteControl({
  networkAddresses: () => [{address:'127.0.0.1', label:'Test'}],
  workspace: {
    getState: () => ({conversations:[chat], pendingApprovals:[]}),
    sendRemoteText: ({text}) => {
      chat.messages.push({id:'m1', role:'user', text, createdAt:chat.updatedAt})
      return {finished:Promise.resolve()}
    }
  }
})
async function verify() {
  const invite = new URL((await remote.setEnabled({id:chat.id, enabled:true})).url)
  assert.equal(invite.hostname,'127.0.0.1')
  const key = new URLSearchParams(invite.hash.slice(1)).get('key')
  assert.equal(key.length,43)
  async function call(suffix, code, payload, extra = {}) {
    const headers = {Authorization:'Bearer '+key, ...extra}
    if (payload) headers['Content-Type'] = 'application/json'
    const response = await fetch(invite.origin+'/remote/api/chats'+suffix, {
      headers, method:payload?'POST':'GET', body:JSON.stringify(payload),
      redirect:'error', signal:AbortSignal.timeout(3000)
    })
    assert.equal(response.status,code)
    assert.equal(response.headers.get('x-convoke-phone'),'1')
    const result = await response.json()
    if (code >= 400) assert.equal(typeof result.error,'string')
    return result
  }
  await call('',401,undefined,{Authorization:''})
  const list = await call('',200)
  await call('/sample/approvals',403,{id:'p',decision:'allow'})
  await call('/sample/messages',400,{text:' '})
  const receipt = await call('/sample/messages',202,{text:' Hello '})
  const detail = await call('/sample',200)
  const delta = await call('/sample',200,undefined,{'X-Convoke-History':detail.chat.historyVersion})
  assert.equal(detail.chat.messages[0].text,'Hello')
  assert.equal(delta.chat.messages,undefined)
  const actual = {list,receipt,detail,delta}
  const file = path.join(__dirname,'session.json')
  if (process.argv[3] === '--record') fs.writeFileSync(file,JSON.stringify(actual,null,2)+'\n')
  assert.deepEqual(actual,JSON.parse(fs.readFileSync(file)))
  console.log('Desktop v1 loopback contract passed')
}
verify().finally(() => remote.close())
