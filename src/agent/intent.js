"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

// 模型解释本句的含义。程序负责绑定实际播完的提问、客户原话和先后次序。
// 标记只用于通话内判断，不构成操作外部系统的凭证。
const instructions=prompt("protocol");

const simple=s=>typeof s==="string" && !!s.trim() && s.length<=48 && !/[<>\p{Cc}\p{Cs}]/u.test(s);
const compact=s=>s.normalize("NFKC").replace(/[\s\p{P}]/gu,"");
// 通过逐字记录把连续半句和最后的正式稿关联起来。中间出现新的播报即解除关联。
function customerWords(input) {
  if (!input.续说) return input.客户本句;
  return [...input.通话.slice(-input.续说.前段数).map(([,s])=>s),input.客户本句].join("，");
}

// 授权必须从分句边界起。尾部限定要么一并摘录，要么另列为紧随其后的独立表态。
// 只对限制允许省略分句起始的连接成分，不放宽授权本身。原文始终整体保存。
function wholeQuote(text,scope,marks) {
  const quote=compact(scope);
  if (quote.length<3) return false;
  const limits=marks.filter(m=>Array.isArray(m) &&
    ["拒绝","条件","偏好"].includes(m[0]) && simple(m[1])).map(m=>compact(m[1]));
  let tail="";
  for (const clause of text.split(/[，,。！？!?；;、]/u).reverse()) {
    tail=compact(clause)+tail;
    if (tail===quote) return true;
    if (limits.includes(tail) || limits.includes(tail.replace(/^(?:但是|而且|并且|但|且|也)/u,""))) tail="";
    else if (tail.length>48) return false;
  }
  return false;
}
// 单一表态有时少一层数组。只补齐明确的结构，仍逐项校验类型、原话和播放凭证。
function intentMarks({marks=[]}) {
  return Array.isArray(marks) && typeof marks[0]==="string"?[marks]:marks;
}
// 先把冲突的记录退回待确认，再让整份计划走原校验。未通过的动作、报价和结束
// 不能靠丢掉一个标记放行。只有本轮确实还在用单问征求许可，才保留该征询。
function reconcile(plan,input) {
  if (!plan || !Array.isArray(plan.marks)) return plan;
  const marks=intentMarks(plan);
  // 直接叫停且整句只有一个拒绝时，原句由程序绑定，不让模型改写其范围。
  // 单字、反问、重叠的短答或多个事项仍须明确给出依据，不能据此拒绝其他操作。
  if (plan.action==="end" && marks.length===1 && Array.isArray(marks[0]) &&
      marks[0].length===1 && marks[0][0]==="拒绝") {
    const source=customerWords(input);
    if (simple(source) && compact(source).length>=3 && !/[?？]/u.test(source) &&
        !input.与我方重叠 && !input.续说?.曾重叠)
      return {...plan,marks:[["拒绝",source]]};
  }
  if (marks.length>8 || marks.some(m=>!Array.isArray(m) || m.length>2)) return plan;
  const words=customerWords(input);
  const last=input.通话.at(-1);
  const question=typeof plan.text==="string" && heardRequest(plan);
  const pending=question && simple(plan.pending) && plan.pending!=="暂无";
  let uncertain=false;
  const next=marks.filter(([kind,scope])=>{
    if (!simple(scope)) return true;
    const quoted=compact(scope);
    if (kind==="授权" && pending && quoted.length>=3 && compact(words).endsWith(quoted) &&
        !wholeQuote(words,scope,marks)) {
      uncertain=true;
      return false;
    }
    if (kind!=="拒绝" || !quoted) return true;
    // 连续发言时，上一句的明确态度不能改挂到最新的一段背景声上。
    if (last?.[0]==="客户" && !input.续说 && compact(last[1]).includes(quoted) && !compact(words).includes(quoted))
      return false;
    // 上一问没听完，客户在反问。只复写一个孤立的短答没有指出拒绝了什么。
    if (!lastQuestion(input) && plan.action==="reply" && /[?？]/u.test(words) && quoted.length<=2 &&
        words.split(/[，,。！？!?；;]/u).some(s=>compact(s)===quoted)) {
      uncertain=true;
      return false;
    }
    return true;
  });
  if (next.length===marks.length) return plan;
  return {...plan,marks:next,...(uncertain?{progress:"本轮表态范围待核实，保留此前的条件和限制"}:{})};
}
// 避免同一个事实被同时标成确认和授权。不同分句可以分别表达条件和操作请求。
function mixedConsent(marks,scope) {
  return marks.some(item=>Array.isArray(item) && ["条件","确认","偏好","拒绝","撤回"].includes(item[0]) &&
    simple(item[1]) && compact(item[1])===compact(scope));
}

function checkIntent(plan,input) {
  const marks=intentMarks(plan);
  if (!Array.isArray(marks) || marks.length>8) return prompt("marksList");
  if (plan.action==="reuse" && marks.length)
    return prompt("reuse");
  if (plan.action==="fragment" && marks.length)
    return prompt("fragment");
  for (const mark of marks) {
    if (!Array.isArray(mark) || mark.length>2) return prompt("pair");
    const [kind,scope]=mark;
    if (["授权","拒绝","答允","答拒"].includes(kind) && /^[嗯唔哦]+$/u.test(compact(input.客户本句)))
      return prompt("ack");
    if (kind==="答允" || kind==="答拒") {
      const material=kind==="答允" && input.本轮动作?.可核实微信资料;
      if (input.与我方重叠 || input.续说?.曾重叠 || !(material || lastQuestion(input)) || (scope!==undefined && !simple(scope)))
        return prompt("noQuestion");
      continue;
    }
    if (!["纠正需求","纠正事实","暂缓","排除","重选","偏好","条件","确认","拒绝","授权","撤回"].includes(kind) || !simple(scope))
      return prompt("invalid");
    // 未听清之后的一句短答可能是在回答被漏掉的话。需重新问清，不能把它改标为
    // 直接授权绕过已播问题的核对。新的一问完成后才允许重新采用答允。
    const last=input.通话.at(-1-(input.续说?.前段数??0));
    if (kind==="授权" && last?.[0]==="未听清")
      return prompt("unclear");
    // 单项直接拒绝导致结束时不能靠改写黏上原话。看不到依据就复核，避免把
    // 偏好当成拒绝，或把拒绝某项业务扩大成拒绝一切接触。
    if (kind==="拒绝" && marks.length===1 && (plan.action==="end" || plan.action==="answerEnd") &&
        !compact(customerWords(input)).includes(compact(scope)))
      return prompt("rejection");
    if (kind==="授权" && (mixedConsent(marks,scope) || !wholeQuote(customerWords(input),scope,marks)))
      return prompt("quote");
  }
}

function applyIntent(previous,plan,input,turn) {
  // 只保存能回溯到原句的历史，不对外暴露可执行的授权。撤销后旧事件仍可追溯。
  const history=previous.slice();
  for (const [kind,scope] of intentMarks(plan)) {
    const answering=kind==="答允" || kind==="答拒";
    const material=kind==="答允" && input.已核对微信资料;
    // 例如「地址正确吗」的答允只能挂在该问题上，不得转换为同意办理。
    const openingQuote=input.开场单问 && simple(scope) && compact(scope).length>=3 &&
      compact(input.开场单问).includes(compact(scope))?scope.trim():undefined;
    // 只有完整、未重叠的许可提问能把简答提升为授权。开场中的自我介绍或
    // 前置陈述即使逐字匹配，也不属于末句问过的操作。
    const openingQuestion=input.开场单问?.trim().split(/[。！!；;]/u).at(-1);
    const permission=(!input.与我方重叠 && !input.续说?.曾重叠 && (material || lastQuestion(input)))?
      (material?.played || input.已播征询 || (openingQuote && compact(openingQuestion).includes(compact(openingQuote))?openingQuote:undefined)):undefined;
    // 同一轮一边声称客户直接授权，一边还在征求行动许可，摘录再完整也只能
    // 证明客户提出过这个请求。保留原文和限制，不把它当成新征询已经获准。
    const direct=kind==="授权" && (plan.ask || plan.needsReview || plan.move==="offer")?"请求":kind;
    const type=answering && permission?(kind==="答允"?"授权":"拒绝"):direct;
    const source=customerWords(input);
    // 许可摘要可能漏掉前置的时间、用途或渠道，原句与许可一同带到下一轮。
    const subject=answering?(permission || lastQuestion(input)):scope.trim();
    if (history.some(r=>r.turn===turn && r.type===type && r.subject===subject)) continue;
    history.push({type,subject,turn,source,...(answering?{question:material?.question??lastQuestion(input)}:{}),
      ...(material?{purpose:material.purpose}:{})});
  }
  return history;
}

function lastQuestion(input) {
  const last=input.通话.at(-1-(input.续说?.前段数??0));
  if (last?.[0]==="我方" && /^[^?？]+[?？]$/u.test(last[1].trim())) return last[1];
}

// 输入是动作已归一化、摘要还未校验的拟答。旧 reply 的非空 ask 也表明模型
// 试图征询。该信号只供回查，既不是完播回执，也不能据此登记许可。
function claimRequest(plan) {
  return plan.action==="reply" && (plan.move==="offer" ||
    (!plan.move && typeof plan.ask==="string" && !!plan.ask.trim()));
}

// 未播完、提醒、待回答和多问句都不能用一声肯定换取许可。
function heardRequest(plan) {
  if (!claimRequest(plan) || !simple(plan.ask) || typeof plan.text!=="string" ||
      !/^[^?？]+[?？]$/u.test(plan.text.trim())) return;
  // 带问号的摘录要与实际末句一致。省略条件、只取句尾语气、截取前面陈述中的操作
  // 都只保留原文待核，不能借用同一段话末尾的另一个问题来证明征询。
  const spoken=plan.text.trim().normalize("NFKC"),quote=plan.ask.trim().normalize("NFKC");
  const sentence=spoken.split(/[。!;]/u).at(-1).trim();
  const action=compact(quote);
  if (action.length<3) return;
  if (quote===sentence) return plan.ask.trim();
  // 旧协议允许只摘录操作。限无分句的末问，沿用逐字引用及省略称呼的原有边界。
  const wording=sentence.slice(0,-1);
  if (quote.includes("?") || compact(wording)!==wording) return;
  if (wording.includes(action) || wording.replace(/给[您你]/gu,"").includes(action))
    return plan.ask.trim();
}
module.exports={instructions,unverifiedRefusal:prompt("rejection"),priorOffer:prompt("priorOffer"),lastQuestion,reconcile,checkIntent,applyIntent,claimRequest,heardRequest};
