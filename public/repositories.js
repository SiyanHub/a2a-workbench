'use strict'
function repoSummary(g){
  const r=g.repository,p=r.candidate
  return `<section class="panel projectPanel">
    <div class="row"><h2>${icon('git-branch')}${esc(r.name)}</h2>${btn('open-repo','仓库详情','arrow-up-right','link')}</div>
    <div class="actions"><small>基线 ${(p?.base??r.base).slice(0,10)} · 授权 ${r.scope.length} 个文件 · 检索 ${g.jobs.filter(j=>j.lookup).length} 次</small>
      ${p?download(g.id,'review.md','审查报告','link'):''}${p?download(g.id,'changes.patch','补丁','link'):''}</div>
    ${p?`<p>${esc(p.summary)}</p><code>${esc(p.branch)} · ${p.commit.slice(0,10)}</code>`:''}
    ${r.rollback?`<small>已在副本回滚 · ${r.rollback.slice(0,10)}</small>`:''}
  </section>`
}

function repoPage(root,selection){
  const find=s=>root.querySelector(s)
  const all=s=>[...root.querySelectorAll(s)]
  const control=(action,label,ic,mode='',attrs='')=>`<button type="button" class="button ${mode}" data-repo="${action}" ${attrs}>${ic?icon(ic):''}${label}</button>`
  const option=(value,text,selected=false,disabled=false)=>`<option value="${esc(value)}" ${selected?'selected':''} ${disabled?'disabled':''}>${esc(text)}</option>`
  const bytes=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'
  const hash=oid=>oid.slice(0,10)
  const modeLabel={'':'不发送',read:'只读',edit:'修改',delete:'删除',create:'新增'}
  const checkState={running:'正在检查',failed:'检查失败',cancelled:'检查已取消',passed:'检查通过',interrupted:'检查中断'}
  const request=(action,data={})=>api('repos/'+project.id+'/'+action,data)
  let projects=[],project,runs=[],checks,detail,info,screen='new',busy=false,importing=false
  let draft,query='',content=false,results=[],next,preview
  let pendingPoll=0
  root.innerHTML='<div id="repo-status" role="status"></div><div id="repo-content">正在读取本机仓库…</div><dialog id="repo-preview"></dialog>'
  const main=find('#repo-content'),dialog=find('#repo-preview')
  const status=(text,error=false)=>{
    const el=find('#repo-status')
    el.className=error?'warning':'hint'
    el.textContent=text
  }
  const resetDraft=()=>{
    draft={id:crypto.randomUUID(),head:project.head,scope:new Map(),commands:new Set(),install:false,
      objective:'',lead:clients.find(c=>c.lead&&c.ready)?.engine||'',workers:new Set(),limit:12,transfer:false,newPath:''}
    query='';content=false;results=[];next=null
  }
  function importPanel(){
    return `<div class="repo-import">
      <section class="panel repo-card">
        <div class="row"><h1>导入本机仓库</h1>${project?control('back','返回','arrow-left'):''}</div>
        <p>选择含 .git 的目录，再选一个本地分支。工作台将复制该分支已提交的历史和文件。</p>
        <label for="repo-source">仓库根目录</label>
        <div class="repo-flex"><input id="repo-source" value="${esc(info?.source)}" autocomplete="off" placeholder="本机绝对路径">
          ${control('inspect','读取分支','folder-search',info?'':'primary')}</div>
        ${info?`<label for="repo-branch">${esc(info.name)} · 选择基线分支</label>
          <select id="repo-branch">${info.branches.map(b=>option(b.branch,b.branch+' · '+hash(b.head),b.branch===info.current)).join('')}</select>
          <small>${info.github?'GitHub · '+esc(info.github):'本地仓库'} · 不包含未提交的修改或未跟踪的文件</small>
          ${control('import','创建独立副本','git-fork','primary')}`:''}
      </section>
      <section class="panel repo-card repo-notes">
        <h2>${icon('shield-check')}授权边界</h2>
        <p>仓库和历史以明文保存在本机数据目录，请只导入允许本机处理的项目。</p>
        <p>Agent 只能检索你选中的文件。检查、合并与发布分别确认。</p>
        <small>Git 副本保留二进制资源。文本索引跳过常见凭据文件、依赖目录和大于 1 MiB 的文件。</small>
      </section>
    </div>`
  }
  function header(){
    if(repoDemo)return demoGuide()
    return `<div class="repo-bar"><div class="repo-identity">
      <span class="repo-symbol">${icon('git-branch')}</span>
      <div><h1>${esc(project.name)}</h1>
      <div class="info"><span>${icon('git-commit-horizontal')}${esc(project.branch)} · ${hash(project.head)}</span>
      <span>${project.indexed} / ${project.files} 个文件可检索</span><span>${bytes(project.bytes)}</span></div></div></div>
      <div class="actions">
        <select aria-label="切换仓库" id="repo-select">${projects.map(p=>option(p.id,p.name+' · '+p.branch+' · '+hash(p.head),p.id===project.id)).join('')}</select>
        ${control('new-repo','导入仓库','plus')}
      </div></div>
      <div class="tabs">
        <button class="tab ${screen==='new'?'active':''}" data-repo="compose">${icon('file-pen-line')}发起修改</button>
        <button class="tab ${screen==='review'?'active':''}" data-repo="review">${icon('git-pull-request')}审查与合并 · ${runs.length}</button>
        <button type="button" class="icon" data-repo="refresh" aria-label="刷新仓库状态">${icon('refresh-cw')}</button>
      </div>`
  }
  function demoGuide(){
    const d=detail
    const [step,title,hint,target]=d.rollback?
      [4,'回滚完成','原始文件树已恢复。可以下载回滚版，和先前保存的批准版对照。']:
      d.phase==='cancelled'?[4,'提案已拒绝','示例原版保持不变。重启演练可以从头体验。']:
      d.applied?[4,'查看交付并回滚','先下载项目 ZIP 和审查报告，再点「回滚仓库副本」。','rollback']:
      d.checking==='running'?[d.reworks?3:1,'正在运行项目命令','每条命令结束后都会复查受跟踪文件。这里执行的是真实 Git、npm 和 Node.js。']:
      d.verified?[3,'批准正确的版本','核对下方差异和所有检查结果。批准后可以下载修复版。','approve']:
      d.checking==='failed'&&!d.reworks?[2,'把错误公式交回修改','第一版把折扣做成了乘法。展开「交回修改」，使用预填的说明，请模拟成员改用减法。','revise']:
      d.reworks?[3,'检查修复结果','确认代码已改成减法，再执行一次本机检查。价格 100 减去折扣 20 应得到 80。','check']:
      [1,'用单元测试找出错误','第一版故意给出了错误公式。请核对差异和命令，然后点「执行本机检查」。','check']
    return `<section class="repo-guide"><div><small>离线演练 · ${step} / 4　固定模型回复 · 不使用额度</small>
      <h1>${title}</h1><p>${hint}</p></div>
      ${target&&d.candidate?control('guide','定位操作','arrow-down','','data-guide="'+target+'"'):''}</section>`
  }
  function accessSelect(path,disabled=false){
    return `<select aria-label="${esc(path)} 的权限" data-access="${esc(path)}" ${disabled?'disabled':''}>
    ${['','read','edit','delete'].map(m=>option(m,modeLabel[m],draft.scope.get(path)===m)).join('')}</select>`
  }
  function selectedFiles(){
    const files=[...draft.scope.entries()]
    return `<div class="row"><h3>已选 ${files.length} 个文件</h3>${files.length?control('clear-scope','清空','','compact'):''}</div>
      <div class="repo-picked">${files.map(([path,access])=>`<button type="button" data-remove="${esc(path)}" title="移除 ${esc(path)}" class="picked-${access}">
        <b>${modeLabel[access]}</b><span>${esc(path)}</span>${icon('x')}</button>`).join('')||'<small>请选择至少一个修改、新增或删除目标。</small>'}</div>`
  }
  function fileRows(){
    return results.map((f,i)=>`<div class="repo-entry">
      <button type="button" class="repo-filename" data-file-index="${i}" ${f.reason?'disabled':''}>
        ${icon(f.reason?'lock-keyhole':'file-code-2')}<span>${esc(f.path)}</span></button>
      <small>${f.reason?esc(f.reason):bytes(f.size)}</small>
      ${accessSelect(f.path,!!f.reason)}
      ${f.snippet?`<button type="button" data-file-index="${i}" class="repo-hit">第 ${f.line} 行　${esc(f.snippet)}</button>`:''}
    </div>`).join('')||'<p class="muted">没有匹配的文件</p>'
  }
  function editor(){
    return `<div class="repo-grid">
      <section class="panel repo-card">
        <div class="row"><h2>${icon('files')}代码与权限</h2><button class="link" data-repo="select-page">本页加入只读</button></div>
        <small>${esc(project.source)} · 不发送的文件无法被 Agent 检索</small>
        <div class="repo-flex">
          <select id="repo-search-mode" aria-label="搜索范围">${option('path','按路径',!content)}${option('content','搜正文',content)}</select>
          <input id="repo-query" aria-label="仓库搜索" value="${esc(query)}" placeholder="路径或文字">
          ${control('search','搜索','search')}</div>
        <div class="repo-list" id="repo-files">${fileRows()}</div>
        <div class="row"><small id="repo-found"></small>${control('more','加载更多','chevron-down','compact')}</div>
        <div class="repo-flex">
          <input id="repo-new-path" value="${esc(draft.newPath)}" maxlength="512" placeholder="新增文件的相对路径" aria-label="新增路径">
          ${control('add-path','允许新增','file-plus-2')}</div>
        <div id="repo-picked">${selectedFiles()}</div>
      </section>
      <div class="repo-stack">
        <section class="panel repo-card">
          <h2>${icon('workflow')}协作需求</h2>
          ${draft.head!==project.head?`<div class="warning">仓库有新提交。请核对当前文件范围后更新基线。${control('adopt','采用当前版本','git-commit-horizontal')}</div>`:''}
          <textarea rows="4" maxlength="4000" id="repo-objective" aria-label="修改需求" placeholder="描述修改目标、约束和验收条件">${esc(draft.objective)}</textarea>
          <div class="repo-pair"><label>主 Agent<select id="repo-lead">${clients.some(a=>a.ready&&a.lead)?clients.filter(a=>a.ready&&a.lead).map(a=>option(a.engine,a.name,draft.lead===a.engine)).join(''):'<option value="">暂无可用主 Agent</option>'}</select></label>
            <label>每人接单上限<input id="repo-limit" type="number" min="1" max="60" value="${esc(draft.limit)}"></label></div>
          <div class="row"><h3>执行成员</h3><button class="link" data-repo="clients">刷新连接</button></div>
          <div class="repo-choices">${clients.filter(a=>a.ready).map(a=>`<label><input type="checkbox" name="repo-worker" value="${esc(a.engine)}" ${draft.workers.has(a.engine)?'checked':''}>
            <span>${esc(a.name)} <small>${skillList(a.skills)}</small></span></label>`).join('')||'<small>请在「本机连接」确认登录状态。</small>'}</div>
          <label class="repo-option"><input id="repo-transfer" type="checkbox" ${draft.transfer?'checked':''}> 允许失败或求助后换人接手一次</label>
          <small>每次领取都计入上限，包括检索后的继续执行和返工。主 Agent 拆解与验收单独计费。</small>
        </section>
        <section class="panel repo-card">
          <h2>${icon('list-checks')}合并条件</h2>
          <small>自动核对授权范围和支持的语法。下列项目命令需要你查看提案后单独确认执行。</small>
          <div class="repo-choices">${checks.scripts.map(s=>`<label><input type="checkbox" name="repo-check" value="${esc(s.name)}" ${draft.commands.has(s.name)?'checked':''}><span>${esc(s.name)} <code>${esc(s.command)}</code></span></label>`).join('')}
          ${checks.install?`<label><input id="repo-install" type="checkbox" ${draft.install?'checked':''}>先从本机 npm 缓存离线安装依赖</label>`:''}</div>
          <small>仅发送已选文件及相关成果。真实模型会使用额度。请先检查文件内容是否适合共享。</small>
          ${control('start','发起仓库任务','play','primary')}
        </section>
      </div>
    </div>`
  }
  const statusOf=r=>r.rollback?'rolledBack':r.errors.length?'failed':r.paused?'paused':r.phase
  function diffPanel(p){
    const diff=p.diff.split('\n').map(line=>{
      const cls=line.startsWith('+')?'plus':line.startsWith('-')?'minus':line.startsWith('@@')?'hunk':''
      return `<span class="${cls}">${esc(line)}</span>`
    }).join('\n')
    return `<section class="panel repo-card">
      <div class="row"><h2>${icon('git-compare')}变更 · ${p.changes.length} 个文件</h2>
        ${download(detail.id,'changes.patch','下载补丁','link')}</div>
      <p>${esc(p.summary)}</p>
      <div class="repo-names">${p.changes.map(c=>`<div><b>${!c.before?'新增':!c.after?'删除':'修改'}</b>${esc(c.path)}</div>`).join('')}</div>
      <pre class="diff" id="repo-diff">${diff}</pre>
      <div class="actions">${download(detail.id,'review.md','审查报告')}${download(detail.id,'pull-request.md','PR 草稿')}</div>
    </section>`
  }
  function nativeChecks(p){
    const last=p.history.at(-1)
    const active=detail.phase==='approval'&&!detail.stale
    return `<section class="panel repo-card">
      <div class="row"><h2>${icon('list-checks')}检查记录</h2>${last?tag(last.state==='passed'?'accepted':last.state==='running'?'active':'failed',checkState[last.state]):''}</div>
      ${checksPanel(p.staticChecks)}
      ${p.plan.length?`<small>检查版本 · ${hash(p.commit)}　以下是将执行的实际命令</small>
        <div class="repo-plan">${p.plan.map(step=>`<div><strong>${esc(step.name)}</strong><code>${esc(step.command)}</code></div>`).join('')}</div>
        ${last?`<div class="repo-log">${last.results.map(r=>`<details ${r.pass?'':'open'}><summary class="${r.pass?'ok':'warn'}">${r.pass?'✓':'×'} ${esc(r.name)} · ${esc(r.detail)} · ${r.elapsed<1000?r.elapsed+' ms':duration(r.elapsed)}</summary><pre>${esc(r.output||'无输出')}</pre></details>`).join('')}</div>
          ${last.folder?`<small>本机检查目录<br>${esc(last.folder)}</small>`:''}`:''}
        ${active&&last?.state!=='running'?`<div class="repo-caution">命令在独立目录中以你的系统权限执行，可访问本机文件和网络。仅在信任代码及脚本时运行。</div>
          ${control('check',last?'重新执行检查':'执行本机检查','terminal',last?.state==='passed'?'':'primary')}`:''}
        ${last?.state==='running'?control('stop-check','停止检查','square'):''}`:
        '<small>本轮只做静态检查，未运行项目测试和构建。</small>'}
    </section>`
  }
  function approvalPanel(p){
    if(p.history.at(-1)?.state==='running')return ''
    if(detail.stale)return `<section class="panel repo-card"><h2>基线已更新</h2>
      ${detail.conflicts.length?`<div class="repo-caution">这些授权路径有变化，请按最新版本重新发起。<p>${detail.conflicts.map(esc).join('、')}</p></div>
        ${control('restart','用当前基线重新选取','refresh-cw','primary')}`:
        `<p>授权文件内容未变。可以在新版重新生成分支，已有项目检查将失效。</p>${control('rebase','更新基线','git-pull-request','primary')}`}
      ${control('reject','拒绝提案','x')}</section>`
    return `<section class="panel repo-card">
      <h2>${icon('git-merge')}审批决定</h2>
      <small>合并只更新工作台内的仓库副本。源仓库和远程分支保持原状。</small>
      ${control('approve','批准合并到副本','check','primary',detail.verified?'':'disabled')}
      <details><summary>交回修改</summary>
        <textarea id="repo-feedback" rows="3" maxlength="1200" aria-label="返工说明" placeholder="填写允许交给执行成员的修改意见"></textarea>
        <small>不会自动发送本机命令输出。仅重新执行最终修改和验收。</small>
        ${control('revise','提交返工说明','rotate-ccw')}</details>
      ${control('reject','拒绝提案','x')}
    </section>`
  }
  function delivery(p){
    const draft=detail.draft,published=detail.publication
    const current=!detail.rollback&&project.head===p.commit
    return `<section class="panel repo-card">
      <h2>${icon('package-check')}交付与回滚</h2>
      ${detail.rollback?`<p class="hint">已在副本新建回滚提交 · ${hash(detail.rollback)}</p>`:''}
      <div class="actions">${download(detail.id,'project.zip',detail.rollback?'下载回滚版':'项目 ZIP')}${download(detail.id,'changes.bundle','开发分支 bundle')}</div>
      <small>ZIP 来自项目提交，可能包含不在 Agent 授权范围内的文件。分享前请先核对。</small>
      ${detail.exported?`<p>已导出分支 · ${esc(detail.exported)}</p>`:
        current?`<small>可选操作 · 在 ${esc(project.source)} 仅创建 ${esc(p.branch)}，不切换当前分支。</small>${control('copy-branch','导出到源仓库','git-branch')}`:''}
      ${current?control('rollback','回滚仓库副本','undo-2','',published?.state==='pending'?'disabled':''):''}
    </section>
    <section class="panel repo-card">
      <h2>${icon('git-pull-request')}GitHub 草稿 PR</h2>
      <details><summary>预览将发布的正文</summary><pre>${esc(draft.title+'\n\n'+draft.body)}</pre></details>
      ${published?.url?`<a class="link" href="${esc(published.url)}" target="_blank" rel="noreferrer">查看 GitHub PR ${icon('external-link')}</a>`:
        !current?'<small>仅当前已批准版本可发布。</small>':
        !draft.repo?'<small>未识别 GitHub origin。可使用已生成的 PR 草稿和 Git bundle。</small>':
        !detail.hasCli?'<small>发布需在本机安装 GitHub CLI 并完成 gh auth login。可先下载 PR 草稿。</small>':
        `<p>${esc(draft.repo)} · ${esc(draft.base)}</p>
         <small>将上传已批准的分支及提交历史，创建草稿 PR，不合并目标分支。请核对正文和仓库权限。</small>
         ${published?.state==='unknown'?'<p class="warn">上次发布状态未确认。再次操作会先核对已有分支和 PR。</p>':''}
         <input id="repo-confirm" placeholder="输入仓库全名确认" autocomplete="off">
         ${control('publish',published?.state==='pending'?'发布中':'发布草稿 PR','upload','',published?.state==='pending'?'disabled':'')}`}
    </section>`
  }
  function reviewPanel(){
    if(!detail)return empty('git-pull-request','尚无仓库任务','选择文件及权限后，发起第一项修改。',control('compose','发起修改','file-pen-line','primary'))
    const d=detail,p=d.candidate,key=statusOf(d)
    const pending=d.phase==='approval'
    return `<div class="repo-stack">
      <div class="repo-switch"><select id="repo-run" aria-label="切换仓库任务">
        ${runs.map(r=>option(r.id,phase[statusOf(r)]+' · '+date(r.created)+' · '+r.objective.slice(0,64),d.id===r.id)).join('')}</select>
        <button class="button" data-goal="${d.id}">${icon('columns-3')}任务看板</button></div>
      <section class="panel repo-card">
        <div class="row"><h2>${esc(d.objective)}</h2>${tag(key,phase[key])}</div>
        <div class="actions"><small>已验收 ${d.accepted} / ${d.total}　只读检索 ${d.lookups} 次　已授权 ${d.scope.length} 个路径</small></div>
        ${p?`<div class="repo-refs"><code>${esc(p.branch)}</code><span>${hash(p.base)} ${icon('arrow-right')} ${hash(p.commit)}</span></div>`:''}
        ${d.errors.length?`<div class="repo-caution">${d.errors.map(esc).join(' · ')}</div>
          <div class="actions">${d.limit<60&&d.phase==='active'?control('extend','每人追加 3 单','plus'):''}${control('retry','重试中断项','rotate-ccw')}</div>`:''}
        ${!p&&!d.errors.length&&['planning','active'].includes(d.phase)?'<small>执行进度将自动更新。可前往任务看板查看详情或暂停。</small>':''}
        <details><summary>文件权限和成员用量</summary>
          <div class="repo-names">${d.scope.map(f=>`<div><b>${modeLabel[f.access]}</b>${esc(f.path)}</div>`).join('')}</div>
          ${d.usage.map(u=>`<p>${esc(u.engine)} · ${u.replies} 条回复 · ${u.tokens.value??'未知'} Token · 费用 ${u.costUsd.value==null?'未知':'$'+u.costUsd.value.toFixed(4)}${u.costUsd.known<u.replies?'（未全部回传）':''}</p>`).join('')}
        </details>
        ${d.previous.length?`<details><summary>历史提案 · ${d.previous.length}</summary>${d.previous.map(item=>`<p>${esc(item.branch)} · ${hash(item.commit)} · ${checkState[item.status]||'没有项目脚本记录'}</p>`).join('')}</details>`:''}
      </section>
      ${p?`<div class="repo-grid">${diffPanel(p)}<div class="repo-stack">${nativeChecks(p)}${pending?approvalPanel(p):d.applied?delivery(p):''}</div></div>`:''}
    </div>`
  }
  function foot(){
    find('#repo-found').textContent='已列出 '+results.length+' 个文件'
    find('[data-repo=more]').hidden=next===null
  }
  function render(){
    main.innerHTML=importing?importPanel():header()+(screen==='new'?editor():reviewPanel())
    if(repoDemo&&detail?.checking==='failed'&&find('#repo-feedback'))find('#repo-feedback').value='折扣应从原价中扣除，请改为减法并保留使用说明。'
    if(!importing&&screen==='new')foot()
    ticks()
  }
  function syncAccess(){
    for(const select of all('[data-access]'))select.value=draft.scope.get(select.dataset.access)||''
    find('#repo-picked').innerHTML=selectedFiles()
    ticks()
  }
  async function search(more=false){
    const page=await request('browse',{q:query,content,from:more?next:0})
    results=more?[...results,...page.results]:page.results
    next=page.next
    const target=find('#repo-files')
    if(target){
      target.innerHTML=fileRows()
      if(!more)target.scrollTop=0
      foot();ticks()
    }
  }
  async function load(id,goal){
    const list=await api('repos')
    if(!list.length){importing=true;render();return}
    const snapshot=await api('repos/'+(id||list[0].id)+'/view',{})
    projects=list;project=snapshot.project;runs=snapshot.runs;checks=snapshot.checks
    importing=false;info=null;detail=null
    resetDraft()
    screen=goal?'review':'new'
    if(goal)detail=await request('show',{goal})
    else{
      clients=await api('clients')
      resetDraft()
      await search()
    }
    render()
  }
  async function review(goal,background=false){
    const revision=++pendingPoll
    const snapshot=await request('view')
    const selected=goal||snapshot.runs[0]?.id
    const current=selected?await request('show',{goal:selected}):null
    if(!root.isConnected||revision!==pendingPoll)return
    if(background&&(screen!=='review'||busy||root.querySelector('textarea:focus,input:focus,select:focus')||
      (current?.updated===detail?.updated&&project.head===snapshot.project.head&&runs.length===snapshot.runs.length)))return
    const keep=selected===detail?.id&&current?.commit===detail?.commit
    const note=keep&&find('#repo-feedback')?.value
    project=snapshot.project;runs=snapshot.runs;checks=snapshot.checks;detail=current;screen='review'
    projects=projects.map(p=>p.id===project.id?project:p)
    render()
    if(note&&find('#repo-feedback'))find('#repo-feedback').value=note
  }
  async function showFile(path,offset=0){
    preview=await request('preview',{head:project.head,path,offset})
    dialog.innerHTML=`<div class="repo-card">
      <div class="row"><h2>${esc(preview.path)}</h2>${control('close-file','关闭','x','compact')}</div>
      <div class="row"><small>${bytes(preview.size)} · 字符 ${offset} 至 ${offset+preview.text.length}</small>${accessSelect(preview.path)}</div>
      <pre>${esc(preview.text)}</pre>
      <div class="actions">${offset?control('prev-file','上一段','chevron-left'):''}${preview.next!==null?control('next-file','下一段','chevron-right'):''}</div>
    </div>`
    if(!dialog.open)dialog.showModal()
    ticks()
  }
  async function perform(fn){
    if(busy){showToast('操作正在进行中');return}
    pendingPoll++;busy=true;status('')
    root.setAttribute('aria-busy','true')
    try{await fn()}catch(e){status(e.message,true);showToast(e.message)}
    finally{busy=false;root.removeAttribute('aria-busy')}
  }
  async function start(){
    const objective=draft.objective.trim(),workers=[...draft.workers]
    if(!objective||!draft.lead||!workers.length)throw Error('请填写需求并选择主 Agent 和执行成员')
    if(!workers.some(w=>clients.find(c=>c.engine===w)?.skills.includes('code.edit')))throw Error('请至少选择一名能修改代码的成员')
    const scope=Array.from(draft.scope,([path,access])=>({path,access}))
    if(!scope.some(f=>f.access!=='read'))throw Error('请先选择可修改的范围')
    if(project.head!==draft.head)throw Error('请先更新基线')
    const commands=checks.scripts.filter(s=>draft.commands.has(s.name)).map(s=>s.name)
    const count=access=>scope.filter(f=>f.access===access).length
    if(!confirm('授权 '+[...new Set([draft.lead,...workers])].join('、')+' 检索所选文件并执行任务？\n只读 '+count('read')+' · 修改 '+count('edit')+' · 新增 '+count('create')+' · 删除 '+count('delete')+'\n将使用相应模型额度，项目脚本需要另行确认。'))return
    const {id}=await request('start-run',{requestId:draft.id,head:draft.head,objective,scope,lead:draft.lead,workers,
      limit:Number(draft.limit),transfer:draft.transfer,commands,install:draft.install})
    resetDraft()
    await review(id);window.scrollTo(0,0)
  }
  async function decide(action){
    const d=detail,p=d.candidate,last=p?.history.at(-1)
    const body={goal:d.id,commit:p?.commit}
    if(action==='retry'){
      if(!confirm('重新安排中断任务？可能使用模型额度。'))return
      await api('goals/'+d.id+'/retry',{})
    }else if(action==='restart'){
      resetDraft()
      draft.objective=d.objective;draft.commands=new Set(d.commands);draft.install=d.install
      for(const f of d.scope)if(!d.conflicts.includes(f.path))draft.scope.set(f.path,f.access)
      screen='new';await search();render();status('已移除冲突路径，请重新选择并核对权限。')
      return
    }else{
      const questions={
        check:'请核对页面中的命令及本次变更。确认信任此项目，以本机用户权限执行所列命令？脚本可访问文件与网络，可能产生外部影响。',
        'stop-check':'停止当前检查？未完成的命令不会视为通过。',
        revise:repoDemo?'模拟成员将按示例改成减法，继续？不会调用外部模型。':'只发送你填写的返工说明，重新执行最终修改与验收？可能使用模型额度。',
        reject:'确认拒绝这个提案？所有文件保持原状。',
        approve:'将本次变更合并到工作台的 Git 副本？不会写入源目录。',
        rollback:'在工作台副本创建回滚提交？已导出的分支、下载和远程 PR 不受影响。',
        rebase:'根据最新基线重新生成开发分支并清空当前检查状态？',
        extend:'每人追加 3 单，最高 60 单。需要另外点重试才能重新执行。',
        'copy-branch':'在源仓库 '+project.source+' 创建新分支 '+p?.branch+'？不改动当前分支、暂存区或工作文件。',
        publish:'将提交上传至 '+d.draft?.repo+' 并创建 GitHub 草稿 PR？请再次确认正文和目标分支 '+d.draft?.base+'。'
      }
      if(action==='revise'){
        body.feedback=find('#repo-feedback').value.trim()
        if(!body.feedback)throw Error('请填写要发送的返工说明')
      }
      if(action==='publish'){
        body.confirmRepo=find('#repo-confirm').value.trim()
        if(body.confirmRepo!==d.draft.repo)throw Error('仓库全名不匹配')
        body.digest=d.draft.digest
      }
      if(!questions[action]||!confirm(questions[action]))return
      if(action==='check')Object.assign(body,{checkId:p.checkId,trusted:true})
      if(action==='extend')body.limit=d.limit
      if(action==='approve')body.ticket=last?.id
      if(action==='copy-branch')body.branch=p.branch
      if(action==='copy-branch'||action==='publish')body.confirm=true
      try{await request(action,body)}catch(error){await review(d.id);throw error}
    }
    await review(d.id)
  }
  root.oninput=e=>{
    const el=e.target
    if(el.id==='repo-source'&&info)find('[data-repo=import]').disabled=true
    if(!draft)return
    if(el.id==='repo-objective')draft.objective=el.value
    if(el.id==='repo-limit')draft.limit=el.value
    if(el.id==='repo-new-path')draft.newPath=el.value
  }
  root.onchange=e=>{
    const el=e.target
    if(el.id==='repo-select'){
      const id=el.value;el.value=project.id
      if((draft.scope.size||draft.objective)&&!confirm('切换仓库会清除未发送的需求和授权选择，继续？'))return
      perform(()=>load(id));return
    }
    if(el.id==='repo-run'){
      const id=el.value;el.value=detail.id
      perform(()=>review(id));return
    }
    if(el.dataset.access){
      const path=el.dataset.access
      if(el.value)draft.scope.set(path,el.value)
      else draft.scope.delete(path)
      syncAccess()
    }
    if(el.name==='repo-worker'||el.name==='repo-check'){
      const set=el.name==='repo-worker'?draft.workers:draft.commands
      if(el.checked)set.add(el.value)
      else set.delete(el.value)
    }
    if(el.id==='repo-lead')draft.lead=el.value
    if(el.id==='repo-transfer')draft.transfer=el.checked
    if(el.id==='repo-install')draft.install=el.checked
  }
  root.onkeydown=e=>{
    if(e.key==='Enter'&&!e.isComposing){
      const key={'repo-source':'inspect','repo-query':'search','repo-new-path':'add-path'}[e.target.id]
      if(key){e.preventDefault();find('[data-repo="'+key+'"]').click()}
    }
  }
  root.onclick=e=>{
    const button=e.target.closest('[data-repo],[data-file-index],[data-remove]')
    if(!button)return
    perform(async()=>{
      const {repo:action,fileIndex,remove}=button.dataset
      if(action==='guide'){
        const target=find('[data-repo="'+button.dataset.guide+'"]')
        if(target?.closest('details'))target.closest('details').open=true
        target?.scrollIntoView({block:'center',behavior:'smooth'})
        target?.focus({preventScroll:true})
        return
      }
      if(action==='inspect'){
        const source=find('#repo-source').value.trim()
        info=await api('repos/inspect',{source});render();return
      }
      if(action==='import'){
        const ref=info.branches.find(b=>b.branch===find('#repo-branch').value)
        status('正在导入已提交的文件并建立检索索引…')
        const p=await api('repos/import',{source:info.source,...ref})
        status('');await load(p.id);return
      }
      if(action==='new-repo'){importing=true;info=null;render();return}
      if(action==='back'){importing=false;render();return}
      if(action==='review')return review(detail?.id)
      if(action==='compose'){
        screen='new';await search();render();return
      }
      if(action==='refresh'){
        if(screen==='review')return review(detail?.id)
        const snapshot=await request('view')
        project=snapshot.project;checks=snapshot.checks;runs=snapshot.runs
        await search();render();return
      }
      if(action==='adopt'){
        resetDraftAtHead();return
      }
      if(action==='clients'){
        clients=await api('clients?refresh=1')
        if(!clients.some(c=>c.engine===draft.lead&&c.ready&&c.lead))draft.lead=clients.find(c=>c.lead&&c.ready)?.engine||''
        draft.workers=new Set([...draft.workers].filter(id=>clients.some(c=>c.engine===id&&c.ready)))
        render();return
      }
      if(action==='search'){
        query=find('#repo-query').value.trim()
        content=find('#repo-search-mode').value==='content'
        await search();return
      }
      if(action==='more')return search(true)
      if(fileIndex!==undefined){
        const f=results[Number(fileIndex)]
        return showFile(f.path,f.offset||0)
      }
      if(action==='close-file'){dialog.close();return}
      if(action==='next-file'||action==='prev-file')return showFile(preview.path,action==='next-file'?preview.next:Math.max(0,preview.offset-16000))
      if(remove!==undefined){draft.scope.delete(remove);syncAccess();return}
      if(action==='add-path'){
        const path=draft.newPath.trim()
        if(!path||draft.scope.has(path))throw Error('请输入未使用的相对路径')
        draft.scope.set(path,'create')
        find('#repo-new-path').value=draft.newPath=''
        syncAccess();return
      }
      if(action==='select-page'){
        for(const f of results)if(!f.reason&&!draft.scope.has(f.path))draft.scope.set(f.path,'read')
        syncAccess();return
      }
      if(action==='clear-scope'){draft.scope.clear();syncAccess();return}
      if(action==='start')return start()
      await decide(action)
    })
  }
  function resetDraftAtHead(){
    draft.head=project.head;draft.id=crypto.randomUUID()
    draft.scope.clear();draft.commands.clear();draft.install=false
    render();status('已更新基线，请按当前文件重新授权。')
  }
  perform(()=>load(selection?.id,selection?.goal))
  const timer=setInterval(()=>{
    if(!root.isConnected){clearInterval(timer);return}
    if(screen==='review'&&detail&&!importing&&!busy&&!document.hidden&&
      (['planning','active'].includes(detail.phase)||detail.checking==='running'||detail.publication?.state==='pending'))
      review(detail.id,true).catch(e=>status(e.message,true))
  },1800)
}
