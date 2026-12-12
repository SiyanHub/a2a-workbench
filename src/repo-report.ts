import type { Goal } from './store.ts'
import type { GitProject } from './repo-index.ts'
import type { Patch } from './repo-context.ts'
import { sha } from './protocol.ts'

export function verifiedChecks(patch:Patch){
  if(!patch.staticChecks.length||patch.staticChecks.some(c=>!c.pass))return false
  if(!patch.plan.length)return true
  const last=patch.history.at(-1)
  return last?.state==='passed'&&last.commit===patch.commit&&last.results.length===patch.plan.length&&
    patch.plan.every((s,i)=>s.name===last.results[i].name&&last.results[i].pass&&last.results[i].code===0)
}
function quote(value:string){
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/@/g,'＠')
    .replace(/[\\[\]()\x60*_!#|]/g,c=>'\\'+c)
}
function status(p:Patch){
  if(!p.plan.length)return '仅静态检查，未执行项目脚本'
  const last=p.history.at(-1)
  return p.plan.map(s=>{
    const step=last?.results.find(r=>r.name===s.name)
    return quote(s.name)+' · '+(step?step.pass?'通过':'失败':'未完成')
  }).join('，')+'。'+(verifiedChecks(p)?'本轮通过':'本轮未通过或尚未完成')
}
function changed(p:Patch){
  return p.changes.map(c=>'- '+(!c.before?'新增':!c.after?'删除':'修改')+' '+quote(c.path))
}
export function pullRequest(g:Goal,project:GitProject){
  const p=g.repository!.candidate!
  const title='A2A · '+p.summary.replace(/[\x00-\x1f<>@\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,90)
  const body=['## 修改内容','',quote(p.summary),'',...changed(p),'','## 验证','',
    '- '+status(p),'- 基准提交 '+p.base,'- 候选提交 '+p.commit,
    '- 补丁 SHA-256 '+sha(p.diff),'','由 A2A 工作台生成。请结合实际差异复核。',''].join('\n')
  const details={repo:project.github,base:project.branch,branch:p.branch,commit:p.commit,parent:p.base,title,body}
  return {...details,digest:sha(JSON.stringify(details))}
}

export function reviewReport(g:Goal){
  const run=g.repository!,p=run.candidate!
  const lines=['# Git 变更审查报告','',quote(g.title),'','## 版本与范围','',
    '- 开发分支 '+p.branch,'- 基准提交 '+p.base,'- 候选提交 '+p.commit,
    '- 交付 SHA-256 '+p.digest,'- 补丁 SHA-256 '+sha(p.diff),
    '- 审批状态 '+(run.rollback?'已回滚 · '+run.rollback:run.applied?'已批准合并':run.rejected?'已拒绝':'待确认'),
    '- 检查状态 '+status(p),'',...changed(p),'','## 审查记录','']
  for(const card of g.cards){
    lines.push('### '+quote(card.spec.title),'')
    for(const sub of card.submissions){
      lines.push('- v'+sub.version+' · '+quote(sub.author)+' · '+(sub.audit?.review.decision==='accept'?'通过':'退回'))
      for(const f of sub.audit?.review.findings??[]){
        const citation=sub.audit?.quotes[f.checkId]
        lines.push('  - '+f.checkId+' · '+quote(f.reason)+(citation?'。引用「'+quote(citation)+'」':''))
      }
    }
    lines.push('')
  }
  lines.push('## 检查记录','')
  for(const entry of [...run.previous,p]){
    lines.push('### '+entry.commit.slice(0,12),'')
    for(const c of entry.staticChecks)lines.push('- '+quote(c.label)+' · '+quote(c.detail))
    for(const check of entry.history){
      lines.push('- '+new Date(check.started).toISOString()+' · '+check.state)
      for(const r of check.results)lines.push('  - '+quote(r.name)+' · '+quote(r.detail)+' · '+r.elapsed+' ms')
    }
    lines.push('')
  }
  lines.push('本报告记录自动检查、Agent 意见与本机决定。未执行的测试不计入通过结果。','')
  return lines.join('\n')
}
