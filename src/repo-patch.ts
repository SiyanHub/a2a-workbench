import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { unlink } from 'node:fs/promises'
import ts from 'typescript'
import { card,current,type Goal,type Store } from './store.ts'
import { ensure,sha } from './protocol.ts'
import { passed,type Report } from './project.ts'
import { MiB,classifyContent,mirror,textOf,getEntry,type Change } from './repo-index.ts'
import type { Repository } from './workspace.ts'
import type { GitRun,Patch,Script } from './repo-context.ts'

const scripts=['check','typecheck','type-check','lint','test','test:unit','test:ci','build']
export const installStep={name:'ci',command:'npm ci --offline --ignore-scripts --no-audit --no-fund'}
export const nodeStep={name:'node:test',command:'node --test'}
export function scriptsOf(json:string){
  let values:Record<string,string>={}
  try{values=JSON.parse(json)?.scripts??{}}catch{}
  return [...scripts.filter(name=>typeof values?.[name]==='string'&&values[name].trim()&&values[name].length<=4000)
    .map(name=>({name,command:String(values[name])})),nodeStep]
}
export function availableChecks(store:Store,id:string){
  const pkg=getEntry(store,id,'package.json')
  return {scripts:scriptsOf(pkg&&!pkg.reason?textOf(store,id,pkg.oid):''),
    install:!!getEntry(store,id,'package-lock.json')||!!getEntry(store,id,'npm-shrinkwrap.json')}
}
export function selectChecks(available:ReturnType<typeof availableChecks>,commands:unknown,install:unknown){
  ensure(Array.isArray(commands)&&commands.length<=scripts.length+1&&new Set(commands).size===commands.length,'检查项重复或无效')
  ensure(typeof install==='boolean'&&(!install||(available.install&&commands.length)),'离线安装需要锁文件和至少一项检查')
  const plan:Script[]=install?[installStep]:[]
  for(const k of commands){
    const step=available.scripts.find(s=>s.name===k)
    ensure(step,'指定的检查在当前版本中不可用')
    plan.push(step)
  }
  return plan
}
async function planFor(repo:Repository,commit:string,run:GitRun){
  async function has(path:string){
    const row=await repo.git(['ls-tree',commit,'--',path])
    return /^100(?:644|755) blob /.test(row)
  }
  if(!run.commands.length)return []
  let pkg=''
  if(run.commands.some(k=>k!=='node:test')&&await has('package.json')){
    pkg=(await repo.raw(['cat-file','blob',commit+':package.json'])).toString()
  }
  const install=run.install&&(await has('package-lock.json')||await has('npm-shrinkwrap.json'))
  return selectChecks({scripts:scriptsOf(pkg),install},run.commands,run.install)
}
function syntax(path:string,content:string):Report[number]|undefined{
  if(/\.json$/i.test(path)&&!/(?:^|\/)(?:[jt]sconfig(?:\.[\w-]+)?\.json)$/i.test(path)){
    try{JSON.parse(content.replace(/^\uFEFF/,''))}
    catch{return {pass:false,label:path,detail:'JSON 格式错误'}}
    return {pass:true,label:path,detail:'JSON 可解析'}
  }
  if(!/\.[mc]?[jt]sx?$/i.test(path))return
  const file=ts.createSourceFile(path,content,ts.ScriptTarget.Latest,false)
  // Parsing only: no project config, plugins, or script evaluation.
  const program=ts.createProgram([path],{allowJs:true,noLib:true,noResolve:true,noEmit:true,jsx:ts.JsxEmit.Preserve},
    {getSourceFile:name=>name===path?file:undefined,getDefaultLibFileName:()=>'',writeFile:()=>{},getCurrentDirectory:()=>'',
      getDirectories:()=>[],fileExists:name=>name===path,readFile:name=>name===path?content:undefined,
      getCanonicalFileName:name=>name,useCaseSensitiveFileNames:()=>true,getNewLine:()=>'\n'})
  const error=program.getSyntacticDiagnostics(file).find(d=>d.category===ts.DiagnosticCategory.Error)
  return {label:path,pass:!error,detail:error?ts.flattenDiagnosticMessageText(error.messageText,' ').slice(0,300):'语法检查通过'}
}

export function applyEdits(store:Store,run:GitRun,text:string){
  let raw
  try{raw=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''))}
  catch{throw Error('需要 summary 和 edits 的 JSON 对象')}
  ensure(typeof raw?.summary==='string'&&raw.summary.trim()&&raw.summary.length<=1000&&
    Array.isArray(raw.edits)&&raw.edits.length>=1&&raw.edits.length<=60&&Object.keys(raw).length===2,'变更说明或编辑列表无效')
  const files=new Map<string,string|null>()
  for(const op of raw.edits){
    const f=run.scope.find(item=>item.path===op?.path)
    ensure(f&&f.access!=='read','仅可修改已授权的文件')
    const count=Object.keys(op).length
    if(f.access==='create'){
      ensure(count===2&&!files.has(f.path)&&typeof op.create==='string','新增文件需要 create 正文且不能重复')
      files.set(f.path,op.create)
    }else if(f.access==='delete'){
      ensure(count===2&&!files.has(f.path)&&op.delete===true,'删除需要显式 delete 且不能重复')
      files.set(f.path,null)
    }else{
      ensure(count===3&&typeof op.find==='string'&&op.find.length&&typeof op.replace==='string'&&op.find!==op.replace,
        '修改已有文件须提供非空 find 和不同的 replace')
      const value=files.get(f.path)??textOf(store,run.id,f.oid)
      const index=value.indexOf(op.find)
      ensure(index>=0&&value.lastIndexOf(op.find)===index,'原文必须且只能匹配一次 · '+f.path)
      files.set(f.path,value.slice(0,index)+op.replace+value.slice(index+op.find.length))
    }
  }
  const checks:Report=[]
  for(const [path,content] of files){
    const f=run.scope.find(item=>item.path===path)!
    if(content===null)continue
    const data=Buffer.from(content)
    ensure(data.toString()===content&&data.length<=MiB&&!classifyContent(data),'正文须为不超过 1 MiB 的可索引 UTF-8 文本')
    ensure(!f.oid||content!==textOf(store,run.id,f.oid),'没有实际修改 · '+path)
    const result=syntax(path,content)
    if(result)checks.push(result)
  }
  checks.unshift({label:'授权范围',pass:true,detail:files.size+' 个文件的路径和编辑操作已核对'})
  return {files,checks,summary:raw.summary.trim() as string}
}

async function treeWith(repo:Repository,base:string,changes:Change[]){
  const temp=join(repo.dir,'index-'+randomUUID())
  const env={...repo.env,GIT_INDEX_FILE:temp}
  try{
    await repo.raw(['read-tree',base],'',{env})
    const rows=changes.map(c=>(c.after?c.mode+' '+c.after:'0 '+'0'.repeat(40))+'\t'+c.path+'\0')
    await repo.raw(['update-index','-z','--index-info'],rows.join(''),{env})
    return (await repo.raw(['write-tree'],'',{env})).toString().trim()
  }finally{await unlink(temp).catch(()=>{})}
}
export async function patchText(repo:Repository,base:string,commit:string){
  return (await repo.raw(['diff','--no-ext-diff','--no-textconv','--no-renames','--binary',base,commit],'',{maxBuffer:8*MiB})).toString()
}
export async function stagePatch(store:Store,g:Goal,base=g.repository!.base):Promise<{checks:Report;patch?:Patch}>{
  const run=g.repository!,repo=mirror(store,run.id),s=current(card(g,g.finalKey!))!
  let parsed
  try{parsed=applyEdits(store,run,s.content)}
  catch(e){return {checks:[{label:'编辑检查',pass:false,detail:(e as Error).message}]}}
  const {files,checks,summary}=parsed
  if(!passed(checks))return {checks}
  const changes:Change[]=[]
  for(const [path,content] of files){
    const f=run.scope.find(item=>item.path===path)!
    const after=content==null?'':await repo.git(['hash-object','-w','--stdin'],content)
    changes.push({path,mode:f.mode,before:f.oid,after})
  }
  const tree=await treeWith(repo,base,changes)
  const branch='a2a/'+g.id.slice(1,13)+'-v'+s.version+'-'+base.slice(0,10)
  repo.env.GIT_AUTHOR_DATE=repo.env.GIT_COMMITTER_DATE=new Date(s.at).toISOString()
  const commit=await repo.git(['commit-tree',tree,'-p',base,'-m','A2A reviewed changes '+s.id])
  const diff=await patchText(repo,base,commit)
  ensure(diff.length>0,'没有生成 Git 差异')
  if(diff.length>240000)return {checks:[...checks,{label:'变更规模',pass:false,detail:'差异超过 24 万字符，请拆分修改范围'}]}
  let plan:Script[]
  try{plan=await planFor(repo,commit,run)}
  catch{return {checks:[...checks,{label:'项目检查',pass:false,detail:'修改后无法读取已选检查项，请保留脚本和必要的锁文件'}]}}
  const checkId=sha(JSON.stringify({commit,plan}))
  // A repeated review after restart may only reuse the exact same ref.
  const ref='refs/heads/'+branch
  const old=await repo.git(['for-each-ref','--format=%(objectname)',ref])
  if(old)ensure(old===commit,'候选分支位置已变化')
  else await repo.git(['update-ref',ref,commit,''])
  return {checks,patch:{base,branch,commit,tree,submission:s.id,digest:sha(s.content),summary,changes,diff,
    staticChecks:checks,plan,checkId,history:[]}}
}

export function target(g:Goal,commit:string){
  const run=g.repository,patch=run?.candidate
  ensure(run&&patch&&patch.commit===commit&&g.finalKey,'候选版本不符，请刷新后重试')
  const final=current(card(g,g.finalKey))
  ensure(final&&patch.submission===final.id&&final.sha256===patch.digest&&sha(final.content)===patch.digest&&
    final.tests&&passed(final.tests)&&final.audit?.review.decision==='accept','交付物或验收记录不匹配')
  return {run,patch,final}
}
export async function verifyPatch(store:Store,g:Goal,commit:string){
  const {run,patch,final}=target(g,commit)
  const repo=mirror(store,run.id)
  ensure(await repo.git(['rev-parse','refs/heads/'+patch.branch])===patch.commit&&
    await repo.git(['rev-parse',commit+'^'])===patch.base,'开发分支或父版本已变化')
  const {files}=applyEdits(store,run,final.content)
  ensure(files.size===patch.changes.length,'候选文件数量不符')
  const texts=new Map<string,string>()
  for(const c of patch.changes){
    const f=run.scope.find(item=>item.path===c.path),content=files.get(c.path)
    ensure(f&&f.mode===c.mode&&f.oid===c.before&&content!==undefined,'文件范围已变化')
    ensure(content===null?!c.after:await repo.git(['hash-object','--stdin'],content)===c.after,'文件哈希不符')
    if(content!==null)texts.set(c.after,content)
    files.delete(c.path)
  }
  const plan=await planFor(repo,commit,run)
  ensure(patch.tree===await treeWith(repo,patch.base,patch.changes)&&
    patch.tree===await repo.git(['rev-parse',commit+'^{tree}'])&&patch.diff===await patchText(repo,patch.base,commit)&&
    JSON.stringify(plan)===JSON.stringify(patch.plan)&&sha(JSON.stringify({commit,plan}))===patch.checkId,'文件树、补丁或检查项与提案不一致')
  return {repo,run,patch,texts}
}
