"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

function missionMode(mode="baseline") {
  if (!["baseline","guided","planned","memory","ledger"].includes(mode)) throw new Error("未知的任务规划模式");
  return mode;
}

const short=(value,n)=>typeof value==="string" && !!value.trim() && value.length<=n &&
  !/[<>\p{Cc}\p{Cs}]/u.test(value);

// 这是可被客户下一句推翻的判断。不能用它核销待办、登记许可或推出客户已听到拟答。
function evidence(aim,text,turn) {
  if (!Array.isArray(aim) || aim.length!==3) return;
  const [stage,quote,need]=aim;
  if (!["了解","障碍","可推进","待确认","暂停","结束"].includes(stage) ||
      !short(quote,32) || !/[\p{L}\p{N}]/u.test(quote) || !text.includes(quote) || !short(need,24)) return;
  return {客户轮:turn,阶段判断:stage,依据:quote,当前诉求:need};
}

function mission(services,thread,guidance,replay) {
  const mode=missionMode(services.missionMode);
  if (mode==="baseline") return;
  if (mode==="ledger") return require("./mandate").mandate(thread,guidance,replay);
  if (mode==="memory") return require("./work-memory-next").workMemory(thread,replay);
  let focus=replay?.focus,advice=replay?.advice,job;
  function cancel() {
    if (!job) return;
    const old=job;
    job=undefined;
    clearTimeout(old.timer);
    old.controller.abort();
  }
  function clear() {cancel();focus=advice=undefined;}
  function context() {
    const recentAdvice=job?.advice??advice;
    return {...(focus?{上次需求判断:focus}:{}),...(recentAdvice?{上轮条件建议:recentAdvice}:{})};
  }
  // 只在正式稿确定发生关键变化时运行。任何新决策、打断、未听清或挂断都会撤销上一项。
  function commit(plan,turn,text,history) {
    cancel();
    advice=undefined;
    if (plan.action!=="reply" || plan.warning) return clear();
    const next=evidence(plan.aim,text,turn);
    const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
    const changed=marks.some(m=>["纠正需求","纠正事实","排除","暂缓","重选"].includes(m?.[0]));
    if (changed || plan.withdrawn?.length || plan.answered?.length) focus=undefined;
    const shift=next && (next.阶段判断!==focus?.阶段判断 || next.当前诉求!==focus?.当前诉求);
    if (next) focus=next;
    if (mode!=="planned" || plan.move==="confirm" || plan.move==="offer" || plan.ask || plan.needsReview ||
        !(changed || (shift && (["障碍","可推进","待确认"].includes(next.阶段判断) || plan.items?.length)) ||
          plan.items?.some(([,state])=>state==="待"))) return;
    const {工作指导,通话,客户仍在等,历史表态}=history();
    const {工作目标,工作边界,应答要求}=工作指导;
    const input={工作目标,工作边界,应答要求,通话,客户仍在等,历史表态,上次需求判断:focus};
    const active=job={controller:new AbortController()};
    active.timer=setTimeout(()=>{if (job===active) cancel();},10000);
    active.timer.unref?.();
    const {signal}=active.controller;
    Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return services.generate("strategy","",input,signal,null,prompt("strategy"),{deepPlanning:true});
    }).then(result=>{
      if (job!==active || signal.aborted || !result || !short(result.condition,40) || !short(result.next,40)) return;
      active.advice={来源轮:turn,适用条件:result.condition,可选方向:result.next};
    }).catch(()=>{
      if (!signal.aborted) console.warn("后台规划未完成，本轮只参考已确认的通话记录。");
    }).finally(()=>clearTimeout(active.timer));
  }
  return {context,commit,clear,cancel,captureReplay:()=>({focus,advice:job?.advice??advice}),
    instruction:prompt("instruction"),review:prompt("review")};
}

module.exports={mission,missionMode};
