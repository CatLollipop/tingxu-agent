"use strict";

const {randomUUID}=require("node:crypto");
const {LabError}=require("../services/config");
const {json,payload}=require("./advanced-http");
const {modules}=require("./prompt-modules");
const {replayCorrection}=require("./prompt-replay");
const {suggestCorrection,adoptCorrection,assessCorrectionTrial}=require("./turn-correction");

const lifetime=30*60*1000;
const validId=value=>typeof value==="string" && /^[a-f0-9-]{36}$/u.test(value);
const error=(statusCode,message)=>Object.assign(new Error(message),{statusCode});

function turnCorrectionHttp(services,store,options) {
  const turns=new Map(),tickets=new Map();
  let running=false;
  function prune() {
    const now=Date.now();
    for (const [id,turn] of turns) if (now>=turn.expires) turns.delete(id);
    for (const [id,item] of tickets) if (!turns.has(item.correctionId)) tickets.delete(id);
  }
  const expiry=setInterval(prune,60000);
  expiry.unref?.();
  function close() {clearInterval(expiry);turns.clear();tickets.clear();}
  function record(turn) {
    prune();
    if (turns.size>=24) turns.delete(turns.keys().next().value);
    const id=randomUUID();
    turns.set(id,{...turn,expires:Date.now()+lifetime});
    return id;
  }
  function current(turn,generation) {
    const state=store.read(turn.dial.scenarioId);
    if (state.active.id!==turn.promptVersion || generation!==undefined && state.generation!==generation)
      throw error(409,"岗位规则已变化，请用当前版本重新对练再纠正。");
    return state;
  }
  async function suggest(input,signal) {
    const turn=validId(input.correctionId) && turns.get(input.correctionId);
    if (!turn) throw error(404,"这个话轮的本机材料已失效，请重新对练。");
    const original={customer:turn.customer,previousAssistant:turn.previousAssistant,roleId:turn.dial.scenarioId,
      reply:turn.receipt==="done"?turn.reply:undefined,receipt:turn.receipt};
    const {active,generation}=current(turn);
    const canReplay=!!(turn.pcm && turn.replayState && turn.customer.length<=240);
    const adopted=input.adopt===true;
    const expectation=adopted?turn.result.suggestion:typeof input.expectation==="string"?input.expectation.trim():input.expectation;
    const last=!adopted && [...tickets.values()].findLast(item=>item.correctionId===input.correctionId && !item.adopted &&
      item.expectation===expectation && item.generation===generation && item.failedTrial);
    const propose=adopted?adoptCorrection:options.suggestCorrection??suggestCorrection;
    const evidence={
      ...turn.context,customer:turn.customer,reply:{text:turn.reply,decisionTrace:turn.decisionTrace,...turn.replyEvidence},
      receipt:turn.receipt,result:turn.result,previousAssistant:turn.previousAssistant,hasOriginalAudio:!!turn.pcm};
    const suggested=await propose(services,{expectation,rules:active.rules,modules,turn:evidence,previousTrial:last?.failedTrial},signal);
    signal.throwIfAborted();
    current(turn,generation);
    if (suggested.kind!=="rule") return {proposal:suggested,original,canReplay:false};
    // 同一个目标下复用失败过的反例，避免换掉难样本后出现假改善。
    const proposal=last?{...suggested,counterexample:last.proposal.counterexample}:suggested;
    const module=modules.find(item=>item.id===proposal.moduleId);
    if (!module || proposal.before!==(active.rules[module.id]??"")) throw error(409,"修改建议已过时，请重新生成。");
    const ticket=randomUUID();
    if (tickets.size>=24) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket,{correctionId:input.correctionId,proposal,generation,expectation,adopted,ready:false});
    return {ticket,proposal:{...proposal,moduleTitle:module.title},original,canReplay,adopted};
  }
  async function use(input,signal) {
    const item=validId(input.ticket) && tickets.get(input.ticket);
    const turn=item && turns.get(item.correctionId);
    if (!turn) throw error(404,"这条纠正建议已失效，请重新生成。");
    const {active}=current(turn,item.generation);
    const {proposal}=item;
    const rules={...active.rules,[proposal.moduleId]:proposal.after};
    if (input.action==="activate") {
      if (input.confirmed!==true || !item.ready || running)
        throw error(409,"请完成原声和反例的双版试跑，再确认启用。");
      const state=store.applyCorrection(turn.dial.scenarioId,{generation:item.generation,moduleId:proposal.moduleId,after:proposal.after});
      tickets.delete(input.ticket);
      return {version:state.active.id,state};
    }
    if (input.action!=="trial") throw new LabError("未知的话轮纠正操作。");
    if (running) throw error(409,"已有话轮对照在试跑，请稍后再试。");
    const pair={active,draft:{id:"draft",rules}};
    item.ready=false;
    running=true;
    try {
      const result=await replayCorrection(services,turn,proposal.counterexample,pair,proposal.moduleId,options,signal);
      if (result.ready) {
        const assess=options.assessCorrectionTrial??assessCorrectionTrial;
        try {
          const verdict=await assess(services,{moduleId:proposal.moduleId,expectation:item.expectation,
            turn:{customer:turn.customer,previousAssistant:turn.previousAssistant,guidance:turn.context.guidance,
              history:turn.context.history},counterexample:proposal.counterexample,
            original:result.original,contrast:result.counterexample},signal);
          result.original.verdict=verdict.original;
          result.counterexample.verdict=verdict.counterexample;
          result.ready=verdict.original.after==="meets" && verdict.counterexample.after==="meets";
          if (!result.ready) {
            result.reason=item.adopted?"原样采纳的建议在试跑中未达标。可不采纳，或填写你期望的接法另行纠正。":
              "至少一组建议版没有达标或证据不足。可用同一句指导重新生成建议。";
            if (!item.adopted) item.failedTrial={rule:proposal.after,original:{reply:result.original.after.text,verdict:verdict.original},
              counterexample:{...proposal.counterexample,reply:result.counterexample.after.text,verdict:verdict.counterexample}};
          }
        } catch (problem) {
          if (!(problem instanceof LabError)) throw problem;
          result.ready=false;
          result.reason=problem.message;
        }
      }
      signal.throwIfAborted();
      prune();
      if (item!==tickets.get(input.ticket)) throw error(404,"这条纠正建议已失效，请重新生成。");
      current(turn,item.generation);
      item.ready=result.ready;
      return result;
    } finally {running=false;}
  }
  async function handler(req,res,host) {
    if (req.method!=="POST" || req.headers.host!==host || req.headers.origin!=="http://"+host ||
        req.headers["content-type"]!=="application/json") return json(res,405,{error:"请在本机听序工作台提交。"});
    const abort=new AbortController(),cancel=()=>abort.abort();
    res.once("close",cancel);
    try {
      const input=await payload(req,8192);
      prune();
      const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(input.action==="suggest"?35000:110000)]);
      const result=await (input.action==="suggest"?suggest(input,signal):use(input,signal));
      json(res,200,result);
    } catch (problem) {
      const status=problem.statusCode??(problem instanceof LabError?400:problem.name==="TimeoutError"?504:500);
      json(res,status,{error:status===500?"本机话轮纠正服务异常。":status===504?"话轮纠正超时，请重试。":problem.message});
    } finally {res.removeListener("close",cancel);}
  }
  return {record,handler,close};
}

module.exports={turnCorrectionHttp};
