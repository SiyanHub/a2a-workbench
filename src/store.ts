import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { ensure,normalize,sha,type Input,type Plan,type Task,type decision } from './protocol.ts'
import { type Engine,type Reply } from './clients.ts'
import { Registry,type Agent,type Lane } from './agents.ts'
import type { Report,Workspace } from './project.ts'
import { proof,usage } from './proof.ts'
import type { GitRun,Lookup,Finding } from './repo-context.ts'
import { pullRequest,reviewReport } from './repo-report.ts'
import { getRepo } from './repo-index.ts'
import type { Automation } from './autonomy.ts'

export type Submission={
  id:string;version:number;author:string;engine:Engine;content:string;sha256:string;at:number
  tests?:Report;inputs:{key:string;id:string;sha256:string}[];audit?:ReturnType<typeof decision>
}
type Card={spec:Task;state:'blocked'|'ready'|'running'|'in_review'|'accepted'|'failed'|'cancelled';submissions:Submission[]}
type Type='plan'|'work'|'review'
type Event={time:number;actor:string;text:string;key?:string}
export type Job={
  lookup?:{request:Lookup;result:Finding[];digest:string}
  handoff?:{from:string;reason:string};receipt?:string
  id:string;kind:Type;key:string;state:'queued'|'running'|'done'|'failed'|'cancelled'
  automatic?:boolean;token?:string;engine?:Engine;requiredEngine?:Engine;owner?:string;until?:number;started?:number;ended?:number;error?:string
  replies:Omit<Reply,'text'>[];target?:string;revision:number
}
export type Goal=Input & {
  repository?:GitRun
  automation?:Automation
  id:string;created:number;updated:number;phase:'planning'|'active'|'approval'|'delivered'|'cancelled';paused:boolean
  workspace?:Workspace;team?:Agent[];plan?:Plan;finalKey?:string;cards:Card[];jobs:Job[];events:Event[]
}
export type Claim={goal:Goal;job:Job;engine:Engine;token:string}
export type { Lane } from './agents.ts'
const ttl=60000
const id=()=> 'g'+randomUUID().replaceAll('-','')
export const current=(c:Card)=>c.submissions.at(-1)
export const card=(g:Goal,key:string)=>g.cards.find(c=>c.spec.key===key)!
export const acceptedInputs=(g:Goal,c:Card)=>c.spec.dependsOn.map(key=>{
  const up=card(g,key),s=current(up)
  ensure(up.state==='accepted' && s?.audit?.review.decision==='accept'&&s.sha256===sha(s.content),'上游未通过或版本不符')
  return {key,id:s.id,sha256:s.sha256,content:s.content}
})
export function log(g:Goal,actor:string,text:string,key?:string){g.events.push({time:Date.now(),actor,text,key})}
export function queue(g:Goal,kind:Type,key='',target?:string){
  const c=card(g,key)
  const revision=c ? c.submissions.length+(kind==='work'?1:0):1
  ensure(!g.jobs.some(j=>j.kind===kind && j.key===key && ['queued','running'].includes(j.state)),'重复作业')
  g.jobs.push({id:id(),kind,key,state:'queued',target,revision,replies:[]})
}
export function unlock(g:Goal){
  for(const c of g.cards){
    if(c.state==='blocked'&&c.spec.dependsOn.every(k=>card(g,k).state==='accepted')){
      c.state='ready'
      queue(g,'work',c.spec.key)
      log(g,'协调服务','已开放领取 · '+c.spec.title,c.spec.key)
    }
  }
}
export function failJob(g:Goal,j:Job,message:string){
  j.state='failed';j.error=message;j.ended=Date.now()
  if(j.key)card(g,j.key).state='failed'
  log(g,j.owner||'协调服务',message,j.key)
}
export function attempts(g:Goal,engine:string){
  return g.jobs.filter(j=>j.kind==='work'&&j.engine===engine).length
}
export const policy=(g:Goal)=>g.repository??g.automation
function eligible(g:Goal,j:Job,a:Agent){
  const limit=policy(g)?.limit
  return a.engine!==j.handoff?.from&&(!j.requiredEngine||j.requiredEngine===a.engine)&&
    (!limit||attempts(g,a.engine)<limit)&&card(g,j.key).spec.skills.every(s=>a.skills.includes(s))
}
export function command(g:Goal,action:string){
  ensure(g.phase==='planning'||g.phase==='active','目标已结束')
  if(action==='pause'||action==='resume'){
    g.paused=action==='pause'
    log(g,'你',g.paused?'暂停领取新任务，在途任务可交差':'继续调度')
  }else if(action==='cancel'){
    g.phase='cancelled';g.paused=false
    for(const j of g.jobs)if(j.state==='queued'||j.state==='running'){j.state='cancelled';j.ended=Date.now()}
    for(const c of g.cards)if(c.state!=='accepted')c.state='cancelled'
    log(g,'你','已停止调度并撤销在途执行权')
  }else if(action==='retry'){
    const jobs=g.jobs.filter(j=>j.state==='failed')
    ensure(jobs.length,'没有等待重试的作业')
    for(const j of jobs){
      j.state='cancelled'
      if(j.key)card(g,j.key).state=j.kind==='review'?'in_review':'ready'
      queue(g,j.kind,j.key,j.target)
      if(j.kind==='work'&&!policy(g)?.transfer)g.jobs.at(-1)!.requiredEngine=j.requiredEngine??j.engine
    }
    g.paused=false
    log(g,'你','重新开放中断的作业，已验收部分保持不变')
  }else throw new Error('不支持该操作')
}

type Row={body:string}
export class Store {
  registry:Registry
  db:DatabaseSync
  root:string
  constructor(dir:string){
    this.registry=new Registry(dir)
    this.root=resolve(dir);mkdirSync(this.root,{recursive:true})
    this.db=new DatabaseSync(join(this.root,'workbench.sqlite'))
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, created INTEGER NOT NULL, live INTEGER NOT NULL, request TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL);')
    this.db.exec("CREATE INDEX IF NOT EXISTS team_runs ON goals(json_extract(body,'$.automation.team'))")
  }
  folder(g:Pick<Goal,'id'>){return join(this.root,'runs',g.id)}
  tx<T>(fn:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE')
    try{const value=fn();this.db.exec('COMMIT');return value}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  get(id:string):Goal{
    const row=this.db.prepare('SELECT body FROM goals WHERE id=?').get(id) as Row|undefined
    ensure(row,'找不到目标')
    return JSON.parse(row.body)
  }
  list(active=false):Goal[]{
    return (this.db.prepare('SELECT body FROM goals '+(active?'WHERE live=1 ':'')+'ORDER BY created '+(active?'ASC':'DESC')).all() as Row[]).map(r=>JSON.parse(r.body))
  }
  save(g:Goal){
    if(policy(g))for(const j of g.jobs){
      if(j.kind==='work'&&j.state==='queued'&&!g.team!.some(a=>eligible(g,j,a)))
        failJob(g,j,'匹配成员的接单上限已用完，请追加次数后重试')
    }
    g.updated=Date.now()
    this.db.prepare('UPDATE goals SET live=?,body=? WHERE id=?').run(Number(g.phase==='active'||g.phase==='planning'),JSON.stringify(g),g.id)
  }
  change(id:string,fn:(g:Goal)=>void){
    return this.tx(()=>{const g=this.get(id);fn(g);this.save(g);return g})
  }
  create(body:Input,request:string=randomUUID(),automation?:Automation,repository?:GitRun){
    ensure(/^[\w-]{8,100}$/.test(request),'请求编号不合法')
    const input=normalize(body)
    const digest=sha(JSON.stringify(repository?{input,repository}:automation?{input,automation}:input))
    return this.tx(()=>{
      const old=this.db.prepare('SELECT digest,body FROM goals WHERE request=?').get(request)
      if(old){ensure(old.digest===digest,'相同请求编号对应不同内容');return JSON.parse(String(old.body)) as Goal}
      const team=this.registry.team(input)
      ensure(input.project||repository||team.some(a=>a.skills.some(k=>k!=='code.edit')),'需要选择支持文字任务的执行成员')
      ensure(!(input.project||repository)||team.some(a=>a.skills.includes('code.edit')),'需要选择至少一个支持 code.edit 的执行成员')
      const g:Goal={...input,team,automation,repository,id:id(),created:Date.now(),updated:Date.now(),phase:'planning',paused:false,cards:[],jobs:[],events:[]}
      log(g,'你','创建目标 · '+g.title)
      queue(g,'plan')
      this.db.prepare('INSERT INTO goals VALUES (?,?,1,?,?,?)').run(g.id,g.created,request,digest,JSON.stringify(g))
      return g
    })
  }
  compatible(g:Goal){
    return (g.team??[]).every(a=>this.registry.get(a.engine)?.binding===a.binding)
  }
  checkBindings(){
    for(const goal of this.list(true)){
      if(this.compatible(goal)||goal.team?.some(a=>a.kind==='remote')&&!this.registry.hasHub)continue
      this.change(goal.id,g=>{
        for(const job of g.jobs)if(job.state==='queued')failJob(g,job,'成员配置已改变，请恢复原配置并重启后重试')
      })
    }
  }
  claim(lane:Lane):Claim|undefined{
    const remote=this.registry.remoteLane(lane.engine)
    const lanes=remote?[remote]:this.registry.lanes
    if(!lanes.some(l=>l.engine===lane.engine&&l.type===lane.type&&l.name===lane.name&&l.spare===lane.spare))return
    return this.tx(()=>{
      if(!this.registry.available(lane.engine))return
      const goals=this.list(true)
      if(goals.some(g=>g.jobs.some(j=>j.state==='running'&&j.owner===lane.name)))return
      for(const goal of goals){
        if(goal.paused||!this.compatible(goal))continue
        if(lane.type==='lead'?goal.lead!==lane.engine:!goal.workers.includes(lane.engine)||(lane.spare&&goal.workers.length>1))continue
        const job=goal.jobs.find(j=>{
          if(j.state!=='queued')return false
          if(lane.type==='lead')return j.kind!=='work'
          if(j.kind!=='work')return false
          const candidates=(goal.team??this.registry.team(goal)).filter(a=>this.registry.available(a.engine)&&eligible(goal,j,a))
          const me=candidates.find(a=>a.engine===lane.engine)
          if(!me)return false
          // Prefer idle, less-used members, then specialists for a matching skill.
          const count=(engine:string)=>attempts(goal,engine)
          return !candidates.some(a=>{
            if(a===me||goals.some(g=>g.jobs.some(x=>x.kind==='work'&&x.state==='running'&&x.engine===a.engine)))return false
            const diff=count(a.engine)-count(me.engine)||a.skills.length-me.skills.length
            return diff<0||(diff===0&&a.kind==='remote'&&me.kind!=='remote')
          })
        })
        if(!job)continue
        const c=card(goal,job.key)
        if(job.kind==='work'){
          ensure(c.state==='ready' && c.submissions.length+1===job.revision,'领取版本不符')
          acceptedInputs(goal,c)
          c.state='running'
        }
        if(job.kind==='review')ensure(c.state==='in_review' && current(c)?.id===job.target,'审核版本不符')
        const token=randomUUID()
        job.state='running';job.owner=lane.name;job.engine=lane.engine;job.token=token
        job.started=Date.now();job.until=Date.now()+ttl
        log(goal,lane.name,job.kind==='plan'?'开始拆解目标':(job.kind==='work'?'自动领取 · ':'开始验收 · ')+c.spec.title+' v'+job.revision,job.key)
        this.save(goal)
        return {goal,job,engine:lane.engine,token}
      }
    })
  }
  owned(claim:Claim,fn:(g:Goal,j:Job)=>void){
    return this.tx(()=>{
      const g=this.get(claim.goal.id),j=g.jobs.find(j=>j.id===claim.job.id)
      if(!j||j.state!=='running'||j.token!==claim.token||!j.until||j.until<=Date.now()||g.phase==='cancelled')return false
      fn(g,j);this.save(g);return true
    })
  }
  renew(claim:Claim){return this.owned(claim,(_g,j)=>{j.until=Date.now()+ttl})}
  finish(claim:Claim,fn:(g:Goal,j:Job)=>void){
    return this.owned(claim,(g,j)=>{
      j.state='done';j.ended=Date.now()
      fn(g,j)
    })
  }
  fail(claim:Claim,why:string,transfer=false,help?:string,metrics?:Omit<Reply,'text'>){
    return this.owned(claim,(g,j)=>{
      if(metrics)j.replies.push(metrics)
      failJob(g,j,why)
      if(!transfer||!policy(g)||j.kind!=='work')return
      j.receipt=sha(why)
      if(!policy(g)?.transfer||g.jobs.some(x=>x.key===j.key&&x.revision===j.revision&&x.handoff)||j.handoff||g.paused||!this.compatible(g))return
      const handoff={from:claim.engine,reason:help||'上一位成员未能完成，请独立处理本任务。'}
      // A lookup continuation belongs to its requester until a handoff is approved.
      if(!g.team!.some(a=>this.registry.available(a.engine)&&eligible(g,{...j,requiredEngine:undefined,handoff},a)))return
      j.state='cancelled'
      card(g,j.key).state='ready'
      queue(g,'work',j.key)
      g.jobs.at(-1)!.handoff=handoff
      log(g,'协调服务','转交其他授权成员 · '+handoff.reason,j.key)
    })
  }
  expire(){
    this.tx(()=>{
      for(const g of this.list(true)){
        const stale=g.jobs.filter(j=>j.state==='running'&&j.until!<=Date.now())
        for(const j of stale)failJob(g,j,'执行权已过期，旧结果已作废。请核对用量后重试。')
        if(stale.length)this.save(g)
      }
    })
  }
  export(g:Goal){
    const dir=this.folder(g);mkdirSync(dir,{recursive:true})
    const write=(name:string,text:string)=>{
      const dst=join(dir,name),temp=dst+'.'+randomUUID()+'.tmp'
      writeFileSync(temp,text,'utf8');renameSync(temp,dst)
    }
    const json=(x:unknown)=>JSON.stringify(x,(key,value)=>key==='token'?undefined:value,2)
    if(g.plan)write('plan.json',json(g.plan))
    for(const c of g.cards)for(const s of c.submissions){
      const prefix='task-'+c.spec.key+'-v'+s.version
      write(prefix+((g.project||g.repository)&&c.spec.key===g.finalKey?'.json':'.md'),s.content)
      if(s.tests)write(prefix+'.tests.json',json(s.tests))
      if(s.audit)write(prefix+'.review.json',json(s.audit.review))
    }
    if(g.phase==='delivered'){
      const result=current(card(g,g.finalKey!))!
      ensure(result.sha256===sha(result.content),'交付文件哈希不符')
      write('delivery.md',g.repository?.candidate?.summary??g.workspace?.candidate?.summary??result.content)
      write('verification.json',json(proof(g)))
      if(g.repository?.candidate){
        const draft=pullRequest(g,getRepo(this,g.repository.id))
        write('review.md',reviewReport(g))
        write('pull-request.md','# '+draft.title+'\n\n'+draft.body)
        write('changes.patch',g.repository.candidate.diff)
      }
    }
    write('record.json',json({...g,usage:usage(g)}))
  }
  close(){this.db.close()}
}
export const lanes=new Registry().lanes
