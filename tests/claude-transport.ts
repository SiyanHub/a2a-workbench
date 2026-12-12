/**
 * An offline integration test of the installed Claude Code binary.
 * The loopback fixture returns synthetic Anthropic Messages responses.
 * Never store the fixture's output as a real goal or a real Claude result.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invoke } from '../src/clients.ts'
import { sample } from '../src/protocol.ts'
import { EngineLoop } from '../src/engine.ts'
import { Store,card,current } from '../src/store.ts'
import { simulated } from './fixture.ts'
import { setTimeout as sleep } from 'node:timers/promises'

const dir=mkdtempSync(join(tmpdir(),'a2a-transport-'))
let calls=0
const server=createServer(async(req,res)=>{
  if(req.method!=='POST'||!req.url?.startsWith('/v1/messages')){
    res.writeHead(404);res.end();return
  }
  let body=''
  for await(const b of req)body+=b
  const data=JSON.parse(body)
  const prompt=JSON.stringify(data.messages)
  if(!prompt.includes('归纳风险')){
    res.writeHead(400,{'Content-Type':'application/json'})
    res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'Unexpected fixture request'}}))
    return
  }
  calls++
  const text='仅供适配器测试：风险 [R1]'
  const message={id:'msg_fixture_'+calls,type:'message',role:'assistant',model:data.model,
    content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:7,output_tokens:0}}
  if(!data.stream){
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({...message,content:[{type:'text',text}],stop_reason:'end_turn',usage:{input_tokens:7,output_tokens:5}}))
    return
  }
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'})
  for(const e of [
    {type:'message_start',message},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},
    {type:'message_stop'}
  ])res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n')
  res.end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const address=server.address()
assert(address&&typeof address==='object')
for(const key of Object.keys(process.env))if(/^(CLAUDE|ANTHROPIC|AWS_|GOOGLE_|AZURE_|.*_PROXY$)/i.test(key))delete process.env[key]
Object.assign(process.env,{
  ANTHROPIC_BASE_URL:'http://127.0.0.1:'+address.port,ANTHROPIC_API_KEY:'offline-fixture-only',
  CLAUDE_CONFIG_DIR:join(dir,'isolated-client'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
  DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',NO_PROXY:'127.0.0.1'
})
const store=new Store(join(dir,'test-db')),fixture=simulated()
const loop=new EngineLoop(store,input=>input.engine==='claude'?invoke(input):fixture(input))
const {id}=store.create({...sample,title:'离线协议测试 · 模型回复为模拟数据'})
loop.start()
try{
  for(let i=0;i<300;i++){
    const g=store.get(id)
    if(g.phase==='delivered'||g.jobs.some(j=>j.state==='failed'))break
    await sleep(100)
  }
  const g=store.get(id)
  console.log('Loopback fixture requests:',calls,'Status:',g.phase)
  for(const j of g.jobs.filter(j=>j.state==='failed'))console.log(j.error)
  assert.equal(g.phase,'delivered')
  const received=current(card(g,'risks'))!
  assert.equal(received.engine,'claude')
  assert.equal(received.content,'仅供适配器测试：风险 [R1]')
  assert.equal(received.audit?.review.decision,'accept')
  assert.equal(calls,1)
  console.log('Claude Code CLI process returned fixture text, submitted it and received a simulated review. No live Claude model used.')
}finally{
  await loop.stop();store.close();server.closeAllConnections();server.close()
}
