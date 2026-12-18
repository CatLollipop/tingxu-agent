"use strict";
const {LabError}=require("../services/config");
const {voiceContext,recognize}=require("./voice-input");
const {studioSession}=require("./studio-session");

// 一条本机连接一通。录音、异步理解、播放分别有自己的生命周期，播放中也持续接收上行。
function session(mode,services,publish) {
  if (mode==="studio") return studioSession(services,publish);
  const {createCaller,roles}=require("../legacy/outbound");
  const {studioBrief}=require("../studio/brief");
  if (!roles.has(mode)) throw new LabError("未知练习岗位。");
  let caller=createCaller(mode,services);
  let agent=caller.agent;
  let timeout,drafting;
  let active=false,closed=false,record=null,output=null,reminder=null;
  let speechId=0,seq=0,sideId=1000000,thinking=false;
  const inputs=[],pending=[];
  function send(type,fields={}) {
    if (!closed) publish({type,...fields});
  }
  function status() {
    const {ledger,pending}=agent.conversation.snapshot();
    const {interest,stop,started,presented,goal}=ledger.mission||{};
    const uncertain=!!(presented && !interest && !stop && ledger.interest.findLast(i=>i.service===goal)?.answer==="待核");
    const intent=interest?.withdrawnAt?"已撤回"+goal+"意向":interest?.review?"意向待核实":
      interest?"愿意"+goal+"，未办理":stop?"停止推介":uncertain?goal+"意向待核实":presented?"已邀请"+goal+"，待确认":
        started?"邀请未播完":"尚未确认";
    const tasks=pending.map(t=>t.reason==="confirmInterest"?goal+"意向待核实":t.field||"其他");
    if (uncertain) tasks.push(goal+"意向待核实");
    // 已经同意顾问联系仍不代表客户的问题已经解决。
    const followUp=caller.followUp?.();
    if (followUp) tasks.push("待门店"+followUp);
    send("state",{intent:caller.progress?.()||intent,pending:[...new Set(tasks)].join("、")||"暂无",estimatedYuan:services.meter.estimatedYuan(),ended:agent.state.ended});
  }
  function interrupt() {
    const p=output;
    if (!p) return;
    output=null;
    p.controller.abort();
    if (p.core) agent.dispatch({type:"playbackFailed",id:p.id});
    else if (p.started) agent.conversation.observe({id:p.id,text:p.text,receipt:"interrupted"});
    if (p.started) caller.remember("听序被打断，未完整播出",p.text);
    send("cut",{id:p.id});
  }
  function failure(err) {
    if (closed) return;
    interrupt();
    if (agent.state.current) agent.dispatch({type:"playbackFailed",id:agent.state.current.id});
    send("error",{message:err instanceof LabError?err.message:"服务响应异常，请重试或重新接通。"});
    status();
  }
  function play({id=++sideId,text},ms,info,ending=false,core=false) {
    if (!active || closed) return;
    const p=output={id,text,controller:new AbortController(),started:false,first:false,tail:false,core,ending};
    const t=performance.now();
    const {style,prepared}=core && caller.last() || {};
    send("synth",{ms,info,prepared});
    async function run() {
      await services.speak(text,p.controller.signal,pcm=>{
        if (closed || output!==p) return;
        const part={id,pcm:pcm.toString("base64")};
        if (!p.first) {
          p.first=true;
          send("audio",{...part,text,rate:24000,ms:Math.round(performance.now()-t)});
          status();
        } else send("chunk",part);
      },style);
      if (closed || output!==p) return;
      if (!p.first) throw new LabError("合成未返回可播放的语音。");
      p.tail=true;
      send("tail",{id});
    }
    run().catch(err=>{if (!closed && output===p) failure(err);});
  }
  function receipt(type,id) {
    const p=output;
    if (!p || id!==p.id || !p.first) return;
    if (type==="abort") interrupt();
    else if (type==="play" && !p.started) {
      p.started=true;
      if (p.core) agent.dispatch({type:"play",id});
    } else if (type==="done" && p.started && p.tail) {
      output=null;
      const invitation=!!(p.core && agent.state.current?.job?.guidance?.invitation);
      if (p.core) agent.dispatch({type:"done",id});
      else agent.conversation.observe({id,text:p.text,receipt:"done"});
      caller.remember("听序",p.text,invitation);
      if (p.opening && !inputs.length && !pending.length && !thinking && services.profile) {
        reminder=setTimeout(()=>{
          if (!closed && active && !inputs.length && !thinking && !output)
            play({text:"喂，您现在方便说话吗？"},0,"开场后无应答");
        },services.profile.wait*1000);
        reminder.unref();
      }
      if (p.ending && !inputs.length && !pending.length) {
        active=false;
        agent.dispatch({type:"hangup"});
      }
    }
    status();
  }
  function hold(kind,ms,info) {
    const delay=kind==="wait"?12000:2600;
    send("listen",{ms,info:info||"等客户继续说"});
    reminder=setTimeout(()=>{
      if (active && !closed && !inputs.length && !thinking && !output)
        play({text:kind==="wait"?"您那边现在方便继续聊吗？":"您接着说，我在听。"},0,"等待续说");
    },delay);
    reminder.unref();
  }
  // 新终稿不会被上一次的模型请求或合成挡掉。保留上一次已收的问题，淘汰来不及播的旧回答。
  async function decide() {
    if (thinking || closed || !active || inputs.length || !pending.length) return;
    const batch=pending.splice(0);
    const text=batch.map(seg=>seg.text).join("，");
    if (batch.length>1) for (const seg of batch) seg.preview?.cancel();
    drafting=batch.length===1?batch[0].preview:null;
    const revision=seq;
    const t=performance.now();
    thinking=true;
    caller.clear({draft:drafting?.finish(text),prosody:batch.at(-1).prosody});
    try {
      await agent.dispatch({type:"final",speechId:++speechId,text});
      if (closed) return;
      const reply=agent.state.current;
      if (revision!==seq) {
        if (reply) agent.dispatch({type:"playbackFailed",id:reply.id});
        return;
      }
      const ms=Math.round(performance.now()-t);
      const {info,hold:kind,ending,warning}=caller.last()||{};
      if (warning) send("warning",{message:"答复待核 · "+warning});
      if (reply?.kind==="recovery") {
        send("warning",{message:"本轮语义未通过校验，已保留待核事项。"});
        play(reply,ms,"待核对，暂不邀约",false,true);
      } else if (reply) play(reply,ms,info,ending,true);
      else if (kind) hold(kind,ms,info);
      else play({text:"我在听，您希望我先了解哪一点？"},ms,"核对需求");
      status();
    } catch (err) {
      if (revision===seq) failure(err);
    } finally {
      drafting?.cancel();
      drafting=null;
      thinking=false;
      if (!closed && pending.length) void decide();
    }
  }
  // 每个语音段独立等正式终稿，回调乱序时仍按客户开口顺序进入对话。无有效声音时恢复被暂缓的播放。
  function drain() {
    let inputId;
    while (inputs[0]?.ready) {
      const seg=inputs.shift();
      inputId=seg.inputId;
      if (!seg.text || seg.error) seg.preview?.cancel();
      if (seg.error) {
        send("warning",{message:seg.error instanceof LabError?seg.error.message:"识别中断，未使用临时转写。"});
      } else if (seg.text) {
        clearTimeout(reminder);
        send("customer",{text:seg.text,asrMs:seg.asrMs,inputId});
        // 对方在陈述中短暂附和时，保留未播完的内容。问句、否定和同意一律走正式判定。
        if (output?.started && !output.ending && !output.opening && !/[?？]/u.test(output.text) &&
            seg.prosody?.durationMs<550 && /^[嗯唔呃]{1,2}[。，,.]*$/u.test(seg.text)) {
          seg.preview?.cancel();
          continue;
        }
        interrupt();
        seq++;
        pending.push(seg);
      }
    }
    if (inputs.length) return;
    send("resume",{busy:thinking || !!pending.length,inputId});
    void decide();
  }
  function listen(inputId,previewAtPause) {
    if (record || inputs.length>3) return;
    clearTimeout(reminder);
    const seg=record={inputId,previewAtPause};
    const prepare=caller.preview && !thinking && !output && !inputs.length && !pending.length
      ?(...args)=>caller.preview(...args):null;
    inputs.push(seg);
    recognize(services,seg,prepare,value=>{
      if (record===seg) send("partial",{value});
    },()=>{
      if (closed) return;
      if (record===seg) record=null;
      drain();
    });
  }
  function receive(msg) {
    if (closed || agent.state.ended) return;
    if (Buffer.isBuffer(msg)) {record?.asr?.write(msg);return;}
    const {type,id,text}=msg;
    const inputId=Number.isSafeInteger(msg.inputId)?msg.inputId:undefined;
    if (type==="dial" && !active) {
      let opening=caller.opening;
      if (Object.hasOwn(msg,"brief")) {
        try {
          if (mode!=="lead") throw new LabError("当前只有购车意向与顾问联系岗位支持业务草稿。");
          const snapshot=studioBrief(msg.brief);
          if (services.fromMaterials) {
            const profile=services.fromMaterials(msg.materials);
            const updated=createCaller(mode,{...services,profile});
            caller=updated;
            agent=caller.agent;
          }
          caller.guide(snapshot);
          opening=snapshot.opening;
        } catch (err) {
          if (!(err instanceof LabError)) throw err;
          send("briefError",{message:err.message});
          return;
        }
      }
      active=true;
      if (services.fromMaterials) send("dialReady");
      play({text:opening},0,"主动说明来意，了解客户需求");
      if (output) output.opening=true;
      if (services.profile) {
        timeout=setTimeout(()=>{
          if (!active || closed) return;
          send("state",{ended:true,limit:true,estimatedYuan:services.meter.estimatedYuan()});
          close();
        },services.profile.max*1000);
        timeout.unref();
      }
    } else if (!active) return;
    else if (type==="start") listen(inputId,msg.previewAtPause===true);
    else if (type==="pause" && record?.preview && inputId===record.inputId) {
      record.prosody=voiceContext(msg.prosody);
      if (record.partial) record.preview.observe(record.partial,record.sentenceEnd);
    }
    else if (type==="stop" && record) {
      const seg=record;
      record=null;
      seg.stopAt=performance.now();
      seg.prosody=voiceContext(msg.prosody);
      seg.asr.stop();
    } else if (type==="text" && typeof text==="string" && text.trim() && text.length<=160 && inputs.length<4) {
      inputs.push({text:text.trim(),ready:true,asrMs:null,inputId});
      drain();
    } else if (type==="hangup") close();
    else if (["play","done","abort"].includes(type)) receipt(type,id);
  }
  function close() {
    if (closed) return;
    closed=true;
    clearTimeout(timeout);
    clearTimeout(reminder);
    output?.controller.abort();
    drafting?.cancel();
    for (const seg of [...inputs,...pending]) {
      seg.preview?.cancel();
      seg.asr?.cancel();
    }
    agent.dispatch({type:"hangup"});
  }
  const profile=services.profile;
  send("hello",{models:services.models,profile:profile?profile.tenant+" · "+profile.name:null,
    ...(services.materials?{materials:services.materials}:{}),
    ...(mode==="lead"?{defaultOpening:caller.opening}:{})});
  status();
  return {receive,close};
}
module.exports={session,get roles(){return require("../legacy/outbound").roles;}};
