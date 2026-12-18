"use strict";

const {createHash}=require("node:crypto");
const {performance}=require("node:perf_hooks");
const {openStudio}=require("../agent/decision");
const {hearingDifference}=require("../session/voice-input");
const {LabError}=require("../services/config");
const {judge}=require("./judge");
const {snapshotOf}=require("./settings");

const stages=Object.freeze({reply:["dialogue"],decision:["plan"],question:["question"],hearing:["hearing"],review:["expect","assess"]});
const byteLimit=24*8000*2;

function audioOf(value) {
  if (typeof value!=="string" || value.length>byteLimit/3*4 || !/^[a-z0-9+/]+={0,2}$/iu.test(value) ||
      value.length%4) throw new LabError("请选择 24 秒以内的客户原声片段。");
  const audio=Buffer.from(value,"base64");
  if (audio.length<1600 || audio.length>byteLimit || audio.length%2 || audio.toString("base64")!==value)
    throw new LabError("客户原声必须是 8 kHz 单声道 PCM16，时长 0.1 至 24 秒。");
  return audio;
}

async function recognize(services,audio,signal) {
  signal.throwIfAborted();
  const session=services.listen(()=>{});
  const cancel=()=>session.cancel();
  signal.addEventListener("abort",cancel,{once:true});
  try {
    signal.throwIfAborted();
    for (let offset=0;offset<audio.length;offset+=3200) session.write(audio.subarray(offset,offset+3200));
    session.stop();
    const transcript=(await session.result).trim();
    signal.throwIfAborted();
    if (!transcript || transcript.length>240 || /[<>\p{Cc}\p{Cs}]/u.test(transcript))
      throw new LabError("录音没有得到可用终稿，请选客户说话清楚的短片段。");
    return transcript;
  } finally {
    signal.removeEventListener("abort",cancel);
    session.cancel();
  }
}

function wav(pcm,rate=24000) {
  const header=Buffer.alloc(44);
  header.write("RIFF");header.writeUInt32LE(pcm.length+36,4);
  header.write("WAVEfmt ",8);header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);
  header.writeUInt16LE(1,22);header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*2,28);
  header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write("data",36);header.writeUInt32LE(pcm.length,40);
  return Buffer.concat([header,pcm]).toString("base64");
}

async function responseAudio(services,reply,signal) {
  const speaker=services.createSpeaker();
  try {
    const chunks=[];
    await speaker.speak(reply.text,signal,pcm=>chunks.push(pcm),reply.style);
    if (!chunks.length) throw new LabError("答复合成失败，请重新试跑。");
    return wav(Buffer.concat(chunks));
  } finally {speaker.close();}
}

async function run(services,dial,snapshot,transcript,previous,hearing,requested,signal,options,recorded) {
  const completed=new Map(),pending=[];
  const traced=services.withTrace?.(()=>{})??services;
  const scope={...traced,promptSnapshot:snapshot,scenarios:options.scenarios,expressive:options.expressive,
    planningMode:recorded?options.planningMode:"semantic",questionPlans:!!recorded||requested.has("question"),
    missionMode:options.missionMode,replayState:recorded?.state,
    generate(stage,...args) {
      args[2]=args[2]?AbortSignal.any([args[2],signal]):signal;
      const job=Promise.resolve().then(()=>traced.generate(stage,...args));
      if (stage==="question") pending.push(job);
      return job.then(result=>{completed.set(stage,result);return result;});
    }};
  const brain=openStudio(scope,dial);
  signal.throwIfAborted();
  try {
    if (recorded) {
      if (requested.has("question")) await brain.replan?.();
    } else {
      const prior=previous||brain.opening;
      if (scope.questionPlans) {
        brain.ask(prior);
        // 对照专门观察预判模块的产物。正常通话仍沿用原来的并行、不等待规则。
        await Promise.resolve();
        await Promise.allSettled(pending);
      }
      brain.played(prior,"done",previous?"reply":"opening");
    }
    const before=brain.assessmentContext();
    if (typeof dial.criteria==="string" && dial.criteria.trim())
      before.guidance={...before.guidance,本场验收标准:dial.criteria.trim()};
    const start=performance.now();
    const reply=await brain.decide(transcript,{...recorded?.input,signal,hearing});
    const ms=Math.round(performance.now()-start);
    const audio=reply.text && !reply.hold?await responseAudio(services,reply,signal):undefined;
    if (audio) brain.played(reply.text,"done",reply.ending?"closing":"reply");
    const work=brain.work?.(),progress=brain.progress();
    const score=requested.has("review") && await judge(scope.generate,{...before,customer:transcript,
      reply,receipt:audio?"done":reply.hold?"hold":"failure",after:{work,progress}},signal,snapshot);
    return {revision:snapshot.id,text:reply.text??"",ending:!!reply.ending,hold:reply.hold,
      warning:reply.warning,decisionTrace:reply.decisionTrace,pending:progress.pending,positions:progress.positions??[],
      ms,audio,score,
      stages:[...completed.keys()],questionResult:requested.has("question")?completed.get("question"):undefined};
  } finally {brain.discardQuestion?.();brain.cancelStrategy?.();}
}

// 对照只接一段客户原声，识别结果和上一句实播上下文在两个独立通话实例间保持一致。
async function comparePhrase(services,{dial,pcm,previousAssistant},pair,options,signal) {
  if (previousAssistant!==undefined && (typeof previousAssistant!=="string" || previousAssistant.length>160 ||
      /[<>\p{Cc}\p{Cs}]/u.test(previousAssistant))) throw new LabError("上一句实播内容需为 160 字以内的纯文本。");
  if (dial.criteria!==undefined && (typeof dial.criteria!=="string" || dial.criteria.length>1500))
    throw new LabError("本场验收标准最多 1500 字。");
  snapshotOf(options.scenarios,dial);
  const audio=audioOf(pcm);
  const modules=new Set(Object.keys(stages).filter(id=>pair.active.rules[id]!==pair.draft.rules[id]));
  const transcript=await recognize(services,audio,signal);
  let hearing;
  if (modules.has("hearing") && services.secondAsr) {
    const local=await services.secondAsr.decode(audio);
    if (local?.status==="ok") {
      const difference=hearingDifference(transcript,local.text);
      hearing=Promise.resolve({available:true,differences:difference?[difference]:[]});
    }
  }
  const settings={...options,missionMode:dial.ledger===true?"ledger":options.missionMode};
  const replay=snapshot=>run(services,dial,snapshot,transcript,previousAssistant?.trim(),hearing,modules,signal,settings);
  const before=await replay(pair.active);
  const after=await replay(pair.draft);
  const coverage=[...modules].map(id=>({id,ran:stages[id].every(stage=>before.stages.includes(stage) && after.stages.includes(stage))}));
  // 可以查看未覆盖的结果。启用前，待改的模块必须经过一次真实执行。
  const ready=coverage.length>0 && coverage.every(item=>item.ran) && !before.warning && !after.warning;
  return {transcript,durationMs:audio.length/16,inputHash:createHash("sha256").update(audio).digest("hex"),
    before,after,coverage,ready};
}

async function replayCorrection(services,turn,counterexample,pair,moduleId,options,signal) {
  const {pcm,dial,context,replayState,customer}=turn;
  if (!Buffer.isBuffer(pcm) || pcm.length<1600 || pcm.length>byteLimit || pcm.length%2 || !replayState ||
      typeof customer!=="string" || customer.length>240)
    throw new LabError("缺少可用于同轮试跑的原声或决策快照。");
  snapshotOf(options.scenarios,dial);
  const transcript=await recognize(services,pcm,signal);
  const mismatch=!!hearingDifference(customer,transcript);
  const hearings=context.hearing??[];
  const hearing=hearings.length?Promise.resolve({available:hearings.some(item=>item.状态==="ok"),
    differences:hearings.flatMap(item=>item.差异?[item.差异]:[])}):undefined;
  const flags={overlap:context.overlap,openingOverlap:context.openingOverlap};
  const settings={...options,missionMode:dial.ledger===true?"ledger":options.missionMode};
  const requested=new Set([moduleId]);
  const phonetics={...flags,prosody:context.prosody,revisions:context.revisions};
  async function compare(text,input,alternateHearing) {
    const replay=snapshot=>run(services,dial,snapshot,text,undefined,alternateHearing,requested,signal,settings,
      {state:replayState,input});
    const before=await replay(pair.active);
    const after=await replay(pair.draft);
    const ran=stages[moduleId].every(stage=>before.stages.includes(stage) && after.stages.includes(stage));
    const hasOutcome=side=>!side.warning && !!(side.audio || side.hold);
    return {before,after,coverage:[{id:moduleId,ran}],usable:hasOutcome(before) && hasOutcome(after)};
  }
  // 双版使用当时的正式稿。复识用于核对这段原声确实是该轮，而不替换历史证据。
  const original={...await compare(customer,phonetics,hearing),transcript,originalTranscript:customer,durationMs:pcm.length/16,
    inputHash:createHash("sha256").update(pcm).digest("hex"),inputAudio:wav(pcm,8000)};
  // 反例只替换客户本句，沿用场景与上一句实播。合成语气不是原话声学证据。
  const counter={...await compare(counterexample.text,flags),transcript:counterexample.text,
    expected:counterexample.expected,change:counterexample.change};
  const hasCoverage=original.coverage[0].ran;
  const ready=!mismatch && hasCoverage && original.usable && counter.usable;
  const reason=mismatch?"复识和原通话终稿有差异，请先核对客户原声和识别结果。":
    !hasCoverage?"原声没有触发建议修改的模块，请核对该模块的使用条件。":
    !ready?"至少一版出现待核问题，请先核对回复和有效动作。":undefined;
  return {original,counterexample:counter,ready,reason};
}

module.exports={comparePhrase,replayCorrection};
