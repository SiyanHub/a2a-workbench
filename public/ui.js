'use strict'
const $=s=>document.querySelector(s)
const icon=name=>`<i data-lucide="${name}" aria-hidden="true"></i>`
const esc=v=>String(v??'').replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]))
const memberName=id=>esc(goal?.team?.find(a=>a.engine===id)?.name??clients.find(a=>a.engine===id)?.name??id)
const skillName=k=>esc(new Map([['text.extract','资料提取'],['text.analyze','分析判断'],['text.compose','撰写合成'],['code.edit','代码修改']]).get(k)??k)
const skillList=skills=>skills.map(skillName).join(' · ')
const pages={board:['columns-3','任务看板'],teams:['users','团队项目'],repos:['git-branch','代码仓库'],files:['folder-open','成果库'],connect:['cable','本机连接'],devices:['monitor-smartphone','设备管理']}
const stage={ready:'待领取',blocked:'等前置',running:'执行中',in_review:'待验收',accepted:'已通过',failed:'需处理',cancelled:'已取消'}
const phase={approval:'待审批',rolledBack:'已回滚',active:'执行中',planning:'拆解中',delivered:'已交付',cancelled:'已取消',paused:'已暂停',failed:'需处理'}
const time=t=>new Date(t).toLocaleTimeString('zh-CN',{hour12:false})
const date=t=>new Date(t).toLocaleDateString('zh-CN',{month:'2-digit',day:'2-digit'})+' '+time(t).slice(0,5)
const duration=t=>t<60000?Math.max(1,Math.round(t/1000))+' 秒':Math.floor(t/60000)+' 分 '+Math.floor(t%60000/1000)+' 秒'
const ticks=()=>lucide.createIcons({attrs:{width:17,height:17,'stroke-width':1.8}})
const logo=engine=>`<span class="avatar ${engine}">${icon(engine==='claude'?'asterisk':'terminal')}</span>`
const state=g=>g.rolledBack||g.repository?.rollback||g.workspace?.rollback?'rolledBack':g.phase==='cancelled'?'cancelled':g.failed||g.jobs?.some(j=>j.state==='failed')?'failed':g.paused?'paused':g.phase
const tag=(key,label)=>`<span class="tag ${key}"><b></b>${esc(label)}</span>`
const download=(id,file,label,cls='button')=>`<a class="${cls}" download href="/api/goals/${id}/download/${file}">${icon('download')}${label}</a>`
const btn=(doit,label,ic,cls='button')=>`<button class="${cls}" data-do="${doit}">${ic?icon(ic):''}${label}</button>`
const empty=(ic,t,sub,act='')=>`<div class="empty"><span class="emptyIcon">${icon(ic)}</span><h2>${t}</h2><p>${sub}</p>${act}</div>`
let repoDemo,selectedRepo,selectedTeam,goal,ids=[],clients=[],token,sample,view='board',tab='overview',selection,version,seq=0,toastTimer,formId
const showToast=text=>{
  $('#toast').textContent=text;$('#toast').hidden=false
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,3600)
}
async function api(path,data){
  const res=await fetch('/api/'+path,data?{method:'POST',headers:{'Content-Type':'application/json','X-A2A-Token':token},body:JSON.stringify(data)}:{})
  const obj=await res.json()
  if(!res.ok)throw Error(obj.error||'操作失败')
  return obj
}
function markdown(text){
  const format=t=>esc(t).replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/\[([a-zA-Z]\d+)\]/g,'<span class="ref">[$1]</span>')
  return text.split(/\r?\n/).map(l=>{
    if(/^#{1,6} /.test(l))return '<h4>'+format(l.replace(/^#+ /,''))+'</h4>'
    if(/^[-*] /.test(l))return '<div class="bullet">'+format(l.slice(2))+'</div>'
    return l?'<div>'+format(l)+'</div>':''
  }).join('')
}
function nav(){
  $('#nav').innerHTML=Object.entries(pages).map(([k,[ic,t]])=>btn(k,t,ic,'navlink '+(view===k?'selected':''))).join('')
  $('#recent').innerHTML=ids.slice(0,18).map(item=>`<button data-goal="${item.id}" class="recent ${view==='board'&&item.id===goal?.id?'chosen':''}">${tag(state(item),'')}<span>${esc(item.title)}</span></button>`).join('')||'<small>还没有目标</small>'
  $('#clients').innerHTML=clients.map(c=>`<button class="person" data-do="connect">${logo(c.engine)}<span>${esc(c.name)}</span><small class="${c.ready?'ok':'warn'}">${esc(c.status)}</small></button>`).join('')||'<small>检测客户端中…</small>'
  $('#location').textContent=pages[view][1]
}
function labelOf(g,c){
  const last=g.jobs.filter(j=>j.kind==='work'&&j.key===c.spec.key&&j.engine).at(-1)
  return last?`<span class="by">${logo(last.engine)}${esc(last.owner)}</span>`:'<small>等待领取</small>'
}
function taskLine(g,c,n){
  const status=c.state,latest=c.submissions.at(-1)
  return `<button class="taskLine" data-key="${c.spec.key}">
    <span class="num ${status}">${status==='accepted'?icon('check'):String(n+1).padStart(2,'0')}</span>
    <span class="taskTitle">${esc(c.spec.title)}${latest?'<small>v'+latest.version+'</small>':''}</span>
    ${labelOf(g,c)}${tag(status,stage[status])}${icon('chevron-right')}</button>`
}
function activity(g,full){
  const events=g.events.slice().reverse()
  return `<div class="flow ${full?'full':''}">${events.slice(0,full?events.length:7).map(e=>{
    const cls=/通过|交付/.test(e.text)?'good':/退回|失败|中断/.test(e.text)?'bad':''
    return `<div class="event ${cls}"><div class="row"><strong>${esc(e.actor)}</strong><time>${time(e.time)}</time></div><div>${esc(e.text)}</div></div>`
  }).join('')}</div>`
}
function overview(g){
  const pass=g.cards.filter(c=>c.state==='accepted').length,final=g.cards.find(c=>c.spec.key===g.finalKey)
  const live=g.jobs.filter(j=>j.state==='running')
  return `<div class="overview">
  <div class="leftcol">
    <section class="panel">
      <div class="row panelhead"><h2>任务进度</h2><span class="mini">已验收 <b>${pass}</b> / ${g.cards.length}</span></div>
      <div class="progress">${g.cards.map(c=>'<span class="'+c.state+'"></span>').join('')}</div>
      ${g.cards.map((c,i)=>taskLine(g,c,i)).join('')||'<div class="waiting">'+icon('workflow')+(g.phase==='cancelled'?'已取消规划':g.paused?'已暂停新的拆解请求':live.length?'主 Agent 正在读取目标，拟定任务和验收条件…':'等待主 Agent 制定计划')+'</div>'}
    </section>
    ${g.phase==='delivered'?`<section class="panel filecard">
      <div class="row panelhead"><h2>${icon('file-text')}交付成果</h2><button class="link" data-key="${g.finalKey}">查看验收${icon('arrow-up-right')}</button></div>
      <div class="document">${markdown(g.repository?.candidate?.summary??g.workspace?.candidate?.summary??final.submissions.at(-1).content)}</div>
      <div class="row finalfoot"><span>delivery.md</span>${btn('copy','复制正文','copy','link')}</div>
    </section>`:`<section class="panel"><div class="row panelhead"><h2>原始资料</h2>${btn('source','查看全部','arrow-up-right','link')}</div><div class="sourceExcerpt">${esc(g.source.slice(0,350))||'本次未附加资料'}</div></section>`}
  </div>
  <section class="panel activity"><div class="row panelhead"><h2>执行动态</h2>${btn('history','全部记录','arrow-right','link')}</div>${activity(g,false)}</section>
  </div>`
}
function kanban(g){
  if(!g.cards.length)return overview(g)
  const cols=[['待处理',['ready','blocked','failed','cancelled']],['执行中',['running']],['待验收',['in_review']],['已通过',['accepted']]]
  return `<div class="kanban">${cols.map(([name,statuses])=>{
    const col=g.cards.filter(c=>statuses.includes(c.state))
    return `<section class="lane"><h3>${tag(statuses[0],name)}<small>${col.length}</small></h3>
      ${col.map(c=>`<button class="ticket" data-key="${c.spec.key}">
      <div class="row"><small>任务 ${g.cards.indexOf(c)+1}</small>${tag(c.state,stage[c.state])}</div>
      <strong>${esc(c.spec.title)}</strong><p>${esc(c.spec.instruction)}</p><small>所需能力 · ${skillList(c.spec.skills)}</small>
      ${c.spec.dependsOn.length?'<small>前置任务 · '+c.spec.dependsOn.map(k=>g.cards.findIndex(p=>p.spec.key===k)+1).join('、')+'</small>':''}
      <div class="row">${labelOf(g,c)}${icon('chevron-right')}</div></button>`).join('')||'<div class="laneempty">暂无任务</div>'}
    </section>`
  }).join('')}</div>`
}
function usagePanel(g){
  const metric=(m,count,format)=>m.value==null?'未提供':format(m.value)+(m.known<count?'（部分）':'')
  return `<section class="panel usage"><div class="row panelhead"><h2>成员用量</h2><small>按已返回的会话累计</small></div>
    <div class="usageGrid">${g.usage.map(a=>`<div class="meter"><h3>${logo(a.engine)} ${memberName(a.engine)}</h3>
      <div class="row"><small>响应 / 累计耗时</small><span>${a.replies} 次 / ${(a.elapsedMs/1000).toFixed(2)} s</span></div>
      <div class="row"><small>Token</small><span>${metric(a.tokens,a.replies,n=>n.toLocaleString())}</span></div>
      <div class="row"><small>费用（USD）</small><span>${metric(a.costUsd,a.replies,n=>Number(n.toPrecision(6)).toString())}</span></div>
      ${a.incomplete?'<small>含 '+a.incomplete+' 项未完成作业，用量可能不完整</small>':''}</div>`).join('')}</div>
    <small>仅统计客户端返回的用量，未提供的费用无法估算。并行调用时间分别累计。</small></section>`
}
function history(g){
  const jobs=g.jobs.filter(j=>j.started)
  const evidence=g.proof?`<div class="row proof ${g.proof.verified?'hint':'warning'}"><span>运行核对 · ${g.proof.acceptedWorkerEngines.map(memberName).join('、')} 实际交差${g.proof.workersCovered?'':'（部分成员未参与最终版本）'} · ${g.proof.recordedSessions} 个会话 · ${g.proof.checksWithQuotes} 条验收引用 ${g.proof.verified?'已核对':'，部分记录需要确认'}</span>${download(g.id,'verification.json','核对报告','link')}</div>`:''
  return evidence+usagePanel(g)+`<div class="overview"><section class="panel">
    <div class="row panelhead"><h2>操作记录</h2>${download(g.id,'record.json','下载记录','link')}</div>${activity(g,true)}</section>
    <section class="panel calls"><div class="panelhead"><h2>执行会话</h2></div>
    ${jobs.map(j=>`<div class="call"><div class="row">${esc(j.owner)}<small>${({plan:'拆解',work:'执行',review:'验收'})[j.kind]}</small></div>
    <div>${esc(g.cards.find(c=>c.spec.key===j.key)?.spec.title||'制定计划')} · v${j.revision}</div>
    ${j.replies.map(r=>`<small>${r.elapsed/1000} s　${esc(r.session?.slice(0,8)||'未提供会话号')}${r.model?' · '+esc(r.model):''}</small>`).join('')||'<small>'+esc(j.error||(j.state==='running'?'正在运行':'已停止'))+'</small>'}</div>`).join('')}
    </section></div>`
}
function source(g){
  return `<section class="panel"><div class="row panelhead"><h2>任务目标</h2>${g.plan?download(g.id,'plan.json','下载计划','link'):''}</div><p class="raw">${esc(g.objective)}</p>
  <h3>参考资料</h3><p class="raw">${esc(g.source||'未附加资料')}</p>
  <h3>整体验收条件</h3>${g.plan?.goalChecks.map(c=>'<p>'+esc(c.criterion)+'</p>').join('')||'等待计划'}</section>`
}
function board(g){
  if(!g)return empty('workflow','从一个目标开始','告诉主 Agent 你想要的成果，执行成员会自动领取拆分后的任务。',btn('new','创建第一个目标','plus','button primary'))
  const pending=g.phase==='approval',done=g.phase==='delivered',terminal=done||pending||g.phase==='cancelled',fail=g.jobs.filter(j=>j.state==='failed')
  const controls=g.repository&&terminal?btn('open-repo',pending?'检查与审批':'查看仓库','git-branch','button primary'):pending?btn('inspect-change','查看变更','git-compare','button primary'):done&&g.project?download(g.id,'project.zip',g.workspace?.rollback?'下载回滚版':'下载项目','button primary'):done?download(g.id,'delivery.md','下载成果','button primary'):terminal?btn('reuse','重新发起','rotate-ccw'):btn(g.paused?'resume':'pause',g.paused?'继续':'暂停',g.paused?'play':'pause')+btn('cancel','停止','square','button quiet')
  return `<div class="headline"><div><div class="titleline"><h1>${esc(g.title)}</h1>${tag(state(g),phase[state(g)])}</div>
    <div class="info"><span>${logo(g.lead)}${memberName(g.lead)} · 主 Agent</span><span>${icon('calendar-days')}${date(g.created)}</span>
    <span>${icon('clock-3')}<span id="elapsed">${duration((terminal?g.updated:Date.now())-g.created)}</span></span></div></div>
    <div class="actions">${controls}</div></div>
    <p class="brief">${esc(g.objective)}</p>
    ${fail.length&&!terminal?'<div class="warning"><div>'+esc([...new Set(fail.map(j=>j.error))].join(' · '))+'</div>'+btn('retry','重试中断项','rotate-ccw')+'</div>':''}
    ${g.paused?'<div class="hint">新任务已暂停领取，正在执行的成员仍可提交。</div>':''}
    ${g.repository?repoSummary(g):g.project?projectPanel(g):''}
    <div class="tabs">${[['overview','概览','layout-dashboard'],['kanban','看板','columns-3'],['history','执行记录','history'],['source','目标与资料','paperclip']].map(([k,t,i])=>btn(k,t,i,tab===k?'tab active':'tab')).join('')}</div>
    ${({overview,kanban,history,source})[tab](g)}`
}
function files(){
  const list=ids.filter(g=>g.phase==='delivered')
  return `<h1>成果库</h1><p class="brief">已通过主 Agent 验收的最终成果保存在本机，可查看对应的任务记录。</p>${list.length?'<section class="panel">'+list.map(g=>`<div class="library"><button data-goal="${g.id}">${icon('file-text')}<span>${esc(g.title)}<small>${date(g.updated)} · ${g.count} 项已验收</small></span></button>${download(g.id,g.project?'project.zip':'delivery.md',g.rolledBack?'回滚版':g.project?'项目 ZIP':'下载','link')}</div>`).join('')+'</section>':empty('folder-open','等待第一份交付','完成目标后可在此下载成果。')}`
}
let fleet,invitation,selectedHost
async function loadDevices(){
  const [snapshot,list]=await Promise.all([api('devices'),api('clients')])
  fleet=snapshot;clients=list
  if(invitation?.expires!==fleet.expires||invitation?.expires<=Date.now())invitation=null
  if(view==='devices')render()
}
function devicePanel(){
  if(!fleet)return '<h1>设备管理</h1><p>正在读取设备状态…</p>'
  const active=fleet.host
  const open=active?btn('disconnect','关闭连接','power'):btn('listen','开启连接','plug','button primary')
  const labels={pending:'待授权',active:'已授权',paused:'已暂停'}
  return `<div class="row"><h1>设备管理</h1>${btn('reload-devices','刷新','refresh-cw')}</div>
    <p class="brief">远程设备主动领取文字或代码任务。主 Agent 在本机拆解和验收，只有手动勾选的设备能收到任务资料。</p>
    <section class="panel deviceBox">
      <div class="row"><h2>${icon('network')}设备连接</h2>${tag(active?'accepted':'blocked',active?'已开启':'已关闭')}</div>
      <div class="row">${active?'<strong>https://'+esc(active)+':'+fleet.port+'</strong>':'<select id="listen-host" aria-label="本机监听地址">'+fleet.addresses.map(h=>'<option '+(h===(selectedHost||'127.0.0.1')?'selected':'')+' value="'+esc(h)+'">'+esc(h)+(h==='127.0.0.1'?' · 仅本机':' · 局域网')+'</option>').join('')+'</select>'}${open}</div>
      <small>默认只允许本机联调。跨电脑使用时选择可信局域网地址，Worker 使用 HTTPS 端口 4738。工作台重启后需要重新开启。</small>
      ${active?`<div class="row">${btn('invite','生成配对码','key-round','button primary')}${fleet.expires>Date.now()?btn('withdraw','作废配对码','x'):''}</div>
        ${invitation?'<div class="hint">配对码仅可使用一次，'+time(invitation.expires)+' 过期。请私下交给设备主人。 '+btn('copy-invite','复制配对码','copy','link')+'</div>':''}
        <p>另一台电脑解压 Worker 包，运行 pair.cmd 并粘贴配对码，核对编号并授权后运行 run.cmd。使用源码也可执行以下两条命令。</p>
        <code>npm run worker -- pair codex 办公电脑</code><code>npm run worker -- run</code>` :''}
    </section>
    <h2>已登记设备 · ${fleet.devices.length}</h2>
    <div class="connect deviceList">${fleet.devices.map(d=>`<section class="panel deviceBox" data-device="${d.id}">
      <div class="row"><h2>${icon('monitor')}${esc(d.name)}</h2>${tag(d.online?'accepted':'blocked',d.online?'在线':'离线')}</div>
      <p>核对编号 <b>${d.id.slice(-6)}</b> · ${esc(d.adapter)} · ${labels[d.state]}</p>
      <p>${skillList(d.skills)}</p>
      <small>负载 ${d.busy?'1 / 1':'0 / 1'} · 最近连接 ${d.seen?date(d.seen):'等待 Worker 启动'}</small>
      <div class="row">${d.state==='pending'?btn('device-approve','核对并授权','check'):d.state==='active'?btn('device-pause','暂停接单','pause'):btn('device-resume','恢复接单','play')}${btn('device-revoke','撤销','unlink','link')}</div>
    </section>`).join('')||'<p class="brief">还没有设备。开启连接后可生成配对码。</p>'}</div>`
}
$('#main').addEventListener('change',e=>{if(e.target.id==='listen-host')selectedHost=e.target.value})
function connections(){
  return `<div class="row"><h1>本机连接</h1>${btn('refresh','刷新状态','refresh-cw')}</div>
  <p class="brief">可使用本机命令行客户端，或在数据目录的 agents.json 注册星瑶和本机 HTTP 成员，重启后生效。远程成员请前往「设备管理」。</p>
  <div class="connect">${clients.filter(c=>c.kind!=='remote').map(c=>{
    const skills='<p class="skillList">'+skillList(c.skills)+'</p>'
    if(c.kind!=='cli')return `<section class="panel"><div class="row"><h2>${logo(c.engine)}${esc(c.name)}</h2>${tag(c.ready?'accepted':'failed',c.status)}</div>
      <p>${esc(c.version)} · 仅执行 · 新建目标时手动选择</p>${skills}
      <div class="hint">${c.kind==='xingyao'?'星瑶纯对话会保存资料并可能引用记忆，请使用独立数据目录。单轮最多 5200 字节。':'本机 HTTP 服务会收到任务资料，请只选择可信的执行端。'}</div></section>`
    const cli=c.engine==='claude'?'claude.cmd auth login':'codex.cmd login'
    return `<section class="panel"><div class="row"><h2>${logo(c.engine)}${esc(c.name)}</h2>${tag(c.ready?'accepted':'failed',c.status)}</div>
      <p>${esc(c.version||'客户端版本未检测')}</p>${skills}
      ${c.status==='未启用'?'<p>Claude Code 默认关闭。启用后才会检查此客户端的登录状态。</p>'+btn('enable-claude','启用并检查登录','plug'):c.ready?'<div class="hint">可以担任主 Agent 或执行成员。实际可用性取决于账号额度与网络。</div>':c.installed?'<p>在本机 PowerShell 中运行，完成登录后刷新状态。</p><div class="cmd"><code>'+cli+'</code><button class="icon" data-copy="'+cli+'" aria-label="复制登录命令">'+icon('copy')+'</button></div>':'<p>安装客户端后重新检测。</p>'}
      </section>`
  }).join('')}</div><section class="panel limits"><h2>运行范围</h2>
  <p>支持文字、小型项目与本机 Git 仓库，按依赖领取、测试、验收与定向返工。内置客户端禁用工具。扩展成员的权限和数据保留策略由对应服务管理。</p>
  <p>目标、资料和相关成果会提交至所选客户端的模型服务并使用对应额度。记录存放在本机项目的 .local 目录。请仅提交允许这些服务处理的资料。</p></section>`
}
function render(){
  nav()
  if(view==='repos'){
    if(!$('#repo-root')){
      $('#main').innerHTML='<div id="repo-root"></div>'
      repoPage($('#repo-root'),repoDemo?{id:goal.repository.id,goal:goal.id}:selectedRepo)
      selectedRepo=undefined
    }
    ticks();return
  }
  if(view==='teams'){
    if(!$('#team-root')){
      $('#main').innerHTML='<div id="team-root"></div>'
      teamPage($('#team-root'),api,()=>token,selectedTeam)
      selectedTeam=undefined
    }
    ticks();return
  }
  $('#main').innerHTML=view==='board'?board(goal):view==='files'?files():view==='devices'?devicePanel():connections()
  if($('#drawer').open)detail()
  ticks()
}

function detail(){
  const c=goal?.cards.find(x=>x.spec.key===selection)
  if(!c){$('#drawer').close();return}
  const s=c.submissions[version??c.submissions.length-1]
  const checks=[...c.spec.checks,...(goal.finalKey===c.spec.key?goal.plan.goalChecks:[])]
  const deps=c.spec.dependsOn.map(k=>goal.cards.find(t=>t.spec.key===k))
  $('#drawer').innerHTML=`<div class="row"><div class="row">${tag(c.state,stage[c.state])}${labelOf(goal,c)}</div><button data-do="close" class="icon" aria-label="关闭详情">${icon('x')}</button></div>
    <h2>${esc(c.spec.title)}</h2><small>所需能力 · ${skillList(c.spec.skills)}</small><p>${esc(c.spec.instruction)}</p>
    ${deps.length?'<h3>前置任务</h3>'+deps.map(t=>`<button class="link dep" data-key="${t.spec.key}">${esc(t.spec.title)} ${esc(s?.inputs?.find(i=>i.key===t.spec.key)?.id?' · 已引用':' · '+stage[t.state])} ${icon('arrow-up-right')}</button>`).join(''):''}
    <div class="row"><h3>提交成果</h3><span class="actions">${c.submissions.map((x,i)=>`<button class="ver ${s===x?'sel':''}" data-ver="${i}">v${x.version}</button>`).join('')}</span></div>
    ${s?`<div class="paper document">${markdown(s.content)}</div><small>${esc(s.author)} · ${date(s.at)} · SHA-256 ${s.sha256.slice(0,12)}…</small>`:'<p>等待本次提交。</p>'}
    ${s?.tests?checksPanel(s.tests):''}
    <div class="row"><h3>${s?.audit?'主 Agent 验收':'验收条件'}</h3>${s?.audit?tag(s.audit.review.decision==='accept'?'accepted':'failed',s.audit.review.decision==='accept'?'通过':'退回'):''}</div>
    ${checks.map(check=>{
      const f=s?.audit?.review.findings.find(f=>f.checkId===check.id)
      return `<div class="criterion ${f?.verdict||''}">${icon(!f?'circle':f.verdict==='pass'?'circle-check':'circle-x')}<div><strong>${esc(check.criterion)}</strong>
      ${f?'<p>'+esc(f.reason)+'</p>':''}${s?.audit?.quotes[check.id]?'<blockquote>'+esc(s.audit.quotes[check.id])+'</blockquote>':''}</div></div>`
    }).join('')}${s?.audit?.review.nextAction?'<p class="warning">'+esc(s.audit.review.nextAction)+'</p>':''}`
  ticks()
}
async function update(id=goal?.id){
  const n=++seq
  const list=await api('goals')
  const selected=list.find(g=>g.id===id)||list[0]
  const item=selected?await api('goals/'+selected.id):null
  if(n!==seq)return
  ids=list;goal=item;render()
}
async function refresh(fresh){
  clients=await api('clients'+(fresh?'?refresh=1':''))
  render()
}
function fill(data){
  $('#name').value=data.title;$('#objective').value=data.objective;$('#source').value=data.source
}
async function create(reuse){
  clients=await api('clients')
  $('#goal-form').reset()
  projectForm(reuse?goal?.project:null)
  formId=crypto.randomUUID()
  $('#form-error').textContent=''
  $('#lead').innerHTML=clients.filter(c=>c.lead).map(c=>`<option value="${c.engine}" ${c.ready?'':'disabled'}>${esc(c.name)}${c.ready?'':' · '+esc(c.status)}</option>`).join('')
  $('#workers').innerHTML=clients.map(c=>`<label title="${esc(c.status)}"><input type="checkbox" name="member" value="${c.engine}" ${c.ready?(c.kind==='cli'?'checked':''):'disabled'}>${c.kind==='remote'?'远程 · ':''}${esc(c.name)}${c.kind==='cli'?'':' · '+skillList(c.skills)}</label>`).join('')
  const ready=clients.filter(c=>c.ready&&c.lead)
  if(ready.length)$('#lead').value=ready[0].engine
  $('#submit').disabled=!ready.length
  $('#notice').textContent=(!ready.length?'请先到「本机连接」完成登录。':ready.length===1?'当前仅 '+ready[0].name+' 已登录，会用独立会话执行。':'')+' 任务资料会提交给所选模型服务，使用其现有额度。每项最多自动返工 2 次。'
  if(clients.some(c=>c.kind==='http'||c.kind==='xingyao'))$('#notice').textContent+=' 勾选本机扩展将发送完整资料。星瑶可能保存和引用记忆，请使用专用实例。'
  if(clients.some(c=>c.kind==='remote'))$('#notice').textContent+=' 勾选远程设备将发送完整资料、相关上游成果和返工意见，并使用设备端额度。'
  if(reuse&&goal)fill(goal)
  $('#compose').showModal()
}
$('#goal-form').addEventListener('submit',async e=>{
  e.preventDefault()
  const workers=Array.from(document.querySelectorAll('[name=member]:checked'),el=>el.value)
  if(!workers.length){$('#form-error').textContent='请至少选择一个执行成员';return}
  $('#submit').disabled=true
  try{
    const result=await api('goals',{requestId:formId,title:$('#name').value,objective:$('#objective').value,source:$('#source').value,project:projectPayload(),lead:$('#lead').value,workers})
    $('#compose').close();tab='kanban';view='board';await update(result.id)
  }catch(err){$('#form-error').textContent=err.message}
  finally{$('#submit').disabled=false}
})
$('#file').addEventListener('change',async e=>{
  const f=e.target.files[0]
  if(!f)return
  if(f.size>100000||!/\.(txt|md|csv|json)$/i.test(f.name)){$('#form-error').textContent='请选择小于 100 KB 的 UTF-8 文本';return}
  const text=await f.text()
  if(text.length>24000){$('#form-error').textContent='资料超过 24000 字，请先精简。';return}
  $('#source').value=text;$('#form-error').textContent=''
})
document.addEventListener('click',async e=>{
  const target=e.target.closest('[data-do],[data-key],[data-ver],[data-goal],[data-copy]')
  if(!target)return
  const {do:a,key,ver,goal:id,copy}=target.dataset
  try{
    if(a==='menu'){document.body.classList.add('menu');return}
    document.body.classList.remove('menu')
    if(id){view='board';tab='overview';await update(id);window.scrollTo(0,0);return}
    if(key){selection=key;version=undefined;detail();if(!$('#drawer').open)$('#drawer').showModal();$('#drawer').scrollTop=0;return}
    if(ver!==undefined){version=Number(ver);detail();return}
    if(a==='close'){target.closest('dialog').close();return}
    if(a==='new'||a==='reuse'){await create(a==='reuse');return}
    if(a==='example'){projectForm();fill(sample);return}
    if(a==='repair-example'){repairExample();return}
    if(a==='pick-files'){$('#project-files').click();return}
    if(a==='inspect-change'){$('#project-panel').scrollIntoView({block:'start'});return}
    if(['approve','reject','rollback'].includes(a)){await decideChange(a,target);return}
    if(a==='import'){$('#file').click();return}
    if(a==='copy'||copy){await navigator.clipboard.writeText(copy||goal.repository?.candidate?.summary||goal.workspace?.candidate?.summary||goal.cards.find(c=>c.spec.key===goal.finalKey).submissions.at(-1).content);showToast('已复制');return}
    if(a==='enable-claude'){
      target.disabled=true
      try{clients=await api('clients/enable-claude',{});render()}finally{target.disabled=false}
      return
    }
    if(a==='refresh'){
      target.disabled=true
      try{await refresh(true);showToast('连接状态已更新')}finally{target.disabled=false}
      return
    }
    if(a==='devices'||a==='reload-devices'){view='devices';await loadDevices();return}
    if(a==='copy-invite'){
      if(!invitation||invitation.expires<=Date.now())throw Error('配对码已失效')
      await navigator.clipboard.writeText(invitation.code);showToast('已复制一次性配对码');return
    }
    if(['listen','disconnect','invite','withdraw'].includes(a)||a?.startsWith('device-')){
      const action=({listen:'open',disconnect:'close'})[a]||a.replace('device-','')
      const host=$('#listen-host')?.value,id=target.closest('[data-device]')?.dataset.device
      if(action==='open'&&host!=='127.0.0.1'&&!confirm('允许局域网设备连接 '+host+':4738？请只在可信网络开启。'))return
      if(action==='close'&&!confirm('关闭设备连接？在途任务可能过期，已产生的用量不会撤销。'))return
      if(action==='approve'&&!confirm('确认设备端显示编号 '+id.slice(-6)+'，并允许它参与今后手动选择的目标？'))return
      if(action==='revoke'&&!confirm('撤销设备授权？相关未完成目标会暂停，需停止后重新发起。'))return
      target.disabled=true
      try{
        const result=await api('devices/'+action,{host,id})
        invitation=action==='invite'?result:invitation
        await loadDevices()
      }finally{target.disabled=false}
      return
    }
    if(a==='open-repo'){selectedRepo={id:goal.repository.id,goal:goal.id};view='repos';render();window.scrollTo(0,0);return}
    if(a==='team-approval'){selectedTeam=goal.automation.team;view='teams';render();window.scrollTo(0,0);return}
    if(a in pages){view=a;render();window.scrollTo(0,0);return}
    if(['overview','history','source','kanban'].includes(a)){tab=a;render();return}
    if(['retry','pause','resume','cancel'].includes(a)){
      if(a==='cancel'&&!confirm('停止当前目标？正在执行的调用可能已经产生用量。'))return
      if(a==='retry'&&!confirm('重新执行中断的步骤？可能再次使用模型额度。'))return
      target.disabled=true
      try{await api('goals/'+goal.id+'/'+a,{});await update()}finally{target.disabled=false}
    }
  }catch(err){showToast(err.message)}
})
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.classList.remove('menu')})
async function init(){
  ;({token,sample,repoDemo}=await api('init'))
  if(repoDemo){
    document.body.classList.add('repo-demo')
    document.title='离线仓库演练 · A2A 工作台'
    $('#bar [data-do=new]').replaceWith(Object.assign(document.createElement('span'),{className:'tag approval',textContent:'离线演练'}))
    view='repos'
  }
  await update()
  refresh(false).catch(e=>showToast(e.message))
  setInterval(()=>{if(view==='devices'&&fleet?.host&&!document.hidden)loadDevices().catch(e=>showToast(e.message))},5000)
  const stream=new EventSource('/api/events')
  stream.onopen=()=>{$('#live').textContent='实时同步';$('#live').className='online'}
  stream.onerror=()=>{$('#live').textContent='重新连接中';$('#live').className='warn'}
  let timer
  stream.onmessage=()=>{clearTimeout(timer);timer=setTimeout(()=>update().catch(e=>showToast(e.message)),100)}
  setInterval(()=>{if($('#elapsed')&&goal&&['planning','active'].includes(goal.phase))$('#elapsed').textContent=duration(Date.now()-goal.created)},1000)
}
init().catch(err=>{showToast(err.message);$('#main').textContent='无法连接本地服务，请检查启动状态。'})
