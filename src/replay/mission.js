"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

// 岗位授权来自通话开始前的配置。对话和模型都不能增加动作、改变考核目标或写入业绩。
const methods=["邀约","问顾虑","问需求","回主线"];
const instruction=prompt("instruction");
function createMission(config,chooseMove) {
  if (!config || !["到店","试驾"].includes(config.goal) || !config.moves || Array.isArray(config.moves) ||
      typeof config.moves!=="object" || Object.keys(config).some(k=>!["goal","moves"].includes(k)))
    throw TypeError("邀约岗位需要明确的 goal 和 moves 授权");
  const goal=config.goal;
  const moves={...config.moves};
  for (const [key,line] of Object.entries(moves)) {
    if (!methods.includes(key) || typeof line!=="string" || !line.trim() || line.length>100 || /[\p{Cc}<>]/u.test(line))
      throw TypeError("未支持的岗位动作或无效的审核问句");
  }
  // 记录本通已开播的动作。意向仅是需要业务核实的线索，不能折算成成功。
  const state={goal,started:null,presented:null,interest:null,stop:null,asked:[]};
  let lastMove;
  const available=()=>state.stop || state.started!==null ? [] : Object.keys(moves).filter(k=>!state.asked.includes(k));
  function stop(reason) {
    state.stop??=reason;
  }
  function start(guidance,id) {
    if (guidance.goal!==goal) return;
    if (guidance.invitation) state.started=id;
    else if (guidance.move && !state.asked.includes(guidance.move)) state.asked.push(guidance.move);
  }
  function receipt(guidance,id) {
    if (guidance.goal===goal && guidance.invitation && state.started===id) state.presented=id;
    if (guidance.goal===goal && guidance.move) lastMove={id,move:guidance.move};
  }
  function heard(id) {
    if (id===lastMove?.id) return lastMove.move;
  }
  // 老坐席的话、被截断的邀约、其他服务的同意、单纯附和均没有本岗位对应的完整邀约证据。
  function review(info,result,text,ledger,tasks) {
    const offer=info.offer;
    const reject=offer?.answer==="拒绝" && offer.service===goal;
    if (info.stopped || info.recordDispute || result.declined || reject || info.withdrawVisit)
      stop("停止推介");
    if (reject) invalidate(ledger,tasks,result.source);
    else if (info.withdrawVisit || info.recheck) {
      // 对象含混只挂起核对，不能因为拒回电而擅自取消到店。
      if (state.interest && !state.interest.withdrawnAt) state.interest.review=true;
    }
    info.separateInterest=true;
    info.freezeInterest=!!state.stop || !!state.interest?.review || offer?.answer==="拒绝";
    // 极短答复和单音重复只能作为核对线索，句子更长本身也不能证明成功。
    const said=text.replace(/[\p{P}\s]/gu,"");
    if (offer?.answer==="愿意" && (state.stop || offer.service!==goal || state.presented===null ||
        offer.playback!==state.presented || result.review || result.hold || info.uncertainConsent ||
        Array.from(said).length<=2 || new Set(said).size<2)) offer.answer="待核";
  }
  function commit(ledger,result) {
    const interest=ledger.interest.at(-1);
    if (interest?.source===result.source && interest.answer==="愿意" && interest.service===goal && !state.stop)
      state.interest={source:interest.source,playback:interest.playback};
  }
  function invalidate(ledger,tasks,source) {
    // 仅撤回意向产生的待确认项。独立问过的门店地址、价格等继续保留。
    for (const item of ledger.interest) {
      if (item.service!==goal || item.answer!=="愿意" || item.withdrawnAt!=null) continue;
      item.withdrawnAt=source;
      const task=tasks.find(t=>t.id===item.taskId && t.reason==="confirmInterest" && t.status==="open");
      if (task) {task.status="withdrawn";task.version++;}
    }
    if (state.interest) state.interest.withdrawnAt??=source;
  }
  function action(decision,hasReply,unanswered) {
    const signal=decision.single?.situation;
    // 对练可以直接提议动作。没有提议时不沿用旧版的答完即邀，也不回退成固定轮数。
    const move=chooseMove?chooseMove(decision):
      signal?{顾虑:"问顾虑",离题:"回主线"}[signal]:hasReply?"邀约":decision.single?.choice?"问需求":null;
    if (!available().includes(move) || decision.review || decision.declined || decision.hold ||
        decision.offer || decision.changes.length || decision.reading || (!chooseMove && decision.single.possibleAnswer) ||
        decision.single.closing || decision.single.clarify.length || decision.unconfirmed.length) return;
    if (move==="邀约" && (chooseMove?
        decision.visit==="不邀" || signal==="缓邀" || decision.single.stopped || decision.single.recordDispute:
        decision.visit!=="咨询" || decision.single.answeringConcern && unanswered.length)) return;
    if (move==="回主线" && decision.asked.length) return;
    return {goal,move,text:moves[move],invitation:move==="邀约"};
  }
  return {instruction,start,receipt,heard,stop,review,commit,invalidate,action,goal,
    snapshot:()=>structuredClone(state)};
}
module.exports={createMission};
