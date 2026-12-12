import { existsSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { engines,names,inspectAll,invoke,type Invoke,type Health } from './clients.ts'
import { available,callLocal,type Local } from './local.ts'

export const textSkills=['text.compose','text.extract','text.analyze']

export type Agent={engine:string;name:string;skills:string[];lead:boolean;kind:'cli'|'remote'|Local['kind'];binding:string}
export type Lane={name:string;type:'lead'|'worker';engine:string;spare?:boolean}
export const builtin:Agent[]=engines.map(engine=>({
  engine,name:names[engine],skills:[...textSkills,'code.edit'],lead:true,kind:'cli',binding:engine
}))
export function loadAgents(dir:string){
  const file=join(dir,'agents.json')
  if(!existsSync(file))return []
  let data
  try{data=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))}
  catch{throw Error('请检查 agents.json 格式')}
  if(!Array.isArray(data)||data.length>10)throw Error('agents.json 需要包含最多 10 个成员的数组')
  const seen=new Set(builtin.flatMap(a=>[a.engine,a.name.toLowerCase()]))
  const ports=new Set<number>()
  const key=(s:unknown)=>typeof s==='string'&&/^[a-z][a-z0-9._-]{0,31}$/.test(s)
  return data.map((a,i):Local=>{
    if(!a||!key(a.engine)||a.engine.startsWith('device-')||!['http','xingyao'].includes(a.kind)||!Number.isInteger(a.port)||a.port<1024||a.port>65535||
      typeof a.name!=='string'||!a.name.trim()||a.name.length>24||/[\x00-\x1f]/.test(a.name)||
      seen.has(a.engine)||seen.has(a.name.trim().toLowerCase())||ports.has(a.port)||
      !Array.isArray(a.skills)||!a.skills.length||a.skills.length>12||!a.skills.every(key)||new Set(a.skills).size!==a.skills.length||
      Object.keys(a).some(k=>!['engine','name','port','skills','kind'].includes(k)))
      throw Error('agents.json 第 '+(i+1)+' 项配置无效或重复')
    seen.add(a.engine);seen.add(a.name.trim().toLowerCase());ports.add(a.port)
    return {engine:a.engine,name:a.name.trim(),kind:a.kind,port:a.port,skills:a.skills}
  })
}
export class Registry{
  agents:Agent[]
  local:Local[]
  lanes:Lane[]
  constructor(dir?:string){
    this.local=dir?loadAgents(dir):[]
    this.agents=[...builtin,...this.local.map(({port,...a})=>({...a,lead:false,
      binding:createHash('sha256').update(JSON.stringify({...a,port})).digest('hex')}))]
    this.lanes=this.agents.flatMap<Lane>(({engine,name,lead})=>[
      ...(lead?[{engine,name:name+' · 主 Agent',type:'lead' as const}]:[]),
      {engine,name:name+' · 01',type:'worker'},
      ...(lead?[{engine,name:name+' · 02',type:'worker' as const,spare:true}]:[])
    ])
  }
  hasHub=false
  remote:()=>Array<Agent & {ready:boolean;busy?:boolean;status:string;version:string}>=()=>[]
  get(engine:string){
    return this.agents.find(a=>a.engine===engine)??this.remote().find(a=>a.engine===engine)
  }
  available(engine:string){
    return !engine.startsWith('device-')||this.remote().some(a=>a.engine===engine&&a.ready&&!a.busy)
  }
  remoteLane(engine:string):Lane|undefined{
    const agent=this.get(engine)
    if(agent?.kind==='remote')return {engine,type:'worker',name:agent.name+' · 01'}
  }
  team(input:{lead:string;workers:string[]}){
    if(!this.get(input.lead)?.lead)throw Error('请选择已注册的主 Agent')
    return input.workers.map(id=>{
      const agent=this.get(id)
      if(!agent)throw Error('未注册的执行成员 · '+id)
      const {engine,name,kind,skills,lead,binding}=agent
      return {engine,name,kind,skills,lead,binding}
    })
  }
  async health(includeClaude=false,cli=inspectAll){
    const [states,local]=await Promise.all([cli(includeClaude),Promise.all(this.local.map(async a=>{
      const ready=await available(a,AbortSignal.timeout(2500)).catch(()=>false)
      return {engine:a.engine,installed:true,ready,version:'127.0.0.1:'+a.port,status:ready?'在线':'离线或标识不符'}
    }))])
    const all:Health[]=[...states,...local]
    return this.agents.map(({engine,name,skills,lead,kind})=>({
      installed:false,ready:false,status:'不可用',version:'',...all.find(h=>h.engine===engine),engine,name,skills,lead,kind
    }))
  }
  call:Invoke=async call=>{
    const local=this.local.find(a=>a.engine===call.engine)
    if(local){
      if(!call.skill||!local.skills.includes(call.skill))throw Error('未声明该任务能力')
      try{return await callLocal(local,call)}
      catch(error){
        if(error instanceof TypeError)throw Error(local.name+' 连接失败或响应无效，请检查本机服务和执行记录后重试')
        throw error
      }
    }
    if(this.get(call.engine)?.kind==='cli')return invoke(call)
    throw Error('执行成员未注册')
  }
}
