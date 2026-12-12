'use strict'
let selectedFiles=[],fileGeneration=0
function projectForm(project){
  fileGeneration++
  selectedFiles=structuredClone(project?.files||[])
  $('#coding').checked=!!project
  $('#project-input').hidden=!project
  $('#project-tests').value=project?.tests?.length?JSON.stringify(project.tests):''
  $('#project-files').value=''
  renderFiles()
}
function repairExample(){
  fill({title:'修复折扣计算',objective:'修复 price 函数。最终金额应为原价减去折扣，保留函数签名和说明文件。',source:''})
  projectForm({files:[
    {path:'price.ts',editable:true,content:'export function price(n:number,discount:number){return n+discount}\n'},
    {path:'说明.md',editable:false,content:'价格和折扣的单位均为元。\n'}
  ],tests:[{path:'price.ts',fn:'price',args:[100,20],expected:80},{path:'price.ts',fn:'price',args:[45,5],expected:40}]})
}
function renderFiles(){
  $('#project-list').innerHTML=selectedFiles.map((f,i)=>`<div class="sourceRow" data-idx="${i}">
    <label><input type="checkbox" ${f.editable?'checked':''}>可改</label>
    <input type="text" aria-label="文件相对路径" maxlength="128" value="${esc(f.path)}">
    <button type="button" class="link" aria-label="移除文件">移除</button>
    <details><summary>预览 · ${f.content.length} 字符</summary><pre>${esc(f.content)}</pre></details></div>`).join('')
}
function projectPayload(){
  if(!$('#coding').checked)return undefined
  if(!selectedFiles.some(f=>f.editable))throw Error('请添加文件并勾选至少一个可改文件')
  let tests
  try{tests=JSON.parse($('#project-tests').value.trim()||'[]')}catch{throw Error('请检查测试用例的 JSON 格式')}
  return {files:selectedFiles,tests}
}
async function readSources(files,count=0){
  if(files.length+count>12||files.some(f=>f.size>64000))throw Error('文件太大或数量超过 12')
  return Promise.all(files.map(async f=>({path:f.name,editable:false,
    content:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await f.arrayBuffer())})))
}
document.addEventListener('DOMContentLoaded',()=>{
  $('#coding').onchange=e=>{$('#project-input').hidden=!e.target.checked}
  $('#project-list').oninput=e=>{
    const f=selectedFiles[e.target.closest('.sourceRow').dataset.idx]
    if(e.target.type==='checkbox')f.editable=e.target.checked
    else f.path=e.target.value
  }
  $('#project-list').onclick=e=>{
    if(e.target.tagName!=='BUTTON')return
    selectedFiles.splice(Number(e.target.closest('.sourceRow').dataset.idx),1)
    renderFiles()
  }
  $('#project-files').onchange=async e=>{
    const files=[...e.target.files],generation=fileGeneration
    e.target.value=''
    try{
      const added=await readSources(files,selectedFiles.length)
      if(generation!==fileGeneration)return
      if([...selectedFiles,...added].reduce((n,f)=>n+f.content.length,0)>16000)throw Error('文件合计超过 16000 字符')
      selectedFiles.push(...added)
      renderFiles()
      $('#form-error').textContent=''
    }catch(err){$('#form-error').textContent=err instanceof TypeError?'文件需要采用 UTF-8 编码':err.message}
  }
})
function checksPanel(tests){
  return tests.map(t=>`<div class="checkRow ${t.pass?'ok':'warn'}">${icon(t.pass?'circle-check':'circle-x')}<div>${esc(t.label)}<small>${esc(t.detail)}</small></div></div>`).join('')
}
function projectPanel(g){
  const w=g.workspace,c=w?.candidate,final=g.cards.find(t=>t.spec.key===g.finalKey)?.submissions.at(-1)
  const summary=g.automation?.merged?'已合并到团队项目':w?.rollback?'已回滚至导入内容':w?.applied?'变更已应用':w?.rejected?'变更已拒绝':c?'请核对变更后审批':'项目副本'
  const diff=c?.diff.split('\n').map(line=>`<span class="${line.startsWith('+')?'plus':line.startsWith('-')?'minus':line.startsWith('@@')?'hunk':''}">${esc(line)}</span>`).join('\n')
  return `<section class="panel projectPanel" id="project-panel">
    <div class="row"><h2>${icon('git-branch')}${summary}</h2>${w?download(g.id,'original.zip','下载原版','link'):''}</div>
    <div class="fileChips">${g.project.files.map(f=>`<span>${icon(f.editable?'pencil':'lock-keyhole')}${esc(f.path)}</span>`).join('')}</div>
    ${w?`<div class="testGrid"><section><h3>原版 · ${w.base.slice(0,8)}</h3>${checksPanel(w.initial)}</section>
    ${final?.tests?`<section><h3>候选版 · v${final.version}</h3>${checksPanel(final.tests)}</section>`:''}</div>`:''}
    ${!g.project.tests.length?'<small>没有函数用例，未验证业务行为。</small>':''}
    ${c?`<div class="row"><h3>变更 · ${c.paths.length} 个文件 · ${c.commit.slice(0,8)}</h3>${download(g.id,'changes.patch','下载补丁','link')}</div>
      <p>${esc(c.summary)}</p>
      <details ${g.phase==='approval'?'open':''}><summary>查看代码差异</summary><pre class="diff">${diff}</pre></details>
      ${g.phase==='approval'&&g.automation?btn('team-approval','前往团队项目审批','users','button primary'):g.phase==='approval'?`<div class="row"><small>仅更新工作台副本，不写回源目录。</small><div class="actions">${btn('reject','拒绝','x')}${btn('approve','批准并应用','check','button primary')}</div></div>`:''}
      ${w.applied&&!w.rollback?btn('rollback','回滚项目副本','undo-2','link'):''}
      ${g.automation?.merged?'<small>上方为 Agent 原始提案，项目 ZIP 包含团队合并结果及人工处理的冲突。</small>':''}
      ${w.rollback?'<div class="hint">已创建回滚提交 '+w.rollback.slice(0,10)+'，保留原审批历史。</div>':''}`:''}
  </section>`
}
async function decideChange(action,target){
  const {id,workspace}=goal
  const question={approve:'确认将上述变更应用到工作台项目副本？',reject:'确认拒绝候选修改，保留导入版本？',rollback:'确认新建回滚提交，将副本恢复到导入时的内容？'}[action]
  if(!confirm(question))return
  target.disabled=true
  try{
    await api('goals/'+id+'/project/'+action,{commit:workspace.candidate.commit})
    tab='overview'
    await update(id)
  }finally{target.disabled=false}
}
