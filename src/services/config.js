"use strict";
const {homedir}=require("node:os");
const {join,dirname}=require("node:path");
const fs=require("node:fs");

class LabError extends Error {}

const stateDir=join(homedir(),".local","state","tingxu-agent");
const configuredText=value=>typeof value==="string" && value.trim().length>0;

// 连接信息由操作员通过本机文件显式提供。录音、话术和凭据不属于仓库配置。
function readConfig({studio=false}={}) {
  const path=process.env.TINGXU_MODEL_CONFIG||join(stateDir,"model-config.local.json");
  let config;
  try {
    config=JSON.parse(fs.readFileSync(path,"utf8"));
  } catch {
    throw new LabError("无法读取本机模型配置，请检查 TINGXU_MODEL_CONFIG 指向的 JSON 或默认的 model-config.local.json。");
  }
  const {aliyun,qwen,deepseek,minimax,speaker,tenant,legacyProfile}=config??{};
  const textFields=(entry,fields)=>fields.every(field=>configuredText(entry?.[field]));
  const expected=(entry,provider,url)=>entry?.provider===provider && entry.url===url && configuredText(entry.model);
  const validLlm=deepseek ?
    !qwen && expected(deepseek,"deepseek","https://api.deepseek.com/v1") && configuredText(deepseek.key) &&
      deepseek.extra?.thinking?.type==="disabled":
    expected(qwen,"qwen","https://dashscope.aliyuncs.com/compatible-mode/v1") && configuredText(qwen.key) &&
      qwen.extra?.enable_thinking===false;
  if (!expected(aliyun,"aliyun","wss://nls-gateway-cn-shanghai.aliyuncs.com/ws/v1") ||
      !textFields(aliyun.extra,["accessKeyId","accessKeySecret","appkey"]) || !validLlm ||
      !expected(minimax,"minimax","wss://api.minimax.cn/ws/v1/t2a_v2_bidi") || !configuredText(minimax.key) ||
      !configuredText(speaker?.id) ||
      ![speaker.speed,speaker.pitch,speaker.volume].every(n=>Number.isFinite(n) && n>=0 && n<=100) ||
      tenant!==undefined && !configuredText(tenant))
    throw new LabError("本机模型配置不匹配，请核对识别、回复、合成和音色配置。回复模型仅填写一个。");
  const profile=studio?(tenant?{tenant}:null):
    legacyProfile?require("./profile").profileFor(legacyProfile):null;
  return {aliyun,qwen,deepseek,minimax,speaker,profile};
}

const defaultFile=join(homedir(),".local","state","tingxu-agent","usage.local.jsonl");

// 使用微元估算调用费用，包含已发起后失败或取消的请求。累计值只用于展示。
function usageMeter(file=defaultFile) {
  fs.mkdirSync(dirname(file),{recursive:true,mode:0o700});
  let cached, total=0,separator="";
  function used() {
    // 连续对练时避免在每个语音事件上重新解析全部历史。其他实例写入后重新核算。
    const stat=fs.statSync(file,{throwIfNoEntry:false});
    if (!stat || !stat.size) {separator="";return 0;}
    if (cached && cached.ino===stat.ino && cached.size===stat.size && cached.mtimeMs===stat.mtimeMs) return total;
    let sum=0;
    const content=fs.readFileSync(file,"utf8");
    separator=content.endsWith("\n")?"":"\n";
    for (const row of content.trimEnd().split("\n")) {
      let amount;
      try {amount=JSON.parse(row)?.amount;}
      catch {throw new LabError("体验账本异常，请检查本机记录。");}
      if (!Number.isSafeInteger(amount) || amount<=0 || !Number.isSafeInteger(sum+amount))
        throw new LabError("体验账本异常，请检查本机记录。");
      sum+=amount;
    }
    cached=stat;
    total=sum;
    return total;
  }
  return {
    estimatedYuan:()=>used()/1e6,
    record(kind,amount) {
      if (!Number.isSafeInteger(amount) || amount<=0)
        throw new LabError("调用估算金额无效。");
      const next=used()+amount;
      if (!Number.isSafeInteger(next)) throw new LabError("体验账本异常，请检查本机记录。");
      const fd=fs.openSync(file,"a",0o600);
      try {
        fs.writeFileSync(fd,separator+JSON.stringify({at:Date.now(),kind,amount})+"\n");
        separator="";
        fs.fsyncSync(fd);
        cached=fs.fstatSync(fd);
        total=next;
      } finally {fs.closeSync(fd);}
    }
  };
}
module.exports={usageMeter,readConfig,LabError};
