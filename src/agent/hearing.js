"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {withSupplement}=require("../studio/prompt-modules");

// 两路识别不是两次客户表态。复核与原答并行，只能阻止错误推进，不能产生授权、邀约或业务事实。
async function inspectHearing(services,input,hearing,signal) {
  const {differences=[],available}=await hearing;
  signal?.throwIfAborted();
  if (!available) return;
  const last=input.通话.at(-1);
  // 两路相同的普通叙述不另开模型请求。完整问答、既有收尾和有分歧的片段才核实范围。
  const answered=last?.[0]?.startsWith("我方·") && !last[0].endsWith("（被打断）") &&
    /[?？]/u.test(last[1]) && !input.与我方重叠;
  if (!differences.length && !answered && !input.拟收口客户轮 && !input.识别修订?.length) return;
  const evidence={...input,复听差异:differences};
  const limit=AbortSignal.timeout(1800);
  const instructions=withSupplement(prompt("protocol"),services.promptSnapshot,"hearing");
  const result=await services.generate("hearing","",evidence,signal?AbortSignal.any([signal,limit]):limit,null,instructions);
  signal?.throwIfAborted();
  if (result?.action==="keep") return;
  if (!["stop","status","apology","active","verify"].includes(result?.action) ||
      typeof result.quote!=="string" || !/[\p{L}\p{N}]/u.test(result.quote) ||
      !input.客户本句.includes(result.quote)) throw new Error("复听缺少本句依据");
  // 只允许选择动作。即使模型额外返回文字，也不能绕过主答去声明办理、邀约或授权。
  return {action:result.action};
}

// 清除候选里的所有副作用，只有原答维持时才能沿用原先的履约、表态和进度。
// 核对故障不能变成客户许可。已明确停止时不用第二次推理去修饰结束语。
function applyHearing(plan,review,closing) {
  // 辅助核对出错不等于没听清。保留已通过原有检查的普通交流，不因此反复要求重说。
  // 结束只用岗位告别；涉及操作、表态或条件确认时不继承候选的任何副作用。
  if (review?.action==="error") {
    if (plan.action==="reply" && !plan.ask && !plan.needsReview && !plan.marks?.length &&
        !["offer","confirm"].includes(plan.move))
      return {action:"reply",text:plan.text,style:plan.style,move:plan.move,progress:"复听未完成",
        pending:"保留此前事项",info:"沿用原答，未变更表态",warning:prompt("kept")};
    const fallback=plan.action==="end"?{action:"end",text:closing,pending:"不采用本轮许可"}:
      {action:"reply",move:"verify",text:prompt("fallback"),pending:"核实本轮意思"};
    return {...fallback,progress:"复听未完成",info:"复听异常",warning:prompt("failure")};
  }
  if (!review || (review.action==="active" && plan.action!=="end")) return plan;
  if (["stop","status","apology"].includes(review.action)) {
    const prefix=review.action==="stop"?"":prompt(review.action);
    return {action:"end",text:prefix+closing,closingReply:!!prefix,
      progress:"本次交谈收尾，不推定其他操作",pending:"暂无",info:prefix?"简答并结束":"结束本通"};
  }
  return {action:"reply",text:prompt(review.action),move:"verify",progress:"本轮含义待核对",pending:"客户澄清",info:"核实当前意思"};
}
module.exports={inspectHearing,applyHearing};
