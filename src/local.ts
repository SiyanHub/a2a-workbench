import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { amount,type Call,type Reply } from './clients.ts'

export type Local={engine:string;name:string;skills:string[];port:number;kind:'http'|'xingyao'}

async function json(port:number,path:string,signal:AbortSignal,body?:object){
  const res=await fetch('http://127.0.0.1:'+port+path,{
    signal,redirect:'error',method:body?'POST':'GET',
    headers:{'Content-Type':'application/json'},body:body&&JSON.stringify(body)
  })
  if(!res.ok||!res.body){
    await res.body?.cancel()
    throw Error('本机服务返回 HTTP '+res.status)
  }
  const chunks:Uint8Array[]=[]
  let size=0
  for await(const part of res.body){
    size+=part.length
    if(size>1_000_000)throw Error('本机服务响应过大')
    chunks.push(part)
  }
  try{return JSON.parse(Buffer.concat(chunks).toString())}
  catch{throw Error('本机服务未返回有效 JSON')}
}

export async function available(agent:Local,signal:AbortSignal){
  const xy=agent.kind==='xingyao'
  const info=await json(agent.port,xy?'/api/health':'/health',signal)
  return xy?info?.app==='xingyao':info?.engine===agent.engine&&info?.ready===true
}

function safeId(id:unknown):id is string{
  return typeof id==='string'&&/^[\w-]{1,128}$/.test(id)
}
async function xingyao(port:number,prompt:string,requestId:string,signal:AbortSignal){
  if(Buffer.byteLength(prompt)>5200)throw Error('星瑶单轮上限 5200 字节，需缩短任务资料')
  const {id}=await json(port,'/api/sessions',signal,{title:'A2A · '+requestId.slice(0,8),projectId:null})
  if(!safeId(id))throw Error('星瑶会话无效')
  const {run}=await json(port,'/api/sessions/'+id+'/runs',signal,{content:prompt,mode:'chat',requestId,requireApproval:true})
  if(!safeId(run?.id)||run.sessionId!==id||run.requestId!==requestId||run.mode!=='chat'||run.attempt!==1)
    throw Error('星瑶返回的任务与请求不符')
  const path='/api/runs/'+run.id
  try{
    let current=run
    while(current.status==='running'){
      await sleep(350,undefined,{signal})
      current=(await json(port,path,signal)).run
      if(current?.id!==run.id||current.attempt!==run.attempt)throw Error('星瑶任务已发生变化')
    }
    if(current.status!=='completed')throw Error('星瑶未完成，请检查专用实例的模型配置和执行记录')
    const history=await json(port,'/api/sessions/'+id+'/messages',signal)
    const message=history.messages.find((m:any)=>m.role==='assistant'&&m.id===current.assistantMessageId)
    return {session:id,text:message?.text,model:current.model}
  }catch(error){
    if(signal.aborted)await json(port,path+'/cancel',AbortSignal.timeout(2500),{attempt:run.attempt}).catch(()=>{})
    throw error
  }
}

export async function callLocal(agent:Local,call:Call):Promise<Reply>{
  if(call.schema)throw Error('本地扩展只接受执行任务')
  const started=Date.now(),requestId=randomUUID()
  const signal=AbortSignal.any([call.signal,AbortSignal.timeout(240000)])
  if(!await available(agent,AbortSignal.any([signal,AbortSignal.timeout(3000)])))throw Error('本机服务标识不符或未就绪')
  const result=agent.kind==='xingyao'
    ? await xingyao(agent.port,call.prompt,requestId,signal)
    : await json(agent.port,'/invoke',signal,{requestId,prompt:call.prompt,skill:call.skill})
  if(!result||!safeId(result.session)||typeof result.text!=='string'||!result.text.trim()||
    (agent.kind==='http'&&result.requestId!==requestId))throw Error('本地成员返回的会话、请求编号或正文无效')
  return {session:result.session,text:result.text.trim(),elapsed:Date.now()-started,
    model:typeof result.model==='string'?result.model.slice(0,100):undefined,
    tokens:Number.isSafeInteger(result.tokens)?amount(result.tokens):undefined,costUsd:amount(result.costUsd)}
}
