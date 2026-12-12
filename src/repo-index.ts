import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { basename,isAbsolute,join } from 'node:path'
import { mkdir,realpath,stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { Store } from './store.ts'
import { Repository } from './workspace.ts'
import { ensure } from './protocol.ts'

const exec=promisify(execFile)
export const MiB=1024*1024
export type GitProject={
  id:string;name:string;source:string;branch:string;initial:string;head:string
  github?:string;files:number;bytes:number;indexed:number;created:number
}
export type Entry={path:string;mode:string;oid:string;size:number;reason:string}
export type Scoped={path:string;mode:string;oid:string;access:'read'|'edit'|'create'|'delete'}
export type Change={path:string;mode:string;before:string;after:string}

export function initializeRepos(store:Store){
  store.db.exec("CREATE TABLE IF NOT EXISTS git_projects(id TEXT PRIMARY KEY,created INTEGER,body TEXT);"+
    "CREATE TABLE IF NOT EXISTS git_entries(project TEXT,path TEXT,oid TEXT,mode TEXT,size INTEGER,reason TEXT,PRIMARY KEY(project,path));"+
    "CREATE TABLE IF NOT EXISTS git_texts(project TEXT,oid TEXT,content TEXT,PRIMARY KEY(project,oid));"+
    "CREATE INDEX IF NOT EXISTS git_runs ON goals(json_extract(body,'$.repository.id'))")
}
export function getRepo(store:Store,id:string):GitProject{
  const row=store.db.prepare('SELECT body FROM git_projects WHERE id=?').get(id)
  ensure(row,'找不到已导入的仓库')
  return JSON.parse(String(row.body))
}
export function mirror(store:Store,id:string){
  ensure(/^repo-[\da-f-]{36}$/.test(id),'仓库编号无效')
  const repo=new Repository(store,{id})
  Object.assign(repo.env,{GIT_OPTIONAL_LOCKS:'0',GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',
    GIT_ALLOW_PROTOCOL:'file',GIT_NO_LAZY_FETCH:'1',GIT_LITERAL_PATHSPECS:'1'})
  return repo
}
function slug(url:string){
  const match=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)
  return match&&!/\/\.\.?$/.test(match[1])?match[1]:undefined
}
function localPath(s:string){
  return typeof s==='string'&&isAbsolute(s)&&!/^[/\\]{2}/.test(s)&&!/[\0\r\n]/.test(s)
}
export async function sourceInfo(store:Store,path:string){
  ensure(localPath(path),'请填写本机仓库根目录的绝对路径')
  const source=await realpath(path).catch(()=>'')
  ensure(localPath(source)&&await stat(join(source,'.git')).catch(()=>false),'找不到本机 Git 仓库，请选择含 .git 的项目根目录')
  const repo=mirror(store,'repo-'+randomUUID())
  const env={...repo.env}
  delete env.GIT_DIR
  const read=async(...args:string[])=>(await exec('git',repo.args(['-C',source,...args]),
    {env,timeout:12000,windowsHide:true,maxBuffer:2*MiB})).stdout.trim()
  const top=await read('rev-parse','--show-toplevel').catch(()=>'')
  ensure(top&&await realpath(top)===source,'请选择普通 Git 工作目录的根目录')
  const refs=await read('for-each-ref','--format=%(objectname) %(refname:strip=2)','refs/heads/')
  const branches=refs.split('\n').filter(Boolean).map(row=>{
    const [head,branch]=row.trim().split(' ')
    return {head,branch}
  }).filter(({head,branch})=>/^[a-f0-9]{40}$/.test(head)&&branch&&!branch.startsWith('-'))
  ensure(branches.length,'需要至少一个有提交记录的本地分支，目前支持 SHA-1 仓库')
  const current=await read('symbolic-ref','--short','HEAD').catch(()=>'')
  const origin=await read('config','--local','--no-includes','--get','remote.origin.url').catch(()=>'')
  return {name:basename(source),source,current,branches,github:slug(origin)}
}

// Only ordinary, portable paths are ever materialized. Unhandled entries stay in Git.
export function portable(path:string){
  return typeof path==='string'&&path.length<=512&&!/[\x00-\x1f\x7f\\:*?"<>|]/.test(path)&&
    path.split('/').every(s=>s.length>0&&s.length<=240&&!/[ .]$/.test(s)&&
      !/^(?:\.git|git~\d+|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s))
}
export function excluded(path:string){
  if(!portable(path))return '路径不兼容'
  if(/(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.git-credentials|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials?(?:\..*)?|secrets?(?:\..*)?|[^/]*\.(?:p12|pfx|pem|key|keystore|jks|crt|kdbx))(?:\/|$)/i.test(path))
    return '凭据类文件'
  if(/(^|\/)(?:node_modules|\.venv|\.local|\.terraform|\.cache|vendor)(\/|$)/i.test(path))return '依赖或缓存'
  if(/\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|tar|7z|bin|dll|exe|mp[34]|wav|ogg|sqlite|wasm|jar|class|psd)$/i.test(path))return '二进制文件'
  return ''
}
export function classifyContent(data:Buffer){
  if(!isUtf8(data)||data.includes(0))return '非 UTF-8 文本'
  const value=data.toString()
  if(/^version https:\/\/git-lfs\.github\.com\/spec\/v1/.test(value))return 'Git LFS 指针'
  if(/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value))return '含私钥标记'
  return ''
}
export async function treeEntries(repo:Repository,head:string){
  const raw=await repo.raw(['ls-tree','-r','-l','-z',head],'',{maxBuffer:32*MiB,timeout:60000})
  ensure(isUtf8(raw),'仓库含有非 UTF-8 文件路径')
  const result:Entry[]=[]
  for(const line of raw.toString().split('\0')){
    if(!line)continue
    const pos=line.indexOf('\t'),path=line.slice(pos+1)
    const [mode,type,oid,length]=line.slice(0,pos).split(/\s+/)
    ensure(pos>0&&/^[a-f0-9]{40}$/.test(oid),'无法读取 Git 文件清单')
    const size=Number(length)||0
    const reason=type!=='blob'||!['100644','100755'].includes(mode)?'链接或子模块':excluded(path)||(size>MiB?'文件超过 1 MiB':'')
    result.push({path,mode,oid,size,reason})
  }
  ensure(result.length>0&&result.length<=100000,'仓库快照需要包含 1 至 100000 个文件')
  return result
}

// Read raw blobs by object ID. File names never enter the batch protocol.
export async function* blobs(repo:Repository,entries:Entry[]){
  let i=0
  while(i<entries.length){
    const start=i
    let size=0
    while(i<entries.length&&i-start<1024&&size<4*MiB)size+=entries[i++].size
    const part=entries.slice(start,i)
    const raw=await repo.raw(['cat-file','--batch'],part.map(e=>e.oid+'\n').join(''),
      {maxBuffer:size+256*1024,timeout:60000})
    let offset=0
    for(const e of part){
      const end=raw.indexOf(10,offset)
      ensure(end>offset&&raw.toString('ascii',offset,end)===e.oid+' blob '+e.size,'Git 对象校验失败')
      const data=raw.subarray(end+1,end+1+e.size)
      offset=end+2+e.size
      ensure(data.length===e.size&&raw[offset-1]===10,'Git 对象不完整')
      yield {entry:e,data}
    }
    ensure(offset===raw.length,'Git 对象批次不匹配')
  }
}
export async function importRepo(store:Store,b:any){
  const info=await sourceInfo(store,b.source)
  const ref=info.branches.find(r=>r.branch===b.branch&&r.head===b.head)
  ensure(ref,'分支已变化，请重新读取仓库')
  const id='repo-'+randomUUID(),repo=mirror(store,id)
  await mkdir(repo.dir,{recursive:true})
  await repo.git(['init','--bare','--initial-branch=main','--template='])
  await repo.raw(['fetch','--no-tags','--no-write-fetch-head','--no-auto-maintenance','--no-recurse-submodules',
    '--',info.source,'refs/heads/'+ref.branch+':refs/heads/main'],'',{timeout:180000})
  const head=await repo.git(['rev-parse','refs/heads/main'])
  ensure(head===ref.head,'导入期间分支已变化，请重新读取')
  const entries=await treeEntries(repo,head)
  const project:GitProject={id,source:info.source,name:info.name,branch:ref.branch,github:info.github,initial:head,
    head,files:entries.length,bytes:entries.reduce((n,f)=>n+f.size,0),indexed:0,created:Date.now()}
  let total=0
  const indexed=new Map<string,Entry>()
  for(const f of entries)if(!f.reason&&!indexed.has(f.oid)){
    if(total+f.size>128*MiB){f.reason='索引达到 128 MiB 上限';continue}
    indexed.set(f.oid,f);total+=f.size
  }
  const save=store.db.prepare('INSERT INTO git_texts VALUES (?,?,?)')
  try{
    const pending:{oid:string;value:string}[]=[]
    const flush=()=>store.tx(()=>{for(const p of pending)save.run(id,p.oid,p.value);pending.length=0})
    for await(const {entry,data} of blobs(repo,[...indexed.values()])){
      entry.reason=classifyContent(data)
      if(!entry.reason)pending.push({oid:entry.oid,value:data.toString()})
      if(pending.length>=100)flush()
    }
    flush()
    store.tx(()=>{
      const row=store.db.prepare('INSERT INTO git_entries VALUES (?,?,?,?,?,?)')
      for(const e of entries){
        const reason=e.reason||indexed.get(e.oid)?.reason||''
        if(!reason)project.indexed++
        row.run(id,e.path,e.oid,e.mode,e.size,reason)
      }
      store.db.prepare('INSERT INTO git_projects VALUES (?,?,?)').run(id,project.created,JSON.stringify(project))
    })
  }catch(error){
    store.db.prepare('DELETE FROM git_texts WHERE project=?').run(id)
    throw error
  }
  return project
}

export function getEntry(store:Store,id:string,path:string){
  return store.db.prepare('SELECT path,oid,mode,size,reason FROM git_entries WHERE project=? AND path=?').get(id,path) as Entry|undefined
}
export function textOf(store:Store,id:string,oid:string){
  const value=store.db.prepare('SELECT content FROM git_texts WHERE project=? AND oid=?').get(id,oid)
  ensure(value&&typeof value.content==='string','文件内容不在授权索引中')
  return value.content
}
export function excerpt(value:string,offset:number,limit=8000){
  ensure(Number.isSafeInteger(offset)&&offset>=0&&offset<=value.length,'读取位置无效')
  const end=Math.min(offset+limit,value.length)
  return {text:value.slice(offset,end),offset,next:end<value.length?end:null,total:value.length}
}
export function browse(store:Store,id:string,b:any){
  const q=b.q??'',from=b.from??0,content=b.content===true
  ensure(typeof q==='string'&&q.length<=160&&Number.isInteger(from)&&from>=0&&from<100000,'查询条件无效')
  const needle=q.toLowerCase()
  ensure(!content||needle.trim(),'请输入搜索文字')
  const rows=store.db.prepare('SELECT path,oid,size,mode,reason FROM git_entries WHERE project=? ORDER BY path LIMIT -1 OFFSET ?')
  // Share hits and misses across paths pointing at the same blob, without
  // retaining full file content in memory for the lifetime of a search.
  const read=store.db.prepare('SELECT content FROM git_texts WHERE project=? AND oid=?')
  type Hit={snippet:string;offset:number;line:number}
  const seen=new Map<string,Hit|null>()
  function match(oid:string){
    if(seen.has(oid))return seen.get(oid)
    const value=read.get(id,oid)?.content
    ensure(typeof value==='string','索引缺失，请重新导入仓库')
    const pos=value.toLowerCase().indexOf(needle),offset=Math.max(0,pos-100)
    const hit=pos<0?null:{offset,snippet:value.slice(offset,pos+180),line:value.slice(0,pos).split('\n').length}
    seen.set(oid,hit)
    return hit
  }
  const results=[]
  let cursor=from
  for(const row of rows.iterate(id,from)){
    cursor++
    const f=row as Entry
    if(content){
      if(f.reason)continue
      const hit=match(f.oid)
      if(hit)results.push({...f,...hit})
    }else if(!needle||f.path.toLowerCase().includes(needle))results.push(f)
    if(results.length===60)return {results,next:cursor<100000?cursor:null}
  }
  return {results,next:null}
}
export function scopeFor(store:Store,id:string,selection:any):Scoped[]{
  ensure(Array.isArray(selection)&&selection.length>0&&selection.length<=300,'请选择 1 至 300 个文件')
  const paths=new Set<string>()
  let size=0
  const scope:Scoped[]=selection.map(f=>{
    ensure(typeof f?.path==='string'&&!excluded(f.path)&&['read','edit','create','delete'].includes(f.access),'文件路径或权限无效')
    const key=f.path.normalize().toLowerCase()
    ensure(!paths.has(key),'重复的授权路径')
    paths.add(key)
    const file=getEntry(store,id,f.path)
    if(f.access==='create'){
      ensure(!file,'新增路径已有文件')
      return {path:f.path,mode:'100644',oid:'',access:f.access}
    }
    ensure(file&&!file.reason,'不能授权此文件 · '+f.path)
    size+=file.size
    return {path:file.path,mode:file.mode,oid:file.oid,access:f.access}
  })
  ensure(size<=12*MiB,'检索授权范围合计最多 12 MiB')
  const writes=scope.filter(f=>f.access!=='read')
  ensure(writes.length&&writes.length<=32,'请选择 1 至 32 个可修改的文件')
  if(scope.some(f=>f.access==='create')){
    const existing=new Set<string>(),folders=new Set<string>()
    const add=(path:string)=>{
      const normalized=path.normalize().toLowerCase()
      existing.add(normalized)
      let i=normalized.indexOf('/')
      while(i>=0){folders.add(normalized.slice(0,i));i=normalized.indexOf('/',i+1)}
    }
    for(const row of store.db.prepare('SELECT path FROM git_entries WHERE project=?').iterate(id))add(String(row.path))
    for(const file of scope)if(file.access==='create'){
      const path=file.path.normalize().toLowerCase()
      ensure(!folders.has(path)&&!existing.has(path)&&path.split('/').every((_,i,a)=>!existing.has(a.slice(0,i).join('/'))),'新增文件和已有路径冲突')
      add(path)
    }
  }
  return scope
}

// These rows are advanced in the same transaction as the project head. Older
// text objects remain addressable for pinned searches and rollback.
export function advanceIndex(store:Store,p:GitProject,head:string,changes:Change[],texts:Map<string,string>){
  const save=store.db.prepare('INSERT OR IGNORE INTO git_texts VALUES (?,?,?)')
  for(const [oid,content] of texts)save.run(p.id,oid,content)
  for(const change of changes){
    const prev=getEntry(store,p.id,change.path)
    ensure((prev?.oid??'')===change.before,'文件版本冲突 · '+change.path)
    if(prev){
      store.db.prepare('DELETE FROM git_entries WHERE project=? AND path=?').run(p.id,change.path)
      p.files--;p.indexed--;p.bytes-=prev.size
    }
    if(change.after){
      const size=Buffer.byteLength(textOf(store,p.id,change.after))
      store.db.prepare("INSERT INTO git_entries VALUES (?,?,?,?,?,'')").run(p.id,change.path,change.after,change.mode,size)
      p.files++;p.indexed++;p.bytes+=size
    }
  }
  p.head=head
  store.db.prepare('UPDATE git_projects SET body=? WHERE id=?').run(JSON.stringify(p),p.id)
}
