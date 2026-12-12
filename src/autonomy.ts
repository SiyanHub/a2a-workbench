import { attempts,card,current,log,type Store,type Goal } from './store.ts'
import { changes,passed,testProject,type Project,type Report } from './project.ts'
import { Repository } from './workspace.ts'
import { ensure,sha } from './protocol.ts'
import { usage } from './proof.ts'
import type { Teams } from './teams.ts'

type Snapshot={id:string;head:string;project:Project}
type Resolution={path:string;content:string}
type Integration={head:string;source:string;commit:string;diff:string;checks:Report;resolutions:Resolution[]}
export type Automation={team:string;base:string;limit:number;transfer:boolean;integration?:Integration;merged?:string}

function linked(store:Store,id:string,run:string){
  const goal=store.get(run)
  ensure(goal.automation?.team===id,'项目与运行记录不匹配')
  return goal
}
export function startRun(teams:Teams,id:string,b:any){
  const team=teams.get(id)
  ensure(b.head===team.head,'文件已更新，请刷新后确认发送范围')
  ensure(Number.isInteger(b.limit)&&b.limit>=1&&b.limit<=30&&typeof b.transfer==='boolean','每人接单上限为 1 至 30 次')
  ensure(typeof b.requestId==='string'&&b.requestId.length>=8,'缺少请求编号')
  const title=(team.name+' · '+String(b.objective).trim()).slice(0,80)
  const goal=teams.store.create({objective:b.objective,title,workers:b.workers,lead:b.lead,
    project:team.project,source:''},b.requestId,{team:id,base:team.head,limit:b.limit,transfer:b.transfer})
  teams.hub.loop.refresh(goal.id)
  teams.hub.loop.pump()
  return {id:goal.id}
}
function proposal(team:Snapshot,g:Goal){
  const candidate=g.workspace?.candidate
  ensure(g.phase==='approval'&&candidate&&g.project&&g.finalKey,'尚无待审批的变更')
  const final=current(card(g,g.finalKey))
  ensure(final&&final.id===candidate.submission&&sha(final.content)===candidate.digest&&final.sha256===candidate.digest&&
    final.tests&&passed(final.tests)&&final.audit?.review.decision==='accept','验收结果与候选版本不一致')
  const {next,paths,summary}=changes(g.project,final.content)
  const edits=paths.map(path=>{
    const base=g.project!.files.find(f=>f.path===path)!.content
    const proposed=next.files.find(f=>f.path===path)!.content
    const live=team.project.files.find(f=>f.path===path&&f.editable)
    ensure(live,'可修改范围已变化')
    return {path,base,proposed,live:live.content,conflict:live.content!==base&&live.content!==proposed}
  })
  return {edits,summary,source:candidate.commit}
}

function combined(team:Snapshot,g:Goal,resolutions:Resolution[]){
  const p=proposal(team,g)
  const conflicts=p.edits.filter(f=>f.conflict)
  ensure(Array.isArray(resolutions)&&resolutions.length===conflicts.length&&conflicts.every(f=>
    resolutions.some(r=>r?.path===f.path&&typeof r.content==='string')),'需要逐个确认冲突文件的完整内容')
  const files=p.edits.map(f=>({path:f.path,content:resolutions.find(r=>r.path===f.path)?.content??f.proposed}))
  return changes(team.project,JSON.stringify({summary:p.summary,files})).next
}

export function runs(store:Store,team:Snapshot,owner:boolean){
  const rows=store.db.prepare("SELECT body FROM goals WHERE json_extract(body,'$.automation.team')=? ORDER BY created DESC,rowid DESC").all(team.id)
  return rows.map(row=>{
    const g:Goal=JSON.parse(String(row.body)),a=g.automation!,r=a.integration
    const accepted=g.cards.filter(c=>c.state==='accepted').length
    const summary={id:g.id,phase:g.phase,paused:g.paused,failed:g.jobs.some(j=>j.state==='failed'),accepted,
      total:g.cards.length,merged:a.merged,created:g.created}
    if(!owner)return summary
    const pending=g.phase==='approval'?proposal(team,g):undefined
    return {...summary,objective:g.objective,limit:a.limit,transfer:a.transfer,base:a.base,
      members:usage(g).map(u=>({...u,name:g.team?.find(x=>x.engine===u.engine)?.name??u.engine,attempts:attempts(g,u.engine)})),
      jobs:g.cards.map(c=>({title:c.spec.title,state:c.state,revision:c.submissions.length,
        by:g.jobs.findLast(j=>j.kind==='work'&&j.key===c.spec.key&&j.owner)?.owner})),
      firstPass:g.cards.filter(c=>c.submissions[0]?.audit?.review.decision==='accept').length,
      reviewed:g.cards.filter(c=>c.submissions[0]?.audit).length,
      returns:g.cards.flatMap(c=>c.submissions).filter(s=>s.audit?.review.decision==='return').length,
      transfers:g.jobs.filter(j=>j.handoff).map(j=>j.handoff),
      errors:g.jobs.filter(j=>j.state==='failed').map(j=>j.error),
      source:pending?.source,paths:pending?.edits.map(f=>f.path),conflicts:pending?.edits.filter(f=>f.conflict),
      review:r&&(a.merged||r.head===team.head)?r:undefined}
  })
}

export async function runAction(teams:Teams,id:string,action:string,b:any){
  const store=teams.store
  const g=linked(store,id,b.run)
  if(action==='extend'){
    store.change(g.id,goal=>{
      const a=goal.automation!
      ensure(goal.phase==='active'&&a.limit===b.limit&&a.limit<30,'额度已变动或无法追加')
      a.limit=Math.min(30,a.limit+2)
      log(goal,'你','调整每人接单上限至 '+a.limit+' 次')
    })
  }else if(action==='check-run'){
    const team=teams.get(id)
    ensure(team.head===b.head,'团队主版本已变化，请刷新')
    const resolutions:Resolution[]=b.resolutions
    const next=combined(team,g,resolutions)
    const repo=new Repository(store,team)
    const tree=await repo.tree(next)
    const source=g.workspace!.candidate!.commit
    const commit=await repo.git(['commit-tree',tree,'-p',team.head,'-m','Integrate '+g.id+' from '+source])
    const diff=(await repo.raw(['diff','--no-ext-diff','--no-textconv','--binary',team.head,commit])).toString()
    const checks=await testProject(next)
    store.change(g.id,goal=>{
      ensure(teams.get(id).head===team.head&&goal.phase==='approval'&&goal.workspace?.candidate?.commit===source,'检查期间版本已变动')
      goal.automation!.integration={head:team.head,source,commit,diff,checks,resolutions}
      log(goal,'协调服务','团队副本检查'+(passed(checks)?'通过':'未通过')+' · '+commit.slice(0,8))
    })
  }else{
    ensure(action==='merge-run','操作无效')
    store.change(g.id,goal=>{
      const team=teams.get(id),a=goal.automation!,r=a.integration
      ensure(r&&goal.phase==='approval'&&r.head===team.head&&r.commit===b.commit&&
        r.source===goal.workspace?.candidate?.commit&&passed(r.checks),'版本或测试结果不符，请重新检查')
      team.project=combined(team,goal,r.resolutions)
      new Repository(store,team).move(team.head,r.commit)
      team.head=r.commit;a.merged=r.commit
      teams.save(team)
      goal.phase='delivered'
      log(goal,'你','批准团队合并 · '+r.commit.slice(0,10)+' · 人工处理冲突 '+r.resolutions.length+' 个')
    })
  }
  teams.hub.loop.refresh(g.id)
  return teams.view(teams.get(id))
}
