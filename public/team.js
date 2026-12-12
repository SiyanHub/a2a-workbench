'use strict'
function teamPage(root,api,getToken,selectedTeam){
  const owner=!!api
  let agents,requestId
  const $=s=>root.querySelector(s)
  const esc=v=>String(v??'').replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]))
  const button=(key,text,primary=false)=>`<button type="button" class="button${primary?' primary':''}" data-team="${key}">${text}</button>`
  const options=(items,chosen)=>items.map(([id,name])=>`<option value="${esc(id)}" ${chosen===id?'selected':''}>${esc(name)}</option>`).join('')
  let code='',token='',id='',list=[],team,invite,auto=false,pending=false,files=[]
  const state={open:'待领取',working:'进行中',assigned:'待设备领取',submitted:'待审批',merged:'已合并',failed:'需处理'}
  if(!owner){
    code=location.hash.slice(1)
    history.replaceState(null,'',location.pathname)
    if(code)sessionStorage.removeItem('team-token')
    token=sessionStorage.getItem('team-token')||''
  }
  root.innerHTML='<div id="team-feedback" role="status"></div><div id="team-content">正在连接项目…</div>'
  const feedback=text=>{$('#team-feedback').textContent=text}
  async function request(action,data={}){
    if(owner&&action!=='download')return api('teams/'+id+'/'+action,data)
    const headers={'Content-Type':'application/json'}
    if(owner)headers['X-A2A-Token']=getToken()
    else if(token)headers.Authorization='Bearer '+token
    const response=await fetch(owner?'/api/teams/'+id+'/download':'/team/'+action,
      {method:'POST',headers,body:JSON.stringify(data)})
    if(!owner&&response.status===401){
      sessionStorage.removeItem('team-token')
      token='';team=null;auto=false;render()
    }
    if(!response.ok){
      if(action==='auto'&&response.status===400){auto=false;return request('view')}
      throw Error((await response.json()).error||'操作失败')
    }
    return action==='download'?response.blob():response.json()
  }
  function startPanel(){
    return `<section class="panel stack">
      <h2>创建团队项目</h2>
      <small>成员可查看全部文件、测试、提交和讨论。请先移除敏感资料。原目录不会被改动。</small>
      <input id="team-name" aria-label="项目名称" maxlength="64" placeholder="项目名称">
      <div class="row"><label for="team-files">导入 UTF-8 文件</label>${button('sample','试用双文件示例')}</div>
      <input type="file" id="team-files" multiple accept=".ts,.js,.json,.html,.md,.txt,.css">
      <small>最多 12 个文件，合计 16000 字符。勾选允许提交修改的文件。</small>
      <div id="team-sources"></div>
      <label for="team-tests">同步函数用例 · 可选</label>
      <textarea id="team-tests" rows="3" placeholder="JSON 数组"></textarea>
      <div class="actions">${button('create','创建副本',true)}${list.length?button('back','返回'):''}</div>
    </section>`
  }
  function sources(){
    $('#team-sources').innerHTML=files.map((f,i)=>`<details><summary><input type="checkbox" aria-label="可改 ${esc(f.path)}" data-file="${i}" ${f.editable?'checked':''}> ${esc(f.path)} · ${f.content.length} 字符</summary><pre>${esc(f.content)}</pre></details>`).join('')
  }
  function people(){
    return `<section class="panel stack">
      <h2>项目成员 · ${team.members.length}</h2>
      ${team.members.map(m=>`<div class="row" data-person="${m.id}"><div>${esc(m.name)} ${m.id===team.me?'（我）':''}<small> · ${m.id.slice(0,6)} · ${m.role==='viewer'?'访客':'协作者'}</small></div>
        ${owner?'<div class="actions">'+button('role',m.role==='viewer'?'允许协作':'改为只读')+button('remove','移除')+'</div>':''}</div>`).join('')||'<small>暂无成员加入</small>'}
      ${owner?`<small>请先在「设备管理」开启连接。每次邀请限一人，有效期五分钟。</small>
        <div class="actions">${button('editor','邀请协作者',true)}${button('viewer','邀请只读访客')}${team.expires?button('withdraw','作废链接'):''}</div>
        ${invite&&team.expires===invite.expires?`<div class="ticket stack">
          <b>${invite.role==='viewer'?'只读访客':'协作者'} · ${new Date(team.expires).toLocaleTimeString()} 到期</b>
          <small>链接请私发。另行核对证书 SHA-256 指纹。127.0.0.1 仅本机可用。</small>
          <code>${esc(invite.fingerprint)}</code>
          <input id="team-url" aria-label="邀请链接" readonly value="${esc(invite.url)}">${button('copy','复制链接')}</div>`:''}
        <h2>设备 Agent</h2>
        ${team.agents.map(a=>`<div>${esc(a.name)} · ${esc(a.status)}<br><small>${esc(a.skills.join(' · '))}</small></div>`).join('')||'<small>在设备管理配对 Worker，授权后可指定在线设备接单。</small>'}`:''}
      </section>`
  }
  function discussion(task){
    const lines=team.messages.filter(m=>m.task===task)
    return `<details id="thread-${task||'all'}" ${task?'':'open'}><summary>${task?'任务讨论':'项目讨论'} · ${lines.length}</summary>
      <div class="thread">${lines.map(m=>`<p><small>${esc(m.author)} · ${new Date(m.at).toLocaleString()}</small><br>${esc(m.text)}</p>`).join('')}</div>
      ${canEdit()?`<div class="actions"><input id="message-${task||'all'}" maxlength="800" aria-label="留言" placeholder="写下进展或问题">${button('message','发送')}</div>`:''}
    </details>`
  }
  function canEdit(){return owner||team.members.some(p=>p.id===team.me&&p.role==='editor')}
  function agentOptions(){
    return options(team.agents.filter(a=>a.ready&&a.skills.includes('code.edit')).map(a=>[a.engine,a.name]))
  }
  function taskCard(t){
    const editing=t.state==='working'&&t.actor===team.me&&canEdit()&&!owner
    const review=t.review,valid=review&&review.head===team.head
    const show=review&&(valid||t.state==='merged')
    return `<article class="panel stack" data-task="${t.id}">
      <div class="row"><b>${esc(t.path)}</b><span class="tag ${t.state==='merged'?'accepted':t.conflict?'failed':'active'}">${t.conflict?'文件冲突':t.expired?'设备超时':state[t.state]}</span></div>
      <p>${esc(t.title)}</p>
      ${t.actor?`<small>执行者 · ${esc(t.name)} · ${t.actor.slice(0,6)==='device'?t.actor.slice(-6):t.actor.slice(0,6)}</small>`:''}
      ${t.conflict?'<p class="warn">同一文件已有新版，请保留修改后重新领取并手动整合。</p>':''}
      ${t.previous!==undefined?`<details><summary>上次退回的内容</summary><pre>${esc(t.previous)}</pre></details>`:''}
      ${t.summary?`<p>${esc(t.summary)}</p>`:''}
      ${t.content!==undefined?`<details><summary>查看提交全文</summary><pre>${esc(t.content)}</pre></details>`:''}
      ${show?`<details id="review-${t.id}" ${t.state==='merged'?'':'open'}><summary>${t.state==='merged'?'合并记录':'检查结果'} · ${review.commit.slice(0,8)}</summary>
        <pre class="diff">${review.diff.split('\n').map(l=>`<span class="${l.startsWith('+')?'plus':l.startsWith('-')?'minus':''}">${esc(l)}</span>`).join('\n')}</pre>
        ${review.checks.map(c=>`<p class="${c.pass?'ok':'warn'}">${c.pass?'✓':'×'} ${esc(c.label)} · ${esc(c.detail)}</p>`).join('')}
        ${team.project.tests.length?'':'<small>未添加函数用例，请人工核对业务逻辑。</small>'}</details>`:''}
      ${editing?`<textarea rows="8" spellcheck="false" id="edit-${t.version}" aria-label="修改全文">${esc(team.project.files.find(f=>f.path===t.path).content)}</textarea>
        <input id="summary-${t.version}" maxlength="300" aria-label="修改说明" placeholder="请简述改动">
        <div class="actions">${t.conflict?'':button('submit','提交审批',true)}${button('release','释放任务')}</div>`:''}
      ${!owner&&canEdit()&&t.state==='open'?button('claim','领取任务',true):''}
      ${owner&&(t.state==='open'||t.state==='failed'||t.expired)&&agentOptions()?`<div class='actions'><select id='assign-${t.id}' aria-label='指定设备'>${agentOptions()}</select>${button('assign','交给设备')}</div>`:''}
      ${owner&&!['open','merged'].includes(t.state)?`<div class="actions">
        ${t.state==='submitted'&&!t.conflict?(valid?(review.checks.every(c=>c.pass)?button('merge','批准合并',true):button('check','再次检查')):button('check','检查差异和测试',true)):''}
        ${button('reopen','退回任务池')}</div>`:''}
      ${discussion(t.id)}
    </article>`
  }
  function render(keep=false){
    const fields=new Map(),open=[]
    if(keep){
      for(const el of root.querySelectorAll('textarea,input:not([readonly]),select'))if(el.id)fields.set(el.id,el.type==='checkbox'?el.checked:el.value)
      for(const el of root.querySelectorAll('details[open]'))if(el.id)open.push(el.id)
    }
    const content=$('#team-content')
    if(!owner&&!team){
      content.innerHTML=`<section class="panel stack"><h1>加入团队项目</h1>
      ${code?'<p>请先与负责人核对证书指纹，再输入成员名。关闭标签页后需重新邀请。</p><input id="join-name" maxlength="24" placeholder="成员名">'+button('join','接受邀请',true):'<p>请向负责人索取新邀请链接。</p>'}</section>`
      return
    }
    if(!team){content.innerHTML=startPanel();return}
    const paths=team.project.files.filter(f=>f.editable).map(f=>[f.path,f.path])
    content.innerHTML=`<div class="row">
      ${owner?`<select id="team-select" aria-label="切换项目">${options(list.map(p=>[p.id,p.name]),id)}</select>${button('new','新建项目')}`:'<b>A2A · 成员空间</b>'}
      ${button('refresh','刷新')}</div>
      <div class="row"><h1>${esc(team.name)}</h1>${button('download','下载当前 ZIP')}</div>
      <div class="team-grid"><div class="stack">
      ${owner?autonomyForm(agents,button)+projectStats(team.runs)+team.runs.map(r=>runPanel(r,team,button)).join(''):
        team.runs.map(r=>`<section class="panel stack"><b>自主协作 · ${r.merged?'已合并':r.phase==='cancelled'?'已停止':r.failed?'需处理':r.phase==='approval'?'待审批':r.paused?'已暂停':'进行中'}</b>
          <small>${new Date(r.created).toLocaleString()} · 已验收 ${r.accepted} / ${r.total}</small></section>`).join('')}
      ${owner?`<section class="panel stack">
        <h2>发布任务</h2>
        <textarea rows="2" maxlength="800" id="task-title" aria-label="任务要求" placeholder="描述这次修改的目标与验收条件"></textarea>
        <div class="actions"><select aria-label="任务文件" id="task-path">${options(paths)}</select>
        <select aria-label="执行者" id="task-agent"><option value="">成员自由领取</option>${agentOptions()}</select>${button('publish','发布任务',true)}</div>
        <small>每个任务限改一个文件。指定设备会发送任务说明、该文件与对应测试，可能使用模型额度。</small>
      </section>`:canEdit()?`<section class="panel stack"><div class="row"><b>${auto?'自动接单中':'手动接单'}</b>${button('toggle',auto?'切换手动':'开启自动接单')}</div><small>页面打开且可见时，空闲会自动领取一项。需自行编辑和提交。</small></section>`:'<small>只读访客 · 可以查看任务和下载成果</small>'}
      <h2>任务池 · ${team.tasks.filter(t=>t.state==='merged').length} / ${team.tasks.length} 已合并</h2>
      ${team.tasks.map(taskCard).join('')||'<section class="panel muted">还没有任务</section>'}
      </div><div class="stack">
      <section class="panel stack"><h2>共享文件 · ${team.head.slice(0,8)}</h2>
      ${team.project.files.map((f,i)=>`<details id="source-${i}"><summary>${esc(f.path)} · ${f.editable?'可改':'只读'}</summary><pre>${esc(f.content)}</pre></details>`).join('')}
      <details id="cases"><summary>函数用例 · ${team.project.tests.length}</summary><pre>${esc(JSON.stringify(team.project.tests,null,2))}</pre></details></section>
      <section class="panel">${discussion()}</section>${people()}</div></div>`
    for(const [key,value] of fields){
      const el=$('#'+CSS.escape(key))
      if(el?.type==='checkbox'){el.checked=value;continue}
      if(el&&key!=='team-select'&&(el.tagName!=='SELECT'||[...el.options].some(o=>o.value===value)))el.value=value
    }
    for(const key of open)if($('#'+key))$('#'+key).open=true
    for(const el of root.querySelectorAll('.thread'))el.scrollTop=el.scrollHeight
  }
  async function refresh(keep=true,background=false){
    const next=await request(auto?'auto':'view')
    if(background&&(root.contains(document.activeElement)&&document.activeElement.matches('input,textarea,select')||JSON.stringify(team)===JSON.stringify(next)))return
    team=next
    if(!canEdit())auto=false
    render(keep)
  }
  async function load(selected){
    const projects=await api('teams')
    const next=selected||projects[0]?.id
    const snapshot=next?await api('teams/'+next+'/view',{}):null
    list=projects;id=next;team=snapshot
    files=[];invite=null;agents=null
    render()
  }
  async function run(fn,background=false){
    if(pending){
      if(!background)feedback('正在同步，请稍后再试')
      return
    }
    pending=true
    if(!background)feedback('')
    try{await fn()}catch(e){feedback(e.message)}
    finally{pending=false}
  }
  root.onchange=e=>{
    const el=e.target
    if(el.id==='team-select'){
      const selected=el.value
      el.value=id
      run(()=>load(selected))
    }
    if(el.id==='team-files')run(async()=>{
      files=[];sources()
      files=await readSources([...el.files]);sources()
    })
    if(el.dataset.file!==undefined)files[el.dataset.file].editable=el.checked
  }
  async function automate(action,el){
    if(action==='choose-run'){
      agents=await api('clients?refresh=1')
      requestId=crypto.randomUUID()
      render(true);return
    }
    if(action==='hide-run'){agents=null;render(true);return}
    if(action==='start-run'){
      const workers=[...root.querySelectorAll('[name=run-worker]:checked')].map(x=>x.value)
      const objective=$('#run-objective').value.trim(),lead=$('#run-lead').value
      if(!objective||!workers.length)throw Error('请写明需求并选择执行成员')
      if(!workers.some(w=>agents.find(a=>a.engine===w)?.skills.includes('code.edit')))throw Error('至少选择一名能修改代码的成员')
      const transfer=$('#run-transfer').checked,limit=Number($('#run-limit').value)
      if(!confirm('将完整项目和用例发送给 '+[...new Set([lead,...workers])].join('、')+'，可能使用模型额度。确定启动？'))return
      await request(action,{requestId,head:team.head,objective,workers,lead,limit,transfer})
      agents=null
      return refresh()
    }
    const panel=el.closest('[data-run]'),item=team.runs.find(r=>r.id===panel.dataset.run)
    const body={run:item.id,head:team.head,limit:item.limit,commit:item.review?.commit}
    if(action==='retry-run'||action==='reject-run'){
      const reject=action==='reject-run'
      if(!confirm(reject?'拒绝此提案并保留当前团队版本？':'重新安排中断任务？可能再次消耗模型额度。'))return
      await api('goals/'+item.id+(reject?'/project/reject':'/retry'),reject?{commit:item.source}:{})
      return refresh()
    }
    if(action==='extend'&&!confirm('增加每名执行成员的接单上限，重试时可能再次使用额度。继续？'))return
    if(action==='check-run'||action==='merge-run'){
      if(panel.querySelector('[data-confirm]:not(:checked)'))throw Error('请逐项确认冲突文件')
      body.resolutions=item.conflicts.map((f,i)=>({path:f.path,content:panel.querySelector('[data-resolution="'+i+'"]').value}))
      if(action==='merge-run'){
        if(JSON.stringify(body.resolutions)!==JSON.stringify(item.review.resolutions))throw Error('冲突文件已编辑，请重新检查')
        if(!confirm('确认将本次检查通过的全部修改合并到团队项目？'))return
      }
    }
    team=await request(action,body)
    render(true)
  }
  root.onclick=e=>{
    const el=e.target.closest('[data-team]')
    if(!el)return
    run(async()=>{
      const action=el.dataset.team
      if(owner&&(action.endsWith('-run')||action==='extend'))return automate(action,el)
      if(action==='new'){team=null;files=[];render();return}
      if(action==='back')return load(id)
      if(action==='sample'){
        files=[{path:'sum.ts',editable:true,content:'export function sum(a:number,b:number){return a+b}\n'},
          {path:'说明.md',editable:true,content:'待补充函数使用说明。\n'}]
        $('#team-name').value='计算工具协作'
        $('#team-tests').value=JSON.stringify([{path:'sum.ts',fn:'sum',args:[2,3],expected:5}])
        $('#team-files').value=''
        sources();return
      }
      if(action==='create'){
        const tests=JSON.parse($('#team-tests').value.trim()||'[]')
        const created=await api('teams',{name:$('#team-name').value,project:{files,tests}})
        return load(created.id)
      }
      if(action==='join'){
        token=(await request('join',{code,name:$('#join-name').value})).token
        sessionStorage.setItem('team-token',token);code=''
        return refresh(false)
      }
      if(action==='toggle'){auto=!auto;return refresh()}
      if(action==='refresh')return refresh()
      if(action==='copy'){await navigator.clipboard.writeText(invite.url);feedback('邀请链接已复制');return}
      if(action==='download'){
        const link=document.createElement('a')
        link.href=URL.createObjectURL(await request(action));link.download='team-project.zip';link.click()
        setTimeout(()=>URL.revokeObjectURL(link.href),30000);return
      }
      if(action==='viewer'||action==='editor'){
        invite={...await request('invite',{role:action}),role:action}
        return refresh()
      }
      const t=team.tasks.find(t=>t.id===el.closest('[data-task]')?.dataset.task)
      const person=team.members.find(m=>m.id===el.closest('[data-person]')?.dataset.person)
      const body={task:t?.id,version:t?.version,commit:t?.review?.commit,member:person?.id}
      if(person)body.role=person.role==='viewer'?'editor':'viewer'
      if(action==='publish'){
        Object.assign(body,{title:$('#task-title').value,path:$('#task-path').value,agent:$('#task-agent').value})
        if(body.agent&&!confirm('确定将文件和用例发送给指定设备？可能使用该设备的模型额度。'))return
      }
      if(action==='assign'){
        body.agent=$('#assign-'+t.id).value
        if(!confirm('确定将文件和用例发送给指定设备？可能使用该设备的模型额度。'))return
      }
      if(action==='message')body.text=$('#message-'+(t?.id||'all')).value
      if(action==='submit')Object.assign(body,{summary:$('#summary-'+t.version).value,content:$('#edit-'+t.version).value})
      if(action==='merge'&&!confirm('批准合并到团队副本？'))return
      if(['role','remove','reopen','release'].includes(action)&&!confirm('确定继续？释放或收回任务将清除未提交的草稿，撤销协作权限会收回未合并任务。'))return
      team=await request(action,body)
      if(action==='release')auto=false
      if(action==='message')$('#message-'+(t?.id||'all')).value=''
      if(action==='publish'){$('#task-title').value='';$('#task-agent').value=''}
      render(true)
    })
  }
  run(()=>owner?load(selectedTeam):token?refresh(false):render())
  const timer=setInterval(()=>{
    if(!root.isConnected){clearInterval(timer);return}
    if(team&&!document.hidden&&!root.querySelector('textarea:focus,input:focus,select:focus'))run(()=>refresh(true,true),true)
  },5000)
}
if(document.querySelector('#team-portal'))teamPage(document.querySelector('#team-portal'))
