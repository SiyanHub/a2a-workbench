import { isIPv4 } from 'node:net'
import { request } from 'node:https'
import { X509Certificate } from 'node:crypto'

export type Link={host:string;port:number;cert:string}
export type Invite=Link & {code:string}
export type Registration=Link & {token:string;engine:string;binding:string;id:string}
export type Ticket={goal:string;job:string;token:string}
export type Assignment={ticket:Ticket;skill:string;prompt:string}

export function localAddress(host:string){
  return isIPv4(host)&&/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
}
export function parseInvite(input:string):Invite{
  try{
    const {host,port,cert,code}=JSON.parse(Buffer.from(input.trim(),'base64url').toString())
    if(localAddress(host)&&Number.isInteger(port)&&port>=1024&&port<=65535&&
      typeof code==='string'&&/^[\w-]{32}$/.test(code)&&typeof cert==='string'&&new X509Certificate(cert).checkIP(host))
      return {host,port,cert,code}
  }catch{}
  throw Error('配对码格式错误，请重新复制')
}
export class LinkError extends Error{
  status:number
  constructor(status:number){super('设备接口返回 '+status);this.status=status}
}
export function post(link:Link,path:string,body:object,token?:string,signal?:AbortSignal):Promise<any>{
  return new Promise((resolve,reject)=>{
    const req=request({method:'POST',host:link.host,port:link.port,path,agent:false,
      ca:link.cert,minVersion:'TLSv1.2',rejectUnauthorized:true,
      headers:{'content-type':'application/json',...token?{authorization:'Bearer '+token}:{}},
      signal:AbortSignal.any([AbortSignal.timeout(8000),...(signal?[signal]:[])])
    },res=>{
      const parts:Buffer[]=[]
      let size=0
      res.on('error',reject)
      res.on('data',part=>{
        if((size+=part.length)>2_000_000)res.destroy(Error('响应过大'))
        else parts.push(part)
      })
      res.on('end',()=>{
        if(res.statusCode!==200)return reject(new LinkError(res.statusCode??500))
        try{resolve(JSON.parse(Buffer.concat(parts).toString()))}catch{reject(Error('响应格式错误'))}
      })
    })
    req.on('error',reject)
    req.end(JSON.stringify(body))
  })
}
