import { createServer } from 'node:http'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs'
import { createApp } from '../src/app.ts'
import { simulated,repairMock } from './fixture.ts'
const live=process.argv.includes('--live')
const dir=mkdtempSync(join(tmpdir(),'a2a-browser-'))
const shots=resolve('.local/screens')
mkdirSync(shots,{recursive:true})
const port=live?4737:4773
const extension=createServer((req,res)=>{
  assert.equal(req.url,'/health')
  res.end(JSON.stringify({engine:'extractor',ready:true}))
})
if(!live){
  await new Promise<void>(resolve=>extension.listen(0,'127.0.0.1',resolve))
  const address=extension.address()
  assert(address&&typeof address==='object')
  writeFileSync(join(dir,'agents.json'),JSON.stringify([{engine:'extractor',kind:'http',name:'本机摘录员',port:address.port,skills:['text.extract']}]))
}
const textMock=simulated(1),codingMock=repairMock(true)
const app=live?null:createApp(dir,{port,call:input=>input.prompt.includes('price.ts')?codingMock(input):textMock(input),health:async()=>[
  {engine:'codex',installed:true,ready:true,status:'已登录',version:'mock'},
  {engine:'claude',installed:true,ready:true,status:'已登录',version:'mock'}
]}).app
if(app)await app.listen({host:'127.0.0.1',port})
const browser=await chromium.launch({channel:'chrome',headless:true})
const errors:string[]=[]
try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}})
  page.setDefaultTimeout(6000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',e=>{if(['error','warning'].includes(e.type()))errors.push(e.text())})
  await page.goto('http://127.0.0.1:'+port+'/',{waitUntil:'domcontentloaded'})
  const click=async(s:string)=>page.locator(s).first().click()
  const action=async(a:string)=>click('[data-do="'+a+'"]')
  await page.locator('.person').first().waitFor({state:'attached'})
  if(!live){
    await action('new')
    await action('example')
    assert.equal(await page.locator('[name=member]:checked').count(),2)
    assert.equal(await page.locator('[name=member]').count(),3)
    assert.equal(await page.locator('[value=extractor]').isChecked(),false)
    assert.equal(await page.locator('#lead option').count(),2)
    await page.locator('#name').fill('模拟与安全 <img src=x onerror="alert(1)">')
    await page.locator('#source').fill('样例 <script>alert(1)</script>')
    await click('#submit')
    await page.locator('.headline .delivered').waitFor()
    assert(await page.locator('h1').innerText().then(x=>x.includes('<img')))
    assert.equal(await page.locator('img').count(),0)
    await page.reload()
  }
  await page.locator('.headline .delivered').waitFor()
  await page.locator('.taskLine').first().waitFor()
  assert.equal(await page.locator('.taskLine .tag.accepted').count(),3)
  await page.locator('.person').first().waitFor({state:'attached'})
  for(const width of [1440,1024,820,390,320]){
    await page.setViewportSize({width,height:width===1440?1000:880})
    const check=async()=>{
      const sizes=await page.evaluate(()=>[document.documentElement.scrollWidth,window.innerWidth])
      assert(sizes[0]<=sizes[1],JSON.stringify(sizes))
    }
    await action('overview')
    await check()
    if(live&&(width===1440||width===390))await page.screenshot({path:join(shots,'overview-'+width+'.png'),fullPage:true})
    await action('kanban')
    await check()
    await click('.ticket')
    await page.locator('#drawer[open]').waitFor()
    assert(await page.locator('#drawer .criterion.pass').count()>0)
    await page.keyboard.press('Escape')
    await action('history')
    if(!live){
      assert.equal(await page.locator('.meter').count(),2)
      assert((await page.locator('.usage').innerText()).includes('未提供'))
    }
    await check()
    await action('source')
    await check()
    if(!live)assert((await page.locator('.raw').nth(1).innerText()).includes('<script>'))
    await action('new')
    await action('example')
    assert((await page.locator('#source').inputValue()).includes('[P1]'))
    const overflow=await page.locator('#compose').evaluate(el=>el.scrollWidth>el.clientWidth+1)
    assert(!overflow,'表单超出边界 '+width)
    await page.keyboard.press('Escape')
    if(!live){
      if(width<=1030)await action('menu')
      await action('connect')
      await check()
      assert((await page.locator('.skillList').first().innerText()).includes('资料提取'))
      if(width<=1030)await action('menu')
      await action('devices')
      await page.locator('#listen-host').waitFor()
      assert.equal(await page.locator('#listen-host').inputValue(),'127.0.0.1')
      await check()
      if(width<=1030)await action('menu')
      await action('board')
    }
    console.log('OK viewport',width)
  }
  await page.setViewportSize({width:1360,height:920})
  await action('overview')
  const pending=page.waitForEvent('download')
  await click('.headline a[download]')
  const file=await pending
  assert(readFileSync(await file.path(),'utf8').includes('[P1]'))
  if(!live){
    await click('[data-key=risks]')
    assert.equal(await page.locator('.ver').count(),2)
    await click('[data-ver="0"]')
    assert.equal(await page.locator('#drawer .criterion.fail').count(),1)
    await page.keyboard.press('Escape')
  }
  await action('connect')
  await page.locator('.connect .panel').first().waitFor()
  if(!live){
    await action('devices')
    await action('listen')
    await action('invite')
    await page.locator('[data-do=copy-invite]').waitFor()
    await action('withdraw')
    await page.locator('[data-do=copy-invite]').waitFor({state:'detached'})
    page.once('dialog',d=>d.accept())
    await action('disconnect')
    await page.locator('#listen-host').waitFor()
  }
  await action('files')
  await click('.library button')
  await page.locator('.filecard').waitFor()
  if(!live){
    await action('new')
    await action('repair-example')
    await page.locator('#project-files').setInputFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('<img src=x>')})
    await page.locator('.sourceRow').nth(2).waitFor()
    assert.equal(await page.locator('.sourceRow input:checked').count(),1)
    assert.equal(await page.locator('.sourceRow img').count(),0)
    await click('#submit')
    await page.locator('.headline .approval').waitFor({timeout:25000})
    assert((await page.locator('.diff').innerText()).includes('n-discount'))
    assert.equal(await page.locator('.testGrid section').count(),2)
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:900})
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'代码审批页面超宽 '+width)
      if(width!==390)await page.screenshot({path:join(shots,'approval-'+width+'.png'),fullPage:true})
    }
    await page.reload()
    await page.locator('.headline .approval').waitFor()
    page.once('dialog',d=>d.accept())
    await action('approve')
    await page.locator('.headline .delivered').waitFor()
    const zip=page.waitForEvent('download')
    await click('.headline a[download]')
    assert.equal((await zip).suggestedFilename(),'project.zip')
    page.once('dialog',d=>d.accept())
    await action('rollback')
    await page.locator('.headline .rolledBack').waitFor()
    console.log('OK project upload / diff / approval / ZIP / rollback')
  }
  assert.deepEqual(errors,[])
  console.log('OK '+(live?'live read-only':'mock submit')+' / evidence / downloads / files / connections')
}finally{await browser.close();if(app){extension.close();await app.close()}}
