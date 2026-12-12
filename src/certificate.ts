import { existsSync,readFileSync,writeFileSync } from 'node:fs'
import { join,delimiter,isAbsolute } from 'node:path'
import { spawnSync } from 'node:child_process'
import { localAddress } from './link.ts'

export function certificate(dir:string,host:string){
  if(!localAddress(host))throw Error('请选择本机的私有 IPv4 地址')
  const file=join(dir,'device-'+host+'.pem')
  if(!existsSync(file)){
    const paths=(process.env.PATH??'').split(delimiter).filter(p=>isAbsolute(p))
    const git=paths.map(p=>join(p,'..','usr','bin','openssl.exe')).find(p=>existsSync(p))
    const exe=process.env.A2A_OPENSSL||(process.platform==='win32'&&git?git:'openssl')
    const out=spawnSync(exe,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
      '-nodes','-days','365','-subj','/CN=A2A-Worker','-addext','subjectAltName=IP:'+host,
      '-keyout','-','-out','-'],{windowsHide:true,timeout:12000,encoding:'utf8'})
    if(out.status!==0||!out.stdout.includes('BEGIN CERTIFICATE'))throw Error('无法创建证书，请安装 OpenSSL 或指定 A2A_OPENSSL')
    writeFileSync(file,out.stdout,{mode:0o600,flag:'wx'})
  }
  const pem=readFileSync(file,'utf8')
  const cert=pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0]
  if(!cert)throw Error('设备证书无效')
  return {cert,key:pem}
}
