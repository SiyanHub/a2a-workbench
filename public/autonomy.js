'use strict'
function autonomyForm(agents,button){
  if(!agents)return `<section class="panel stack">
    <div class="row"><h2>自主协作</h2>${button('choose-run','选择 Agent',true)}</div>
    <small>主 Agent 拆分需求，成员并行分析和修改，负责人检查后合并多个文件。</small></section>`
  const leads=agents.filter(a=>a.lead&&a.ready)
  return `<section class="panel stack">
    <div class="row"><h2>发起自主协作</h2>${button('hide-run','收起')}</div>
    ${leads.length?`<textarea id="run-objective" rows="3" maxlength="4000" placeholder="描述要一起修改的内容和验收条件" aria-label="协作需求"></textarea>
    <div class="actions"><label for="run-lead">主 Agent</label>
    <select id="run-lead">${leads.map(a=>`<option value="${esc(a.engine)}">${esc(a.name)}</option>`).join('')}</select>
    <label for="run-limit">每人接单上限</label><input id="run-limit" type="number" min="1" max="30" value="6"></div>
    <div class="run-workers">${agents.filter(a=>a.ready).map(a=>`<label><input type="checkbox" name="run-worker" id="choose-${esc(a.engine)}" value="${esc(a.engine)}">
      ${esc(a.name)} <small>${skillList(a.skills)}</small></label>`).join('')}</div>
    <label><input id="run-transfer" type="checkbox"> 执行失败或请求协助时，允许换人再试一次</label>
    <small>将完整项目、测试及相关成果发送给主 Agent 和所选成员。会使用对应模型额度。接单上限包含返工和转交，不限制拆解、验收或实际费用。</small>
    ${button('start-run','开始自主协作',true)}`:'<p>尚无可用的主 Agent，请检查本机连接。</p>'}</section>`
}

function projectStats(runs){
  if(!runs.length)return ''
  const sum=key=>runs.reduce((n,r)=>n+r[key],0)
  const members=runs.flatMap(r=>r.members)
  const metric=(key,format)=>{
    const known=members.reduce((n,m)=>n+m[key].known,0)
    if(!known)return '未知'
    const value=members.reduce((n,m)=>n+(m[key].value??0),0)
    return format(value)+(members.some(m=>m[key].known<m.replies)?'（部分）':'')
  }
  const reviewed=sum('reviewed'),first=sum('firstPass')
  return `<section class="panel stack" id="run-stats">
    <div class="row"><h2>自主协作统计</h2><small>${runs.filter(r=>r.merged).length} / ${runs.length} 次已合并</small></div>
    <div class="run-totals">
      <div><small>已验收任务</small><b>${sum('accepted')} / ${sum('total')}</b></div>
      <div><small>首次验收通过率</small><b>${reviewed?Math.round(first/reviewed*100)+'%':'待验收'}</b></div>
      <div><small>Token</small><b>${metric('tokens',n=>n.toLocaleString('zh-CN'))}</b></div>
      <div><small>已报费用</small><b>${metric('costUsd',n=>'$'+n.toFixed(4))}</b></div>
    </div>
    <small>含已停止的运行。首次通过 ${first} / ${reviewed} 项已审任务，用量仅统计收到的回复。</small>
  </section>`
}
function runPanel(run,team,button){
  const r=run.review,ready=run.phase==='approval'
  const key=run.failed?'failed':run.paused?'paused':run.phase
  const metric=(m,n,format)=>m.value==null?'未知':format(m.value)+(m.known<n?'（部分）':'')
  const pass=r?.checks.every(c=>c.pass)
  return `<article class="panel stack" data-run="${run.id}">
    <div class="row">${tag(key,phase[key])}<small>${date(run.created)} · 基线 ${run.base.slice(0,8)}</small>
      <button class="link" data-goal="${run.id}">任务看板 ↗</button></div>
    <h3>${esc(run.objective)}</h3>
    <div class="run-summary">已验收 ${run.accepted} / ${run.total}　返工 ${run.returns}　转交 ${run.transfers.length}</div>
    ${run.jobs.map(j=>`<div class="row"><span>${esc(j.title)} <small>${esc(j.by||'')}</small></span>
      <small>${stage[j.state]}${j.revision?' · v'+j.revision:''}</small></div>`).join('')}
    ${run.transfers.map(t=>`<p class="hint">${esc(t.from)} 交接 · ${esc(t.reason)}</p>`).join('')}
    <details id="metrics-${run.id}"><summary>成员用量 · 每人最多接 ${run.limit} 单</summary>
    ${run.members.map(m=>`<div class="row"><b>${esc(m.name)} · ${m.attempts} 单</b>
      <small>${m.replies} 条回复 · Token ${metric(m.tokens,m.replies,String)} · 费用 ${metric(m.costUsd,m.replies,v=>'$'+v.toFixed(4))}</small></div>`).join('')}
    <small>用量按收到的回复统计，含主 Agent 拆解和验收，无法统计未返回的调用。</small></details>
    ${run.errors.map(err=>`<p class="warn">${esc(err)}</p>`).join('')}
    ${run.failed?`<div class="actions">${run.limit<30&&run.phase==='active'?button('extend','每人追加 2 单'):''}${button('retry-run','重试中断项')}</div>`:''}
    ${ready?`<p>待合并 · ${run.paths.map(esc).join('、')}</p>
      ${run.conflicts.map((f,i)=>`<section class="stack">
        <b class="warn">文件冲突 · ${esc(f.path)}</b>
        <details><summary>对照原版和 Agent 提交</summary><small>原版</small><pre>${esc(f.base)}</pre><small>Agent 提交</small><pre>${esc(f.proposed)}</pre></details>
        <details open><summary>团队当前版本</summary><pre>${esc(f.live)}</pre></details>
        <label>整合后的完整文件 · 请核对并保留他人的改动
          <textarea rows="6" data-resolution="${i}" id="resolution-${run.id}-${team.head}-${i}">\n${esc(r?.resolutions[i]?.content??f.live)}</textarea></label>
        <label><input type="checkbox" id="confirmed-${run.id}-${team.head}-${i}" data-confirm="${i}"> 已核对双方修改，采用以上整合内容</label>
      </section>`).join('')}
      <div class="actions">${button('check-run',r?'重新检查':'检查团队差异与测试',!r)}${button('reject-run','拒绝变更')}</div>`:''}
    ${r?`<details id="result-${run.id}" ${ready?'open':''}>
      <summary>${run.merged?'已合并':'团队检查'} · ${r.commit.slice(0,8)}</summary>
      <pre class="diff">${r.diff.split('\n').map(l=>`<span class="${l.startsWith('+')?'plus':l.startsWith('-')?'minus':''}">${esc(l)}</span>`).join('\n')}</pre>
      ${checksPanel(r.checks)}
      ${team.project.tests.length?'':'<small>没有函数用例，未检查业务行为。</small>'}
    </details>`:''}
    ${ready&&pass?button('merge-run','批准合并到团队项目',true):''}
  </article>`
}
