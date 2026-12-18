"use strict";
const http=require("node:http");
const {readFileSync}=require("node:fs");
const {join,basename}=require("node:path");
const {WebSocketServer,WebSocket}=require("ws");
const {usageMeter,readConfig,LabError}=require("../../src/services/config");
const {providers}=require("../../src/services/providers");
const calls=require("../../src/session/session");
const {loadScenarios,defaults}=require("../../src/studio/settings");
const {openStudio}=require("../../src/agent/decision");
const {advancedPromptHttp,json,payload}=require("../../src/studio/advanced-http");
const {turnCorrectionHttp}=require("../../src/studio/correction-http");
const {deriveReplyRule}=require("../../src/studio/reply-revision");
const {explainReply}=require("../../src/studio/reply-explanation");

let appearance;
function appearanceAssets() {
  appearance??=require("esbuild").buildSync({
    entryPoints:[join(__dirname,"../../src/client/studio/react-bits/appearance.jsx")],
    bundle:true,write:false,minify:true,jsx:"automatic",platform:"browser",target:"es2022",
    define:{"process.env.NODE_ENV":"\"production\""},outdir:"appearance",
    legalComments:"inline"
  }).outputFiles;
  return appearance;
}

// 培养与通话互相独立。教学只产生待确认建议，不写入租户或当前通话。
async function suggest(req,res,services) {
  const {coach}=require("../../src/studio/coach");
  const abort=new AbortController(),cancel=()=>abort.abort();
  res.once("close",cancel);
  try {
    const data=[];
    let size=0;
    for await (const chunk of req) {
      if ((size+=chunk.length)>32000) return json(res,413,{error:"指导内容过长。"});
      data.push(chunk);
    }
    let input;
    try {input=JSON.parse(Buffer.concat(data).toString("utf8"));}
    catch {return json(res,400,{error:"对话培养请求格式有误。"});}
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(25000)]);
    const result=await coach(services,input,signal);
    signal.throwIfAborted();
    json(res,200,result);
  } catch (err) {
    if (abort.signal.aborted) return;
    if (err?.name==="TimeoutError") json(res,504,{error:"生成建议超时，指导内容已保留，请重试。"});
    else if (err instanceof LabError) json(res,err.statusCode??400,{error:err.message});
    else json(res,502,{error:"没有收到培养模型的可用结果，指导内容已保留，请重试。"});
  } finally {res.removeListener("close",cancel);}
}

// 带教模型只提炼应用条件。示范原文与写入草稿都由当前浏览器持有。
async function replyRevision(req,res,services) {
  const abort=new AbortController(),cancel=()=>abort.abort();
  res.once("close",cancel);
  try {
    const input=await payload(req,8192);
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(65000)]);
    const result=await deriveReplyRule(services,input,signal);
    signal.throwIfAborted();
    json(res,200,result);
  } catch (err) {
    if (abort.signal.aborted) return;
    if (err?.name==="TimeoutError") json(res,504,{error:"深度思考超时，示范已保留，请重试。"});
    else if (err instanceof LabError) json(res,err.statusCode??400,{error:err.message});
    else json(res,502,{error:"提炼模型没有返回可用结果，示范已保留，请重试。"});
  } finally {res.removeListener("close",cancel);}
}

async function replyExplanation(req,res,services) {
  const abort=new AbortController(),cancel=()=>abort.abort();
  res.once("close",cancel);
  try {
    let input;
    try {input=await payload(req,30000);}
    catch (err) {
      if (err instanceof LabError) return json(res,400,{error:"回复排查资料过长或请求格式有误。"});
      throw err;
    }
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(25000)]);
    const result=await explainReply(services,input,signal);
    signal.throwIfAborted();
    json(res,200,result);
  } catch (err) {
    if (abort.signal.aborted) return;
    if (err?.name==="TimeoutError") json(res,504,{error:"回复排查超时，请重试。"});
    else if (err instanceof LabError) json(res,err.statusCode??400,{error:err.message});
    else json(res,502,{error:"回复排查未收到有效结果，请重试。"});
  } finally {res.removeListener("close",cancel);}
}

function serverFor(services,{studio=false,expressive=true,scenarios=studio?loadScenarios(services.profile):[],advancedPrompts,comparePhrase,suggestCorrection,assessCorrectionTrial}={}) {
  const fixedSpeech=studio?require("../../src/media/audio").fixedSpeechCache():null;
  const openingPlans=studio?require("../../src/agent/question").openingPlans():null;
  // 默认重新核对所有短答，避免模型把预测的客户状态直接当成事实。逐字匹配仅供回放对照。
  const planningMode=studio?require("../../src/agent/question").planningMode(process.env.TINGXU_PLANNING??"semantic"):null;
  const missionMode=studio?require("../../src/agent/mission").missionMode(process.env.TINGXU_MISSION):null;
  const advanced=studio?advancedPromptHttp(services,{scenarios,missionMode,expressive,advancedPrompts,comparePhrase}):null;
  const correction=advanced?turnCorrectionHttp(services,advanced.store,{scenarios,missionMode,planningMode,expressive,
    suggestCorrection,assessCorrectionTrial}):null;
  const assets=["index.html","client.js","capture.js","vad.js","style.css"];
  if (studio) assets.push("studio/studio.html","studio/studio.css","studio/studio.js","studio/call-log.js","studio/call-log.css","studio/score.css","studio/score.js",
    "studio/advanced-prompts.js","studio/advanced-prompts.css","studio/turn-correction.js","studio/turn-correction.css",
    "studio/revise-reply.js","studio/revise-reply.css","studio/reply-reason.js","studio/studio-appearance.css","studio/studio-dialogs.css",
    "studio/reference-edit.js","studio/reference-guide.js","studio/reference-guide.css");
  const files=new Map(assets.map(file=>[
    "/"+basename(file),{data:readFileSync(join(__dirname,"../../src/client",file)),
      type:({"html":"text/html","js":"text/javascript","css":"text/css"})[file.split(".")[1]]+"; charset=utf-8"}]));
  for (const file of appearanceAssets()) {
    const css=file.path.endsWith(".css"),ext=css?"css":"js";
    files.set("/react-bits."+ext,{data:file.contents,type:(css?"text/css":"text/javascript")+"; charset=utf-8"});
  }
  files.set("/",files.get(studio?"/studio.html":"/index.html"));
  if (studio) {files.delete("/index.html");files.set("/studio",files.get("/studio.html"));}
  const host=()=>"127.0.0.1:"+server.address().port;
  const server=http.createServer((req,res)=>{
    if (correction && req.url==="/turn-correction" && req.headers.host===host())
      return void correction.handler(req,res,host());
    if (advanced && req.headers.host===host() &&
        (req.url==="/advanced-prompts" || req.url.startsWith("/advanced-prompts?")))
      return void advanced.handler(req,res,host());
    if (studio && req.url==="/coach" && req.headers.host===host() && req.method!=="GET") {
      if (req.method!=="POST" || req.headers.origin!=="http://"+host() || req.headers["content-type"]!=="application/json")
        return json(res,405,{error:"请在本机听序工作台提交指导。"});
      return void suggest(req,res,services);
    }
    if (studio && req.url==="/reply-revision" && req.headers.host===host()) {
      if (req.method!=="POST" || req.headers.origin!=="http://"+host() || req.headers["content-type"]!=="application/json")
        return json(res,405,{error:"请在本机工作台提炼规则。"});
      return void replyRevision(req,res,services);
    }
    if (studio && req.url==="/reply-explanation" && req.headers.host===host()) {
      if (req.method!=="POST" || req.headers.origin!=="http://"+host() || req.headers["content-type"]!=="application/json")
        return json(res,405,{error:"请在本机工作台排查回复。"});
      return void replyExplanation(req,res,services);
    }
    const file=files.get(req.url);
    if (!file || req.headers.host!==host() || req.method!=="GET") return res.writeHead(404).end();
    res.writeHead(200,{"Content-Type":file.type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
      "Referrer-Policy":"no-referrer","Permissions-Policy":"microphone=(self), camera=()",
      "Content-Security-Policy":"default-src 'self'; connect-src 'self' ws://"+host()+
        (studio?"; media-src 'self' blob:":"")+"; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"});
    res.end(file.data);
  });
  const wss=new WebSocketServer({noServer:true,maxPayload:8192,perMessageDeflate:false});
  const studioWs=new WebSocketServer({noServer:true,maxPayload:160*1024,perMessageDeflate:false});
  if (correction) server.once("close",correction.close);
  server.on("upgrade",(req,socket,head)=>{
    const training=studio && req.url==="/studio/session";
    const mode=training?"studio":req.url.slice(6);
    if ((!training && (studio || !req.url.startsWith("/talk/") || !calls.roles.has(mode))) || req.headers.host!==host() ||
        req.headers.origin!=="http://"+host() || wss.clients.size+studioWs.clients.size>=6) return socket.destroy();
    (training?studioWs:wss).handleUpgrade(req,socket,head,ws=>{
      const publish=event=>{
        if (ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(event));
      };
      const scope=training?services.withTrace(publish):services;
      if (training) {
        scope.scenarios=scenarios;
        scope.correction=correction;
        scope.secondAsr=services.secondAsr;
        scope.defaults=defaults;
        scope.fixedSpeech=fixedSpeech;
        scope.questionPlans=true;
        scope.expressive=expressive;
        scope.planningMode=planningMode;
        scope.missionMode=missionMode;
        scope.openingPlans=openingPlans;
        scope.openStudio=msg=>{
          if (!scenarios.some(role=>role.id===msg.scenarioId)) throw new LabError("请先选择一个岗位。");
          const promptSnapshot=advanced.store.snapshot(msg.scenarioId);
          return openStudio({...scope,promptSnapshot,missionMode:msg.ledger===true?"ledger":missionMode},msg);
        };
      }
      const call=calls.session(mode,scope,publish);
      ws.on("message",(buf,binary)=>{
        try { call.receive(binary?buf:JSON.parse(buf)); }
        catch {ws.close(1008);}
      }).on("close",call.close).on("error",call.close);
    });
  });
  return server;
}
module.exports={serverFor};
async function start() {
  let second;
  try {
    const meter=usageMeter();
    const studio=process.argv.includes("--studio");
    const services=providers(readConfig({studio}),meter);
    const estimate=meter.estimatedYuan();
    const port=studio?18764:18763;
    if (studio && process.env.TINGXU_SECOND_ASR_MODEL) {
      second=require("../../src/services/second-asr").openSecondAsr({
        model:process.env.TINGXU_SECOND_ASR_MODEL,python:process.env.TINGXU_SECOND_ASR_PYTHON
      });
      await second.ready;
      services.secondAsr=second;
      console.log("本机独立复听已就绪。");
    }
    serverFor(services,{studio}).once("close",()=>second?.close()).on("error",err=>{
      second?.close();
      console.error(err.code==="EADDRINUSE"?port+" 已有服务，请检查现有入口。":"无法启动本机服务。");
      process.exitCode=1;
    }).listen(port,"127.0.0.1",()=>console.log("听序 http://127.0.0.1:"+port+"/ · "+services.models+" · 累计估算 "+estimate.toFixed(3)+" 元 · 不设预算上限"));
  } catch (error) {
    second?.close();
    if (second) console.error("请检查本机复听模型目录和 Python 环境。");
    console.error(error instanceof LabError?error.message:"启动失败，请检查本机模型配置和体验账本。");
    process.exitCode=1;
  }
}
if (require.main===module) void start();
