// Optional integration test. Uses a fresh database, no background jobs and a local model fixture.
import { createServer,type Server } from 'node:http'
import { mkdtempSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { Registry } from '../src/agents.ts'

if(!process.argv[2])throw Error('请提供本机星瑶源码目录')
const {createApplication}=await import(pathToFileURL(resolve(process.argv[2],'src/app.ts')).href)
async function listen(server:Server){
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done))
  const address=server.address()
  assert(address&&typeof address==='object')
  return address.port
}
let calls=0,tools=false
const model=createServer(async(req,res)=>{
  const chunks=[]
  for await(const part of req)chunks.push(part)
  const payload=JSON.parse(Buffer.concat(chunks).toString())
  calls++
  tools ||= !!payload.tools?.length
  const frame={id:'mock',model:'fixture',created:123,object:'chat.completion.chunk'}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  for(const text of ['离线响应',' [P1]','']){
    res.write('data: '+JSON.stringify({...frame,choices:[{index:0,delta:{content:text},finish_reason:text?null:'stop'}]})+'\n\n')
  }
  res.end('data: [DONE]\n\n')
})
const root=mkdtempSync(join(tmpdir(),'a2a-xingyao-'))
const app=await createApplication({dataDir:join(root,'xy'),background:false,embeddings:false,workspaceRoot:root})
try{
  const port=await listen(app.server)
  const baseUrl='http://127.0.0.1:'+await listen(model)+'/v1'
  const settings=await fetch('http://127.0.0.1:'+port+'/api/settings',{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({baseUrl,model:'fixture'})})
  assert(settings.ok)
  writeFileSync(join(root,'agents.json'),JSON.stringify([{engine:'xingyao',kind:'xingyao',name:'星瑶',port,skills:['text.extract']}]))
  const agents=new Registry(root)
  const call=(prompt:string)=>agents.call({engine:'xingyao',skill:'text.extract',prompt,cwd:root,signal:AbortSignal.timeout(15000)})
  await assert.rejects(()=>call('测'.repeat(1800)),/5200/)
  const first=await call('仅作离线测试，返回来源 [P1]')
  const second=await call('仅作离线测试，提取 [P1]')
  assert.equal(first.text,'离线响应 [P1]')
  assert.notEqual(first.session,second.session)
  assert.equal(calls,2)
  assert.equal(tools,false)
  console.log('OK 星瑶真实本地服务 · 临时数据库 · 两次独立会话 · 仅本机模拟模型 · 未提供工具')
}finally{
  await app.close()
  model.close()
}
