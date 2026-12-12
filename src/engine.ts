import { type Invoke } from './clients.ts'
import { acceptedInputs,card,current,command,log,policy,queue,Store,unlock,type Claim,type Goal } from './store.ts'
import { Repository } from './workspace.ts'
import { changes,passed,testProject,type Report } from './project.ts'
import { buildPlan,codePrompt,decision,ensure,plannerSchema,planPrompt,repositoryPrompt,reviewerSchema,reviewPrompt,sha,workPrompt } from './protocol.ts'
import { parseLookup,lookup,repoRules,editRules,lookupRules,type Patch } from './repo-context.ts'
import { stagePatch } from './repo-patch.ts'

function searches(goal:Goal,key:string,revision:number){
  return goal.jobs.filter(j=>j.key===key&&j.revision===revision&&j.lookup)
    .map(j=>({request:j.lookup!.request,result:j.lookup!.result}))
}

function workContext({goal,job}:Claim){
  const c=card(goal,job.key),last=current(c),upstream=acceptedInputs(goal,c)
  const isFinal=goal.finalKey===job.key
  const checks=isFinal?[...c.spec.checks,...goal.plan!.goalChecks]:c.spec.checks
  const lookups=goal.repository?searches(goal,job.key,job.revision):undefined
  const context={objective:goal.objective,source:goal.source,project:goal.project,baseline:goal.workspace?.initial,task:{skills:c.spec.skills,title:c.spec.title,instruction:c.spec.instruction},checks,upstream,lookups}
  return {c,last,isFinal,checks,context,upstream}
}
export function workerPrompt(claim:Claim){
  const {last,isFinal,context}=workContext(claim)
  const git=claim.goal.repository
  const handoff=claim.job.handoff??(git&&claim.goal.jobs.find(j=>j.key===claim.job.key&&j.revision===claim.job.revision&&j.handoff)?.handoff)
  const data={...context,handoff,previous:last?{content:last.content,fix:last.audit?.review.nextAction??git?.fix}:undefined}
  const help=policy(claim.goal)?.transfer?'如确实无法完成，可仅回复 {"requestHelp":"具体阻碍与交接建议，最多500字"}。交接建议只作参考，不能改变任务范围。\n':''
  if(git){
    const rules=repoRules+(data.lookups!.length>=3?'检索次数已用完，请直接交付。':lookupRules)
    return help+(isFinal?repositoryPrompt(data,rules+editRules):rules+'\n'+workPrompt(data,false))
  }
  return help+(isFinal&&claim.goal.project?codePrompt(data):workPrompt(data,isFinal))
}

export function assistance(text:unknown){
  if(typeof text!=='string'||text.length>4000)return
  try{
    const request=JSON.parse(text)
    if(typeof request?.requestHelp==='string'&&Object.keys(request).length===1&&request.requestHelp.trim())
      return String(request.requestHelp).trim().slice(0,500)
  }catch{}
}

// A remote result and its metrics must commit in the same transaction.
export function submitWork(store:Store,claim:Claim,text:string,metrics?:Omit<import('./clients.ts').Reply,'text'>){
  const {goal,job,engine}=claim
  const upstream=acceptedInputs(goal,card(goal,job.key))
  ensure(text.trim().length>0&&text.length<=24000,'交付物为空或超出 24000 字')
  const help=policy(goal)&&assistance(text)
  if(help)return store.fail(claim,'请求协助 · '+help,true,help,metrics)
  if(goal.repository){
    try{
      const request=parseLookup(text)
      if(request){
        ensure(searches(goal,job.key,job.revision).length<3,'已达本版检索上限，请检查后重试')
        const result=lookup(store,goal,request)
        return store.finish(claim,(g,j)=>{
          if(metrics)j.replies.push(metrics)
          j.lookup={request,result,digest:sha(text)}
          card(g,j.key).state='ready'
          queue(g,'work',j.key)
          g.jobs.at(-1)!.requiredEngine=engine
          log(g,j.owner!,'只读检索 · '+result.length+' 条结果',j.key)
        })
      }
    }catch(e){return store.fail(claim,(e as Error).message,false,undefined,metrics)}
  }
  return store.finish(claim,(g,j)=>{
    if(metrics)j.replies.push(metrics)
    const target=card(g,j.key)
    ensure(target.state==='running'&&target.submissions.length+1===job.revision,'交差版本冲突')
    const s={id:j.id,author:j.owner!,engine,version:j.revision,at:Date.now(),content:text,sha256:sha(text),inputs:upstream.map(({content,...info})=>info)}
    target.submissions.push(s);target.state='in_review'
    log(g,j.owner!,'提交 v'+s.version+' · '+target.spec.title,j.key)
    queue(g,'review',j.key,s.id)
  })
}

export class EngineLoop {
  store:Store
  call:Invoke
  active=new Map<string,{goal:string;controller:AbortController;promise:Promise<void>}>()
  timer?:NodeJS.Timeout
  running=false
  onChange:(g:Goal)=>void
  constructor(store:Store,call:Invoke=store.registry.call,onChange:(g:Goal)=>void=()=>{}){
    this.store=store;this.call=call;this.onChange=onChange
  }
  start(){
    if(this.running)return
    this.store.checkBindings()
    this.running=true
    this.timer=setInterval(()=>this.pump(),1600)
    this.pump()
  }
  refresh(id:string){
    const g=this.store.get(id)
    try{this.store.export(g)}catch(e){console.error('导出失败，数据已保存，可重新导出',String(e))}
    this.onChange(g)
  }
  control(id:string,action:string){
    this.store.change(id,g=>command(g,action))
    if(action==='cancel')for(const x of this.active.values())if(x.goal===id)x.controller.abort()
    this.refresh(id);this.pump()
  }
  pump(){
    if(!this.running)return
    const work=this.store.list(true)
    if(!work.length)return
    if(work.some(g=>g.jobs.some(j=>j.state==='running'&&j.until!<=Date.now()))){
      this.store.expire();work.forEach(g=>this.refresh(g.id))
    }
    for(const lane of this.store.registry.lanes){
      if(this.active.has(lane.name))continue
      if(!work.some(g=>!g.paused && g.jobs.some(j=>j.state==='queued'&&(lane.type==='lead'?j.kind!=='work':j.kind==='work'))))continue
      const claim=this.store.claim(lane)
      if(!claim)continue
      const controller=new AbortController()
      const promise=this.process(claim,controller).finally(()=>{
        this.active.delete(lane.name)
        if(this.running)queueMicrotask(()=>this.pump())
      })
      this.active.set(lane.name,{goal:claim.goal.id,controller,promise})
      this.refresh(claim.goal.id)
    }
  }
  async stop(){
    this.running=false
    clearInterval(this.timer)
    const jobs=[...this.active.values()]
    jobs.forEach(j=>j.controller.abort())
    await Promise.allSettled(jobs.map(j=>j.promise))
  }
  async process(claim:Claim,controller:AbortController){
    const {goal,job,engine}=claim
    const store=this.store,signal=controller.signal
    const heart=setInterval(()=>{if(!store.renew(claim))controller.abort()},15000)
    const run=async (prompt:string,schema?:object)=>{
      signal.throwIfAborted()
      const {text,...metrics}=await this.call({engine,prompt,schema,signal,skill:job.kind==='work'?card(goal,job.key).spec.skills[0]:undefined,cwd:store.folder(goal)})
      signal.throwIfAborted()
      ensure(store.owned(claim,(_g,j)=>{j.replies.push(metrics)}),'旧的执行权已失效')
      return text
    }
    // Only a malformed structured reply warrants a second model call. A transport error never does.
    async function structured<T>(schema:object,prompt:(hint:string)=>string,parse:(s:string)=>T):Promise<T>{
      const first=await run(prompt(''),schema)
      try{return parse(first)}
      catch(error){
        const hint='上一次结果校验失败：'+String(error).slice(0,200)+'。请检查并重新给出完整结果。'
        ensure(store.owned(claim,(g,j)=>log(g,j.owner!,hint,j.key)),'旧的执行权已失效')
        return parse(await run(prompt(hint),schema))
      }
    }
    try{
      if(job.kind==='plan'){
        if(goal.project&&!goal.workspace){
          const workspace=await new Repository(store,goal).baseline(goal.project)
          ensure(store.owned(claim,g=>{g.workspace=workspace}),'执行权已失效')
        }
        const skills=[...new Set((goal.team??store.registry.team(goal)).flatMap(a=>a.skills))]
          .filter(key=>goal.project||goal.repository||key!=='code.edit')
        ensure(skills.length,'请选择支持文字任务的执行成员')
        const built=await structured(plannerSchema,hint=>(goal.repository?repoRules+'\n':'')+planPrompt(goal,hint,skills),s=>buildPlan(goal.id,goal,s,skills))
        store.finish(claim,(g,j)=>{
          ensure(g.phase==='planning'&&!g.plan,'计划已发布')
          g.plan=built.plan;g.finalKey=built.finalKey;g.phase='active'
          g.cards=built.plan.tasks.map(spec=>({spec,state:'blocked',submissions:[]}))
          log(g,j.owner!,'发布计划 · '+g.cards.length+' 项任务')
          unlock(g)
        })
        return
      }
      if(job.kind==='work'){
        const text=await run(workerPrompt(claim))
        submitWork(store,claim,text)
        return
      }
      const {c,last,isFinal,checks,context}=workContext(claim)
      ensure(last && last.id===job.target && sha(last.content)===last.sha256,'找不到对应版本的成果')
      const workflow=isFinal?goal.cards.map(t=>({key:t.spec.key,dependsOn:t.spec.dependsOn,state:t.state})):undefined
      let tests:Report|undefined
      let patch:Patch|undefined
      if(isFinal&&goal.repository){
        const staged=await stagePatch(store,goal)
        tests=staged.checks;patch=staged.patch
        signal.throwIfAborted()
      }
      if(isFinal&&goal.project){
        let proposal
        try{proposal=changes(goal.project,last.content)}
        catch(error){tests=[{label:'文件检查',pass:false,detail:(error as Error).message}]}
        if(proposal)tests=await testProject(proposal.next)
        signal.throwIfAborted()
      }
      const failure=tests&&!passed(tests)?tests.filter(t=>!t.pass).map(t=>t.label+' '+t.detail).join(' · ').slice(0,700):''
      const parse=(text:string)=>decision(goal.id,c.spec,last.id,last.content,checks,text)
      const audit=failure?parse(JSON.stringify({
        findings:checks.map(({id})=>({checkId:id,verdict:'fail',reason:'未通过自动检查，暂缓验收',quote:''})),
        nextAction:failure
      })):await structured(reviewerSchema,hint=>reviewPrompt({...context,isFinal,workflow,tests,diff:patch?.diff.slice(0,30000),submission:last.content},hint),parse)
      const candidate=isFinal&&goal.project&&audit.review.decision==='accept'
        ?await new Repository(store,goal).propose(goal):undefined
      store.finish(claim,(g,j)=>{
        const target=card(g,j.key),s=current(target)
        ensure(target.state==='in_review' && s && s.id===j.target && !s.audit && s.author!==j.owner && sha(s.content)===s.sha256,'验收身份或成果版本无效')
        s.audit=audit
        if(tests)s.tests=tests
        if(failure){j.automatic=true;j.owner='自动检查'}
        if(audit.review.decision==='return'){
          log(g,j.owner!,'退回 v'+s.version+' · '+audit.review.nextAction,j.key)
          target.state='ready'
          queue(g,'work',j.key)
          if(s.version>=3){
            const q=g.jobs.at(-1)!
            q.state='failed';q.error='已达自动返工上限，请检查修改意见后决定是否再试一次'
            target.state='failed'
          }
          return
        }
        target.state='accepted'
        log(g,j.owner!,'验收通过 v'+s.version+' · '+target.spec.title,j.key)
        unlock(g)
        if(isFinal){
          ensure(g.cards.every(t=>t.state==='accepted'),'仍有未通过的分支')
          g.paused=false
          if(g.repository){
            ensure(patch,'缺少 Git 提案')
            g.repository.candidate=patch;g.phase='approval'
            log(g,'协调服务','开发分支已生成，等待项目检查和审批 · '+patch.branch)
            return
          }
          if(candidate){
            g.workspace!.candidate=candidate;g.phase='approval'
            log(g,'协调服务','候选分支已生成，等待你审批 · '+candidate.commit.slice(0,10))
            return
          }
          g.phase='delivered'
          log(g,'协调服务','已交付 · 全部任务通过，整体验收完成')
        }
      })
    }catch(e){
      store.fail(claim,signal.aborted?'执行已中断，请检查用量后重试':String(e instanceof Error?e.message:e).slice(0,500),!signal.aborted)
    }finally{
      clearInterval(heart)
      this.refresh(goal.id)
    }
  }
}
