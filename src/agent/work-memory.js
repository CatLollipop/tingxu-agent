"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const short=(s,n)=>typeof s==="string" && s.length<=n && s===s.trim() &&
  /[\p{L}\p{N}]/u.test(s) && !/[<>\p{C}]/u.test(s);

// 表态协议使用数组。记忆单独用对象，避免把条件修订误读为授权、拒绝或业务操作。
function decode(delta) {
  if (!delta || typeof delta!=="object" || Array.isArray(delta)) return [];
  const rows=[];
  for (const [key,value] of Object.entries(delta)) {
    if (/^F[0-9]+$/u.test(key)) rows.push(value===null?["疑",key]:["改",key,value]);
    else if (/^[0-9]+(?:\.[0-9]+)?$/u.test(key)) {
      if (Array.isArray(value) && value.length===2 && ["缓","续"].includes(value[0]))
        rows.push([value[0],key.includes(".")?key:Number(key),value[1]]);
    } else if (!["constructor","__proto__","prototype"].includes(key)) rows.push(["记",key,value]);
  }
  return rows;
}

// 一通电话独占。条件只作理解线索，不能写入许可、知识库或播放账本。
// 同一编号保留修订轨迹，模型只回看有效值或待核标记，旧值不作为最新条件重发。
function workMemory(thread,replay) {
  const facts=new Map(replay?.facts),paused=new Map(replay?.paused),events=replay?.events??[];
  let revision=replay?.revision??0,decision=replay?.decision;
  function reviewFor(input) {
    if (input.拟收口客户轮) return prompt("closing");
    return prompt("review")+(decision?.revised?"\n"+prompt("revised"):"");
  }
  function project(view) {
    const active=[],uncertain=[],suspended=[];
    for (const [id,f] of facts) {
      if (f.doubt) uncertain.push([id,f.key,f.doubt]);
      else active.push([id,f.key,f.quote,f.turn]);
    }
    if (paused.size && view.客户仍在等) {
      const tasks=thread.snapshot().filter(t=>t.status==="待答");
      const pending=tasks.filter(t=>!paused.has(t.id));
      for (const t of tasks) if (paused.has(t.id)) suspended.push([t.id,t.topic,paused.get(t.id).turn]);
      view.客户仍在等=pending.length?pending.map(t=>[t.id,t.topic]):undefined;
      view.待答来源=pending.length?[...new Map(pending.map(t=>[t.turn,t.words]))]:undefined;
    }
    if (active.length || uncertain.length || suspended.length)
      view.工作记忆={...(active.length?{条件:active}:{}),...(uncertain.length?{待核:uncertain}:{}),
        ...(suspended.length?{暂缓:suspended}:{})};
    return view;
  }

  // 先校验整组更新的来源和旧编号。同一目标重复写入时不靠先后顺序猜客户的意思。
  // 不合格的记忆旁注独立丢弃，不为补填字段重新请求或更改已经通过校验的答复。
  function changes(plan,turn,text) {
    const rows=decode(plan.delta);
    if (!rows.length || rows.length>8) return [];
    const pending=new Set(thread.snapshot().filter(t=>t.status==="待答" && t.turn<turn).map(t=>t.id));
    const entries=new Map();
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const [op,target,quote]=row;
      const doubt=op==="疑";
      if (plan.move==="verify" && !doubt) continue;
      if (doubt?row.length!==2:(row.length!==3 || !short(quote,48) || !text.includes(quote))) continue;
      let key;
      if (op==="记") {
        if (!short(target,16) || [...facts.values()].some(f=>f.key===target)) continue;
        key="new:"+target;
      } else if (doubt || op==="改") {
        if (!facts.has(target)) continue;
        key=target;
      } else if (op==="缓" || op==="续") {
        if (!pending.has(target) || (op==="续")!==paused.has(target) ||
            (op==="缓" && plan.answered?.includes(target))) continue;
        key=target;
      } else continue;
      entries.set(key,entries.has(key)?null:{op,target,quote});
    }
    return [...entries.values()].filter(Boolean);
  }
  // 暂缓的旧项即使被误列入 answered 或同名新问题也不能被静默结清。
  // 客户主动恢复后可以同轮答完，仍需等到匹配的实际完播回执。
  function forThread(plan,turn,text) {
    if (!paused.size || plan.action==="fragment" || plan.warning) return plan;
    const resumed=new Set(changes(plan,turn,text).filter(u=>u.op==="续").map(u=>u.target));
    const blocked=id=>paused.has(id) && !resumed.has(id);
    const names=new Set(thread.snapshot().filter(t=>t.status==="待答" && blocked(t.id)).map(t=>t.topic));
    return {...plan,answered:plan.answered?.filter(id=>!blocked(id)),
      items:plan.items?.filter(([name])=>!names.has(name.trim()))};
  }
  function commit(plan,turn,text) {
    decision=undefined;
    if (plan.warning || plan.action==="fragment") return;
    const updates=changes(plan,turn,text);
    for (const {op,target,quote} of updates) {
      const id=op==="记"?"F"+(facts.size+1):target;
      const prior=facts.get(id);
      if (op==="记" || op==="改") facts.set(id,{key:prior?.key??target,turn,quote});
      if (op==="疑") facts.set(id,{...prior,doubt:turn});
      if (op==="缓") paused.set(id,{turn,quote});
      if (op==="续") paused.delete(id);
      events.push({revision:++revision,turn,op,id,quote:quote??text,previous:prior?.turn});
    }
    decision={turn,revision,revised:updates.some(c=>c.op==="改"),move:plan.move||(plan.closingReply?"answerEnd":plan.action),pending:plan.pending};
  }
  function snapshot() {
    return {revision,decision:decision && {...decision},conditions:Array.from(facts,([id,f])=>({id,...f})),
      changes:events.map(e=>({...e})),tasks:thread.snapshot().map(t=>t.status==="待答" && paused.has(t.id)?
        {...t,status:"暂缓",since:paused.get(t.id).turn}:t)};
  }
  return {instruction:prompt("instruction"),reviewFor,project,commit,snapshot,forThread,
    captureReplay:()=>({facts,paused,events,revision,decision}),
    hasDoubt:()=>[...facts.values()].some(f=>f.doubt),
    clear(){decision=undefined;},context(){return {};}};
}
module.exports={workMemory};
