"use strict";
const {LabError}=require("../services/config");
const {weakVoice}=require("../media/weak-voice");
const {createAnticipation,anticipationKey}=require("../agent/anticipate");

// 只接收有界的声学观测，保留未知值。短音频中的音量与音高变化不构成业务确认。
function voiceContext(input) {
  if (!input || typeof input!=="object") return;
  const voice={};
  for (const [key,min,max] of [["durationMs",40,24000],["pauseMs",0,24000],["energyDb",-120,0]]) {
    if (Number.isFinite(input[key]) && input[key]>=min && input[key]<=max) voice[key]=Math.round(input[key]);
  }
  if (["上扬","平稳","下降"].includes(input.pitchTrend)) voice.pitchTrend=input.pitchTrend;
  return voice;
}

// 只比较末次临时稿与本段正式稿。正常续写、标点整理和过短的残音没有足够信息。
// 差异只表示需要结合上下文听辨，不能作为另一条客户原话或证明客户曾经改口。
function recognitionRevision(partial,final) {
  if (![partial,final].every(x=>typeof x==="string" && x.length<=240 && !/[<>\p{Cc}\p{Cs}]/u.test(x))) return;
  const key=s=>s.normalize("NFKC").toLowerCase().replace(/[\s，。！？、；,.!?;]+/gu,"");
  const prior=key(partial),now=key(final);
  if (!now || prior.length<2 || prior.length*2<now.length || now.startsWith(prior)) return;
  return {临时片段:partial.trim(),正式片段:final.trim()};
}

// 复听和主路共享原始帧、独立解码。只消除排版差异，不能把否定、数值或条件变化折叠掉。
const secondWaitMs=260;
function hearingDifference(official,other) {
  const clean=v=>v.normalize("NFKC").trim().toLowerCase().replace(/(?<!\d)[,.]|[,.](?!\d)|[，。！!？?、；;]|(?<!\d)\s|\s(?!\d)/gu,"");
  if (![official,other].every(v=>typeof v==="string" && v.length<=240 &&
      /[\p{L}\p{N}]/u.test(v) && !/[<>\p{Cc}\p{Cs}]/u.test(v))) return;
  if (clean(official)!==clean(other)) return {正式片段:official,复听片段:other.trim()};
}

// 主路先到就启动原答，复听与主答并行。结果超时后不回填，取消/续说也不能把旧结果串到下一段。
function checkHearing(seg) {
  if (!seg.second || !seg.text || seg.error) return;
  const left=Math.max(0,seg.finalAt+secondWaitMs-performance.now());
  let timer;
  const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve({status:"late"}),left);});
  return Promise.race([seg.second,deadline]).then(result=>{
    clearTimeout(timer);
    seg.hearingStatus=result.status;
    if (result.status==="ok") seg.difference=hearingDifference(seg.text,result.text);
  });
}

// 工作台只在独立的停顿窗口里试算。一次发言至多两次请求，留一次机会给续说或转写修订。
// 终稿仍通过原有的严格匹配；文本发生过变化时，即使后来改回原文也不能复用旧候选。
function pausePreview(seg,prepare) {
  let trial,candidate="",count=0;
  function reset() {
    trial?.cancel();
    trial=null;
    candidate="";
  }
  function observe(text,sentenceEnd) {
    const next=anticipationKey(text);
    if (next!==candidate) reset();
    // 本地已停采时只沿用已有候选。此时新到的断句距离终稿很近，不再启动重复试算。
    if (!next || (!trial && (count>=2 || seg.stopAt!=null))) return;
    candidate=next;
    // 有句末信号的短答保留快速路径。未收束的中间结果常在下一次发声或解码时被改写，
    // 多给它一段稳定时间。云端断句直接触发，正式稿先到则取消计时，绝不为等预判推迟答复。
    const stableMs=/[。！？!?]$/u.test(text.trim())?60:400;
    trial??=createAnticipation({stableMs,minLength:2,generate:(value,signal)=>{
      signal.throwIfAborted();
      // 稳定计时器可能早于停采排入队列，执行时再核对一次。
      if (seg.stopAt!=null) return null;
      count++;
      return prepare(value,signal,seg.prosody);
    }});
    trial.observe(text,sentenceEnd);
  }
  return {observe,cancel:reset,finish:text=>trial?.finish(text)??null};
}

// 临时转写只供字幕和预判。停止采集后仍接收同一段的断句，回复只使用正式终稿。
function recognize(services,seg,prepare,live,complete) {
  if (prepare) seg.preview=seg.fastPause?pausePreview(seg,prepare):createAnticipation({stableMs:seg.previewAtPause?320:260,
    generate:(text,signal)=>prepare(text,signal,seg.prosody)});
  // 对照入口没有工作台的交叠状态，不对它或播报期间的声音启用弱声处理。
  const weak=seg.overlap===false?weakVoice():null;
  const finish=(text,error)=>{
    if (seg.ready) return;
    seg.ready=true;
    seg.error=error;
    seg.text=text?.trim();
    if (!error && seg.text) seg.revision=recognitionRevision(seg.interim,seg.text);
    seg.interim=undefined;
    if (!error && !seg.text && weak?.possible()) seg.weakSpeech=true;
    seg.finalAt=performance.now();
    seg.asrMs=Math.round(seg.finalAt-(seg.stopAt??seg.finalAt));
    if (seg.text?.length>240) seg.error=new LabError("一段话超过 240 字，请分短些说。");
    complete();
  };
  try {
    seg.asr=services.listen((value,sentenceEnd=false)=>{
      if (seg.ready) return;
      if (!seg.previewAtPause || seg.prosody) seg.preview?.observe(value,sentenceEnd);
      if (!sentenceEnd) seg.interim=value;
      seg.partialAt=performance.now();
      seg.partial=value;
      seg.sentenceEnd=sentenceEnd;
      live(value.slice(0,240));
    });
    const second=services.secondAsr;
    if (weak || second) {
      const stream=seg.asr;
      let frames=second?[]:null,total=0;
      seg.asr={write(pcm){
        weak?.push(pcm);
        if (frames && (total+=pcm.length)<=24*16000) frames.push(Buffer.from(pcm));
        else frames=null;
        stream.write(pcm);
      },stop(){
        stream.stop();
        if (!frames?.length) return;
        const pcm=Buffer.concat(frames);
        frames=null;
        seg.second=Promise.resolve().then(()=>second.decode(pcm)).catch(()=>({status:"offline"}));
      },cancel(){frames=null;stream.cancel();},result:stream.result};
    }
    seg.asr.result.then(final=>finish(final,seg.stopAt==null?new LabError("识别提前结束。"):null),
      err=>finish("",err));
  } catch (err) {finish("",err);}
}
module.exports={voiceContext,recognize,recognitionRevision,hearingDifference,checkHearing,secondWaitMs};
