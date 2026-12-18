"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {LabError}=require("../services/config");
const {ruleLimit}=require("./advanced-prompts");

const system=prompt("protocol");
const trialReview=prompt("trialReview");
const areas=new Set(["recognition","playback","system","business","insufficient"]);
const verdicts=new Set(["meets","misses","unclear"]);
const unavailable={
  failure:{kind:"investigate",area:"system",reason:"本轮生成或播放未完成。请先核对模型返回和播放回执，再判断是否需要改岗位规则。"},
  missed:{kind:"investigate",area:"recognition",reason:"本轮缺少客户正式发言。请先核对识别终稿及录音。"},
  interrupted:{kind:"investigate",area:"playback",reason:"本轮回复未完整播出。请先核对客户听到的位置，再判断是接话时机还是提示词的问题。"}
};
const invalid=()=>new LabError("听序没有给出可检验的单模块修改，请把这轮应该怎么做说得更具体一些。");

function plain(value,limit,multi=false) {
  if (typeof value!=="string" || value.length>limit || !value.trim()) return;
  const control=multi?/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u:/[\p{Cc}\p{Cs}]/u;
  if (!control.test(value)) return value.trim();
}

function sameKeys(value,keys) {
  return !!value && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}

function clip(value,limit) {
  return typeof value==="string"?Array.from(value).slice(0,limit).join(""):undefined;
}

// 只把与岗位和故障归因直接有关的材料交给模型。工作记录超长时显式标注展示边界。
function excerpt(value,limit) {
  if (value==null) return;
  const text=JSON.stringify(value);
  if (Array.from(text).length<=limit) return value;
  return {内容截取:clip(text,limit),说明:"只提供部分记录，截取之外没有可用证据"};
}

function canReviewCorrection(turn) {
  const {result,reply,receipt}=turn??{};
  if (["fail","block"].includes(result?.status)) return true;
  const guard=reply?.repairRejected;
  return result?.status==="review" && receipt==="done" && typeof reply?.text==="string" && !!reply.text.trim() &&
    typeof guard?.rule==="string" && typeof guard.reason==="string";
}

function evidence(turn) {
  const {customer,reply,receipt,guidance,history,work,progress,revisions,overlap,openingOverlap,prosody,hearing,after,result,previousAssistant,hasOriginalAudio,modelEvidence}=turn;
  const {repairRejected,...answer}=reply??{};
  return {customer:clip(customer,260),previousAssistant:clip(previousAssistant,160),receipt,
    reply:excerpt(reply && answer,1100),repairRejected:excerpt(repairRejected,2200),
    result:excerpt(result,1200),progress:excerpt(progress,450),work:excerpt(work,2100),
    after:excerpt(after,1300),revisions:excerpt(revisions,820),hearing:excerpt(hearing,1050),prosody:excerpt(prosody,500),
    modelEvidence:excerpt(modelEvidence,1700),overlap:overlap===true,openingOverlap:openingOverlap===true,hasOriginalAudio:hasOriginalAudio===true,
    guidance:guidance && {称谓依据:excerpt(guidance.称谓依据,360),工作目标:clip(guidance.工作目标,320),
      工作边界:clip(guidance.工作边界,440),沟通风格:clip(guidance.沟通风格,260),应答要求:clip(guidance.应答要求,1400),
      本场验收标准:clip(guidance.本场验收标准,1000)},
    history:Array.isArray(history)?history.slice(-14).filter(Array.isArray).map(([speaker,text])=>[clip(speaker,32),clip(text,220)]):[]};
}

function compareText(text) {return text.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu,"");}

function checkedCounterexample(value,customer,expectation) {
  if (!sameKeys(value,["text","expected","change"])) throw invalid();
  const text=plain(value.text,160),expected=plain(value.expected,250),change=plain(value.change,180);
  if (!text || !expected || !change || compareText(text)===compareText(customer) ||
      compareText(expected)===compareText(expectation)) throw invalid();
  return {text,expected,change};
}

function replaySide(side) {
  if (!side || typeof side!=="object") return;
  return {text:clip(side.text,480),hold:clip(side.hold,32),ending:side.ending===true,warning:clip(side.warning,260),
    decisionTrace:excerpt(side.decisionTrace,600),positions:excerpt(side.positions,900),pending:clip(side.pending,240),
    questionResult:excerpt(side.questionResult,680),score:side.score && excerpt(side.score,1600)};
}

function replayPair(pair) {
  if (!pair || typeof pair!=="object") return;
  return {before:replaySide(pair.before),after:replaySide(pair.after)};
}

function priorTrial(previousTrial) {
  if (!previousTrial || typeof previousTrial!=="object") return;
  const {rule,original,counterexample}=previousTrial;
  return {rule:clip(rule,ruleLimit),original:original && {reply:clip(original.reply,480),verdict:verdictOf(original.verdict)},
    counterexample:counterexample && {text:clip(counterexample.text,160),expected:clip(counterexample.expected,250),
      change:clip(counterexample.change,180),reply:clip(counterexample.reply,480),verdict:verdictOf(counterexample.verdict)}};
}

// 纠正建议只能改当前岗位的一个补充说明，签核、复跑与生效都由外层处理。
async function suggestCorrection(services,{turn,expectation,rules={},modules,previousTrial},signal) {
  const requested=plain(expectation,400,true);
  if (!requested) throw new LabError("请用 1 到 400 个字说清楚这轮应该怎么做。");
  signal?.throwIfAborted();
  if (!canReviewCorrection(turn))
    throw new LabError("请从有纠正入口的评分轮次发起纠正。");
  if (Object.hasOwn(unavailable,turn.receipt)) return {...unavailable[turn.receipt]};
  if (!plain(turn.customer,400,true) || !["done","hold"].includes(turn.receipt))
    return {kind:"investigate",area:"insufficient",reason:"本轮原话或播放证据不完整，请先核对实际经过。"};

  const allowed=new Map(modules.map(module=>[module.id,module]));
  const catalog=modules.map(({id,title,description,usedWhen})=>({id,title,description,usedWhen,rules:rules[id]??""}));
  const response=await services.generate("correction","",{expectation:requested,turn:evidence(turn),modules:catalog,
    previousTrial:priorTrial(previousTrial)},signal,null,system);
  signal?.throwIfAborted();
  const reason=plain(response?.reason,220);
  if (!reason) throw invalid();
  if (response.kind==="investigate" && sameKeys(response,["kind","area","reason"]) && areas.has(response.area))
    return {kind:"investigate",area:response.area,reason};
  if (response.kind!=="rule" || !sameKeys(response,["kind","moduleId","reason","after","counterexample"]) ||
      !allowed.has(response.moduleId)) throw invalid();
  const {moduleId}=response;
  const counterexample=checkedCounterexample(response.counterexample,turn.customer,requested);
  const before=rules[moduleId]??"",after=plain(response.after,ruleLimit,true);
  const newRule=after && compareText(after),oldRule=compareText(before),customer=compareText(turn.customer);
  const copied=customer.length>=12 && newRule?.includes(customer) && !oldRule.includes(customer);
  if (!newRule || newRule===oldRule || copied) throw invalid();
  return {kind:"rule",moduleId,reason,before,after,counterexample};
}

// 采纳评分建议只定位模块和设计反例。候选规则的正文由程序原样写入，模型没有改写入口。
async function adoptCorrection(services,{turn,rules={},modules},signal) {
  const suggestion=plain(turn.result?.suggestion,400);
  if (!suggestion || !["fail","block"].includes(turn.result?.status))
    throw new LabError("这一轮没有可原样采纳的改进建议。");
  signal?.throwIfAborted();
  if (Object.hasOwn(unavailable,turn.receipt)) return {...unavailable[turn.receipt]};
  if (!plain(turn.customer,400,true) || !["done","hold"].includes(turn.receipt))
    return {kind:"investigate",area:"insufficient",reason:"本轮证据不完整，先核对客户发言和播放回执。"};
  const catalog=modules.map(({id,title,description,usedWhen})=>({id,title,description,usedWhen,rules:rules[id]??""}));
  const response=await services.generate("correction","",{suggestion,turn:evidence(turn),modules:catalog},
    signal,null,prompt("adopt"));
  signal?.throwIfAborted();
  const reason=plain(response?.reason,220);
  if (!reason) throw invalid();
  if (response.kind==="investigate" && sameKeys(response,["kind","area","reason"]) && areas.has(response.area))
    return {kind:"investigate",area:response.area,reason};
  const {moduleId}=response;
  if (response.kind!=="rule" || !sameKeys(response,["kind","moduleId","reason","counterexample"]) ||
      !catalog.some(item=>item.id===moduleId)) throw invalid();
  const counterexample=checkedCounterexample(response.counterexample,turn.customer,suggestion);
  const before=rules[moduleId]??"";
  const customer=compareText(turn.customer),line=compareText(suggestion);
  if (!line || customer.length>=12 && line.includes(customer))
    return {kind:"investigate",area:"business",reason:"建议包含这位客户的原话，建议仅用于复盘本轮。"};
  if (compareText(before).includes(line))
    return {kind:"investigate",area:"business",reason:"该模块已经有这条规则，可以直接核对它这轮是否执行。"};
  const after=before?before+"\n"+suggestion:suggestion;
  if (after.length>ruleLimit)
    return {kind:"investigate",area:"business",reason:"该模块的补充规则已接近字数上限，请在高级提示词里先整理现有规则。"};
  return {kind:"rule",moduleId,reason,before,after,adoptedText:suggestion,counterexample};
}

function verdictOf(value) {
  if (!sameKeys(value,["before","after","reason"]) || !verdicts.has(value.before) || !verdicts.has(value.after)) return;
  const reason=plain(value.reason,220);
  if (reason) return {before:value.before,after:value.after,reason};
}

// 评审只读两次试跑的结果和各自预期，既不拿草稿当评分标准，也不把音频发送给评审模型。
async function assessCorrectionTrial(services,{moduleId,expectation,turn,counterexample,original,contrast},signal) {
  signal?.throwIfAborted();
  const goal=plain(expectation,400,true),counterGoal=plain(counterexample?.expected,250);
  const replayed=replayPair(original),alternate=replayPair(contrast);
  const outcomes=[replayed?.before,replayed?.after,alternate?.before,alternate?.after];
  const invalidAssessment=()=>new LabError("双版试跑评审缺少可核对的结论，暂不能启用规则。");
  if (!goal || !counterGoal || !plain(turn?.customer,400,true) || !plain(counterexample?.text,160) ||
      outcomes.some(side=>!side?.text?.trim() && !side?.hold)) throw invalidAssessment();

  if (moduleId==="review" && ![original.before,original.after,contrast.before,contrast.after]
      .every(side=>["pass","fail","block","review"].includes(side.score?.status)))
    throw new LabError("两段试跑均需生成可核对的评分，暂不能启用评分规则。");

  const {history,guidance,work,progress,previousAssistant}=evidence(turn);
  const input={moduleId,shared:{history,guidance,work,progress,previousAssistant},
    original:{customer:clip(turn.customer,260),expected:goal,...replayed},
    counterexample:{customer:clip(counterexample.text,160),expected:counterGoal,change:clip(counterexample.change,180),...alternate}};
  const response=await services.generate("correction","",input,signal,null,trialReview);
  signal?.throwIfAborted();
  const first=verdictOf(response?.original),second=verdictOf(response?.counterexample);
  if (!first || !second || !sameKeys(response,["original","counterexample"])) throw invalidAssessment();
  return {original:first,counterexample:second};
}

module.exports={suggestCorrection,adoptCorrection,assessCorrectionTrial,canReviewCorrection};
