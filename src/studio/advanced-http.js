"use strict";

const {homedir}=require("node:os");
const {join}=require("node:path");
const {LabError}=require("../services/config");
const {createAdvancedPrompts}=require("./advanced-prompts");
const {modules}=require("./prompt-modules");
const {comparePhrase}=require("./prompt-replay");

const localState=join(homedir(),".local","state","tingxu-agent");

function json(res,status,data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff"});
  res.end(JSON.stringify(data));
}

async function payload(req,limit=550000) {
  if (Number(req.headers["content-length"])>limit) throw new LabError("试跑资料过大。");
  const data=[];
  let bytes=0;
  for await (const chunk of req) {
    if ((bytes+=chunk.length)>limit) throw new LabError("试跑资料过大。");
    data.push(chunk);
  }
  try {
    const value=JSON.parse(Buffer.concat(data).toString("utf8"));
    if (!value || typeof value!=="object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {throw new LabError("高级提示词请求格式有误。");}
}

function advancedPromptHttp(services,options) {
  const store=options.advancedPrompts??createAdvancedPrompts({directory:join(localState,"demo-advanced-prompts"),
    roleIds:options.scenarios.map(role=>role.id),moduleIds:modules.map(module=>module.id)});
  let trialRunning=false;
  const actions=new Map([
    ["save",store.save],["activate",store.activate],["rollback",store.rollback],
  ]);
  async function handler(req,res,host) {
    const url=new URL(req.url,"http://"+host);
    if (req.headers.host!==host || url.pathname!=="/advanced-prompts") return;
    const role=url.searchParams.get("role");
    const view=()=>({modules,state:store.read(role)});
    try {
      if (req.method==="GET") return json(res,200,view());
      if (req.method!=="POST" || req.headers.origin!=="http://"+host ||
          req.headers["content-type"]!=="application/json") return json(res,405,{error:"请在本机听序工作台提交。"});
      const input=await payload(req);
      if (actions.has(input.action)) {
        actions.get(input.action)(role,input);
        return json(res,200,view());
      }
      if (input.action!=="compare" || !input.dial || input.dial.scenarioId!==role)
        throw new LabError("请选择当前岗位及有效的试跑录音。");
      if (trialRunning) return json(res,409,{error:"已有对照试跑在运行，请等待其完成。"});
      const pair=store.beginTrial(role,input);
      const abort=new AbortController();
      const cancel=()=>abort.abort();
      res.once("close",cancel);
      trialRunning=true;
      try {
        const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(90000)]);
        const compare=options.comparePhrase??comparePhrase;
        const comparison=await compare(services,input,pair,options,signal);
        signal.throwIfAborted();
        if (comparison.ready) store.finishTrial(role,pair);
        return json(res,200,{...view(),comparison});
      } finally {
        trialRunning=false;
        store.cancelTrial(pair.trialId);
        res.removeListener("close",cancel);
      }
    } catch (error) {
      const status=error.statusCode??(error instanceof LabError?400:error.name==="TimeoutError"?504:500);
      return json(res,status,{error:status===500?"本机高级提示词服务异常。":status===504?"录音试跑超时，请重试。":error.message});
    }
  }
  return {store,handler};
}

module.exports={advancedPromptHttp,json,payload};
