import { sha } from './protocol.ts'
import type { Goal } from './store.ts'
import { verifiedChecks } from './repo-report.ts'

// Mechanical consistency checks for the recorded run. No inference or network calls.
export function proof(g:Goal){
  const missing:string[]=[]
  const executed=new Set<string>()
  const jobs=g.jobs.filter(j=>j.state==='done')
  const validCalls=jobs.filter(j=>j.replies.length&&j.replies.at(-1)?.session)
  const plan=jobs.find(j=>j.kind==='plan')
  if(!plan||plan.engine!==g.lead||!g.plan)missing.push('缺少主 Agent 的计划')
  if(validCalls.length!==jobs.filter(j=>!j.automatic).length)missing.push('部分调用未取得会话编号')
  let checked=0
  for(const task of g.cards){
    const last=task.submissions.at(-1)
    const key=task.spec.key
    const work=jobs.find(j=>j.kind==='work'&&j.id===last?.id&&j.key===key)
    const review=jobs.find(j=>j.kind==='review'&&j.key===key&&j.target===last?.id)
    if(!last||!work||!review||task.state!=='accepted'||last.audit?.review.decision!=='accept'){
      missing.push(key+' 未完成提交或验收');continue
    }
    if(last.author!==work.owner||work.engine!==last.engine||!g.workers.includes(last.engine)||review.engine!==g.lead||
       work.owner===review.owner||review.replies.at(-1)?.session===work.replies.at(-1)?.session)
      missing.push(key+' 的人员或会话对应关系异常')
    if(last.sha256!==sha(last.content)||last.id!==last.audit.review.submissionId)missing.push(key+' 成果版本不匹配')
    for(const dep of task.spec.dependsOn){
      const parent=g.cards.find(t=>t.spec.key===dep)?.submissions.at(-1)
      const approved=jobs.find(j=>j.kind==='review'&&j.target===parent?.id)
      if(!parent||!last.inputs.some(x=>x.id===parent.id&&x.sha256===parent.sha256)||!work.started||!approved?.ended||approved.ended>work.started)
        missing.push(key+' 前置成果不一致或尚未通过')
    }
    const checks=[...task.spec.checks,...(key===g.finalKey?g.plan?.goalChecks||[]:[])]
    for(const condition of checks){
      const quote=last.audit.quotes[condition.id]
      if(!quote||!last.content.includes(quote)||!last.audit.review.findings.some(x=>x.checkId===condition.id&&x.verdict==='pass'))
        missing.push(key+' 缺少验收证据 '+condition.id)
      else checked++
    }
    if(g.team&&!g.team.some(a=>a.engine===last.engine&&task.spec.skills.every(k=>a.skills.includes(k))))
      missing.push(key+' 成员缺少任务要求的能力')
    executed.add(last.engine)
  }
  if(g.phase!=='delivered'||!g.cards.length||g.cards.length!==g.plan?.tasks.length)missing.push('尚未完整交付')
  if(g.project){
    const final=g.cards.find(t=>t.spec.key===g.finalKey)?.submissions.at(-1)
    const w=g.workspace
    const a=g.automation
    const approved=a?!!a.merged&&a.merged===a.integration?.commit&&a.integration.source===w?.candidate?.commit&&
      a.integration.checks.length>0&&a.integration.checks.every(t=>t.pass):w?.applied===w?.candidate?.commit
    if(!w?.candidate||!approved||w.candidate.submission!==final?.id||
      w.candidate.digest!==final.sha256||!final.tests?.length||!final.tests.every(t=>t.pass))missing.push('项目提交、审批或测试记录不完整')
  }
  const workersCovered=g.workers.every(w=>executed.has(w))
  if(g.repository){
    const patch=g.repository.candidate,final=g.cards.find(c=>c.spec.key===g.finalKey)?.submissions.at(-1)
    if(!patch||patch.commit!==g.repository.applied||patch.submission!==final?.id||patch.digest!==final.sha256||
      !verifiedChecks(patch))missing.push('仓库提交、项目检查或审批不完整')
  }
  return {projectCommit:g.repository?.applied??g.automation?.merged??g.workspace?.applied,manualResolutions:g.automation?.integration?.resolutions.map(r=>r.path),rolledBackBy:g.repository?.rollback??g.workspace?.rollback,goalId:g.id,lead:g.lead,workers:g.workers,acceptedWorkerEngines:[...executed],
    workersCovered,verified:missing.length===0&&workersCovered,issues:missing,checksWithQuotes:checked,
    tasks:g.cards.length,finishedSteps:jobs.length,recordedSessions:new Set(jobs.flatMap(j=>j.replies.map(r=>r.session)).filter(Boolean)).size,
    elapsedMs:g.updated-g.created,description:'核对当前记录中角色、提交、哈希、依赖、会话与验收引用。该检查不验证外部服务商身份或业务结论。'}
}

// Totals cover recorded responses only. Unknown prices are never treated as free.
export function usage(g:Goal){
  return [...new Set([g.lead,...g.workers])].map(engine=>{
    const jobs=g.jobs.filter(j=>j.engine===engine)
    const replies=jobs.flatMap(j=>j.replies)
    const total=(key:'tokens'|'costUsd')=>{
      const values=replies.map(r=>r[key]).filter((v):v is number=>v!==undefined)
      return {known:values.length,value:values.length?values.reduce((a,b)=>a+b,0):null}
    }
    return {engine,replies:replies.length,elapsedMs:replies.reduce((sum,r)=>sum+r.elapsed,0),
      tokens:total('tokens'),costUsd:total('costUsd'),incomplete:jobs.filter(j=>j.state!=='done').length}
  })
}
