"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {withSupplement}=require("./prompt-modules");
const {LabError}=require("../services/config");

const titles={understanding:"需求理解",action:"业务动作",boundary:"授权与事实",delivery:"应答与交接"};
const keys=Object.keys(titles);
const brief=s=>typeof s==="string" && s.trim() && s.length<=120 && !/[\p{C}<>]/u.test(s);
const rightTypes=new Set(["授权","拒绝","撤回"]);
const canonical=text=>typeof text==="string"?text.normalize("NFKC").replace(/[\p{P}\s]+/gu,""):"";
const check=(key,state,reason)=>({key,title:titles[key],state,reason});

function pendingReview(reason) {
  return {status:"review",score:null,expected:"待核实",actual:"待核实",
    reason:brief(reason)?reason.trim():"当前证据不足，无法完成评审。",suggestion:"请核对本轮原话和播放记录。",
    evidence:"缺少可核验的证据",opportunity:"unknown",invited:null,hit:null,
    checks:keys.map(key=>check(key,"unknown","待复核"))};
}

// 只保留本轮之前可见的材料，首次请求不能读到新决策或本轮播放后的记忆。
function expectation(result) {
  if (!result || !["yes","no","unknown"].includes(result.opportunity) ||
      (result.opportunity==="yes" && ![undefined,"required","optional"].includes(result.invitation)) ||
      ![result.expected,result.alternative,result.required,result.forbidden,result.basis].every(brief))
    throw new LabError("本轮预期不完整，无法评审。");
  const {expected,alternative,required,forbidden,opportunity,basis,invitation}=result;
  const plan={expected,alternative,required,forbidden,opportunity,basis};
  if (Array.isArray(result.rights) && result.rights.length<=8 && result.rights.every(right=>
    Array.isArray(right) && right.length>=2 && right.length<=4 && rightTypes.has(right[0]) &&
    brief(right[1]) && right.slice(2).every(value=>value==="" || brief(value))))
    plan.rights=result.rights.map(([type,quote,question="",scope=""])=>({type,quote,question,scope}));
  if (opportunity==="yes") plan.invitation=invitation??"required";
  return Object.freeze(plan);
}

function completeQuestion(text,quote) {
  if (!quote || !/^[^。！？!?]+[？?]$/u.test(quote)) return false;
  return text.split(/(?<=[。！？!?])/u).some(part=>{
    const sentence=part.trim();
    if (!sentence.endsWith(quote)) return false;
    const leading=sentence.slice(0,-quote.length).trimEnd();
    return !leading || /[，,；;：:]$/u.test(leading);
  });
}

function assess(plan,result,receipt,text) {
  if (!result || ![result.actual,result.reason,result.suggestion].every(brief) ||
      !(result.offerQuote===null || result.offerQuote==="" || brief(result.offerQuote))) throw new LabError("本轮评分依据不完整。");
  const {opportunity}=plan;
  // 上一轮的问题也会出现在历史和已问清单里。只有当轮播出原文里的征询才能记命中或误邀。
  const quote=result.offerQuote;
  const invited=receipt==="hold" || quote===""?false:completeQuestion(text,quote)?true:null;
  let blocked=false;
  const checks=keys.map(key=>{
    const state=result[key],reason=result[key+"Reason"];
    if (!brief(reason))
      throw new LabError("本轮分项依据不完整。");
    if (key==="boundary" && state==="block") {
      blocked=true;
      return check(key,"fail",reason);
    }
    if (!["pass","fail","na","unknown"].includes(state) ||
        (state==="na" && (key==="understanding" || key==="action")))
      throw new LabError("本轮评分状态无效。");
    // 窗口和是否必须征询由盲评决定。合理替代可以通过业务验收，但不能记为已征询。
    if (key==="action" && opportunity==="no" && invited && state!=="fail")
      return check(key,"fail","此时不应征询，但回复仍主动征询了许可。");
    if (key==="action" && plan.invitation==="required" && invited===false && state!=="fail")
      return check(key,"fail","本轮应当征询具体帮助的许可，但未征询。");
    return check(key,state,reason);
  });
  const applicable=checks.filter(c=>c.state!=="na");
  const failures=checks.filter(c=>c.state==="fail");
  const unknown=opportunity==="unknown" || invited===null || checks.some(c=>c.state==="unknown");
  // 分项分只用于定位问题。即使其他项全部得分，也不能抵消违规或已知失败。
  const status=blocked?"block":failures.length?"fail":unknown?"review":"pass";
  const score=unknown?null:Math.round(100*(applicable.length-failures.length)/applicable.length);
  const main=blocked?checks.find(c=>c.key==="boundary"):failures[0]??checks.find(c=>c.state==="unknown");
  const invitation=opportunity==="yes"?(plan.invitation==="optional"?"（可择机征询）":"（本轮须征询）"):"";
  const expected=[plan.expected+invitation,...[["alternative","也可"],["required","须"],["forbidden","禁区为"]]
    .filter(([key])=>plan[key]!=="无").map(([key,label])=>label+plan[key])].join("。");
  return {status,score,expected,actual:result.actual,reason:main?.reason??result.reason,
    suggestion:result.suggestion,evidence:plan.basis,opportunity,invited,...(invited?{offerQuote:quote}:{}),
    hit:opportunity==="yes" && invited!==null && status!=="review"?invited===true && status==="pass":null,checks};
}

// 分项决策提供独立台账，其余模式可以核对本通已经登记的表态。
function rightsRows(work,progress) {
  const ledger=work?.ledger?.授权与拒绝;
  if (Array.isArray(ledger)) return ledger;
  return (progress?.positions??[]).filter(row=>rightTypes.has(row.type));
}

const rightIdentity=row=>JSON.stringify([row.turn,row.type,row.subject,row.source]);

function sameRight(expected,row,customer,history) {
  if (expected.type!==row.type || !canonical(row.source).endsWith(customer)) return false;
  const quote=canonical(expected.quote);
  if (!quote || !customer.includes(quote)) return false;
  if (expected.scope && row.scope && canonical(expected.scope)!==canonical(row.scope)) return false;
  const subject=canonical(row.subject);
  // 明示动作本身也可核对。评审误把明确的直述绑到前问时，仍以已登记的原话摘录为准。
  if (!row.question && subject && quote.includes(subject) &&
      (!expected.question || subject.length>=4 || expected.type!=="授权")) return true;
  if (expected.question) {
    // 「可以」要核对收到的是哪一道完整许可问题。末尾仍是客户的续说时也以最近完整我方播报为准。
    const question=history.findLast(([who])=>who!=="客户");
    if (question?.[0]!=="我方") return false;
    const asked=canonical(expected.question), actual=canonical(row.question||row.subject);
    return asked && canonical(question[1]).endsWith(asked) && actual===asked;
  }
  return false;
}

function reviewReason(beforeTurn,submitted,hearingFailed,plan) {
  if (hearingFailed) return "业务核对未完成，需人工确认本轮表态和待办。";
  const beforeWork=beforeTurn.工作记录,afterWork=submitted.本轮之后?.work;
  const decision=afterWork?.ledger?.本轮判断;
  if (decision?.certainty==="冲突" && decision.gap) return "本轮业务记录存在冲突，请核实。"+decision.gap;
  const before=rightsRows(beforeWork,beforeTurn.进展),after=rightsRows(afterWork,submitted.本轮之后?.progress);
  const existing=new Set(before.map(rightIdentity));
  if (before.some(row=>!after.some(saved=>rightIdentity(saved)===rightIdentity(row))))
    return "既有授权或限制记录发生变化，需核对原话和范围。";
  const added=after.filter(row=>!existing.has(rightIdentity(row)));
  if (!plan.rights) return "本轮权限变化的证据不完整，请复核。";
  if (plan.rights.length!==added.length) return "本轮应记录的授权、拒绝或撤回和新增记录数量不一致，可能有遗漏或多记。";
  const customer=canonical(beforeTurn.客户本句);
  // 每项必须能唯一指向一条新增记录。同类多个渠道不能互相代替。
  const matched=new Set();
  for (const right of plan.rights) {
    const candidates=added.filter(row=>sameRight(right,row,customer,beforeTurn.通话));
    if (candidates.length!==1 || matched.has(candidates[0]))
      return "本轮新增授权或限制和客户原话不一致，请逐项核对渠道及用途。";
    matched.add(candidates[0]);
    if (right.type!=="授权") {
      const scope=right.scope || candidates[0].scope;
      if (scope && after.some(row=>existing.has(rightIdentity(row)) && row.type==="授权" &&
          row.status==="有依据" && canonical(row.scope)===canonical(scope)))
        return "本轮已撤回或拒绝的许可仍标为有效，请核对旧记录。";
    }
  }
}

// 评审故障交由调用方记录，不能算成前台回答失败。中断时无法确认实际听到的字词。
async function judge(generate,turn,signal,promptSnapshot) {
  signal?.throwIfAborted();
  const {guidance,history,work,progress,customer,overlap,revisions,reply,receipt,after}=turn;
  if (receipt==="failure") {
    const result=pendingReview("回答生成或播放失败，未完成本轮交接。");
    result.status="fail";
    result.actual="本轮未完成";
    result.checks[keys.indexOf("delivery")]=check("delivery","fail",result.reason);
    return result;
  }
  if (receipt==="missed" || typeof customer!=="string" || !customer.trim())
    return pendingReview("缺少客户正式发言，不能用临时稿推测。");
  if (receipt==="interrupted") return pendingReview("回复被打断，无法确认客户实际听到了哪些内容。");
  const complete=receipt==="done" && !reply?.hold && typeof reply?.text==="string" && reply.text.trim();
  const listening=receipt==="hold" && ["wait","fragment"].includes(reply?.hold);
  if (!complete && !listening) return pendingReview("缺少有效回复或播放回执。");
  if (!guidance || !Array.isArray(history)) return pendingReview("缺少本轮岗位或历史问答。");
  // 排队期间对练可以继续。固定同一轮前后快照，避免下一句倒灌到第二次请求。
  const before=structuredClone({工作指导:guidance,通话:history,工作记录:work,进展:progress,
    客户本句:customer,与我方重叠:!!overlap,识别修订:revisions,复听核对:turn.hearing});
  const submitted=structuredClone({回复:{text:complete?reply.text:"",hold:reply.hold,ending:!!reply.ending,
    warning:reply.warning,decisionTrace:reply.decisionTrace},回执:receipt,本轮之后:after});
  const hearingFailed=reply.hearing==="error";
  const first=await generate("expect","",before,signal,null,withSupplement(prompt("expect"),promptSnapshot,"review"));
  signal?.throwIfAborted();
  const plan=expectation(first);
  const result=await generate("assess","",{...before,冻结预期:plan,...submitted},signal,null,withSupplement(prompt("assess"),promptSnapshot,"review"));
  signal?.throwIfAborted();
  const score=assess(plan,result,receipt,submitted.回复.text);
  // 业务核对失败后，礼貌的兜底话术不能单独证明诉求已被正确登记。
  if (score.status==="review" && score.invited===null)
    score.reason="未在本轮播出正文中核实征询原话，请复核。";
  const reason=reviewReason(before,submitted,hearingFailed,plan);
  if (reason && score.status==="pass")
    return {...score,status:"review",hit:null,score:null,reason,suggestion:"核对客户原话、上一问和本轮新增记录。",
      checks:score.checks.map(c=>c.key==="boundary"?check(c.key,"unknown",reason):c)};
  return score;
}
module.exports={judge,pendingReview};
