"use strict";

const {BlockList,isIPv4}=require("node:net");
const {Pool}=require("undici");
const {LabError}=require("./config");

const deepSeekHost="api.deepseek.com";
const deepSeekCompletion="https://"+deepSeekHost+"/v1/chat/completions";
const nonPublic=new BlockList();
for (const [address,prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
  ["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3]])
  nonPublic.addSubnet(address,prefix,"ipv4");

class OperatorModelError extends LabError {
  constructor(message,statusCode=502) {
    super(message);
    this.statusCode=statusCode;
  }
}

function beforeSend(error) {
  const cause=error?.cause??error;
  if (Array.isArray(cause?.errors) && cause.errors.length) return cause.errors.every(beforeSend);
  if (cause?.syscall==="connect" && (cause.code==="ETIMEDOUT" || cause.code==="ECONNRESET")) return true;
  return ["UND_ERR_CONNECT_TIMEOUT","EAI_AGAIN","ENOTFOUND","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH"].includes(cause?.code);
}

async function alternateDeepSeek(signal) {
  // 只查询 DeepSeek 的公开域名。模型请求仍使用原域名、证书和 HTTPS。
  const timeout=AbortSignal.timeout(5000);
  const answer=await fetch("https://cloudflare-dns.com/dns-query?name="+deepSeekHost+"&type=A",{
    signal:signal?AbortSignal.any([signal,timeout]):timeout,
    redirect:"error",headers:{Accept:"application/dns-json"}
  });
  if (!answer.ok) {
    await answer.body?.cancel();
    throw new Error("辅助域名解析未成功");
  }
  const data=await answer.json();
  const records=data?.Status===0 && Array.isArray(data.Answer)?data.Answer:[];
  const normalize=name=>typeof name==="string"?name.toLowerCase().replace(/\.$/u,""):"";
  const names=new Set([deepSeekHost]);
  for (let jump=0;jump<8;jump++) {
    const size=names.size;
    for (const record of records) {
      const target=normalize(record?.data);
      if (record?.type===5 && names.has(normalize(record.name)) && /^[a-z\d.-]+$/u.test(target)) names.add(target);
    }
    if (size===names.size) break;
  }
  const endpoints=records.filter(record=>record?.type===1 && names.has(normalize(record.name)) &&
    isIPv4(record.data) && !nonPublic.check(record.data,"ipv4"));
  if (!endpoints.length) throw new Error("辅助域名解析没有可用结果");
  const addresses=endpoints.slice(0,4).map(record=>({address:record.data,family:4}));
  const dispatcher=new Pool("https://"+deepSeekHost,{connections:1,connectTimeout:4500,connect:{
    lookup(hostname,options,callback) {
      if (hostname!==deepSeekHost) return callback(new Error("域名与当前提炼模型不匹配"));
      if (options.all) callback(null,addresses);
      else callback(null,addresses[0].address,4);
    }
  }});
  return dispatcher;
}

async function fetchOperatorModel(url,request,label) {
  const {signal}=request;
  try {
    return {response:await fetch(url,request)};
  } catch (error) {
    signal?.throwIfAborted();
    // 只在尚未送出正文时重试。HTTP 失败或已经断开的请求不重复提交。
    if (!beforeSend(error)) throw new OperatorModelError(label+"连接中断，请重试。");
  }

  let route;
  try {
    if (url===deepSeekCompletion) route=await alternateDeepSeek(signal);
    signal?.throwIfAborted();
    const response=await fetch(url,route?{...request,dispatcher:route}:request);
    return {response,release:route?()=>void route.destroy():undefined};
  } catch (error) {
    if (route) await route.destroy();
    signal?.throwIfAborted();
    throw new OperatorModelError("暂时连不上"+label+"，请稍后重试。");
  }
}

module.exports={fetchOperatorModel,OperatorModelError};
