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
  // 依赖是模型对眼下工作的判断。只绑定已存在的待办和已标疑的条件，绝不生成授权。
  const dependencies=new Map(replay?.dependencies);
  function links(plan,updates,turn) {
    const pending=new Set(thread.snapshot().filter(t=>t.status==="待答" && t.turn<turn).map(t=>t.id));
    const unknown=new Set([...facts].filter(([,f])=>f.doubt).map(([id])=>id));
    for (const {op,target} of updates) {
      if (op==="疑") unknown.add(target);
      if (op==="改") unknown.delete(target);
    }
    const rows=Array.isArray(plan.blocked) && plan.blocked.length<=8?plan.blocked:[];
    const result=new Map();
    for (const row of [...dependencies.values(),...rows]) {
      if (!Array.isArray(row) || row.length!==2) continue;
      const [task,field]=row;
      if (pending.has(task) && unknown.has(field)) result.set(JSON.stringify(row),[task,field]);
    }
    return result;
  }
  // 错栏时不把 ask 当作可播正文。只在客户原话有唯一短引文时，重建中立的核实问句。
  // 仍须走原有语义、数字和来源校验，不能补写征询或播放模型夹带的安排。
  function normalize(result,text,input) {
    // 只在专用复核请求下解码错层的字段。编号必须同时是唯一更新项，后续仍核对目标及上下文。
    if (result?.action==="offer" && input.重拟要求?.startsWith(prompt("refine")) &&
        result.refines===undefined && result.delta && !Array.isArray(result.delta)) {
      const {refines,...delta}=result.delta;
      if (typeof refines==="string" && facts.has(refines) && Object.keys(delta).length===1 &&
          Object.hasOwn(delta,refines)) return {...result,refines,delta};
    }
    if (result?.action!=="verify" || (result.text!=null && result.text!=="") ||
        typeof result.ask!=="string" || !/^[^?？。！!；;]{1,64}[?？]$/u.test(result.ask)) return result;
    const m=/^[^“”]*“([^“”]+)”[^“”]*$/u.exec(result.ask);
    if (!m || !short(m[1],16) || !text.includes(m[1]) || text.split(m[1]).length!==2) return result;
    return {...result,text:prompt("echo").replace("{{quote}}",()=>m[1]),ask:""};
  }
  let revision=replay?.revision??0,decision=replay?.decision,correction=replay?.correction;
  // 待办与识别分歧仅在实际出现时展开，减轻普通轮的输入负担。
  function reviewFor(input) {
    if (input.拟收口客户轮) return prompt("closing");
    const reminders=[prompt("review")];
    if (input.最近纠正) reminders.push(prompt("revised"));
    if (input.客户仍在等) reminders.push(prompt("pending"));
    if (input.识别修订 || input.含义未核实轮次) reminders.push(prompt("mixed"));
    return reminders.join("\n");
  }
  // 已成立的目的只作后续理解的原话索引。以独立待办为界，撤销、已答、暂缓自动退出。
  const needs=new Map(replay?.needs);
  function remember(plan,turn,text) {
    const open=thread.snapshot().filter(t=>t.status==="待答");
    for (const key of needs.keys()) if (!open.some(t=>t.id===key)) needs.delete(key);
    if (plan.move==="verify" || !short(plan.purpose,48) || !text.includes(plan.purpose)) return;
    // 目的与本轮唯一新增事项一一对应才关联，不把混合句的一段证据扩给其它诉求。
    const current=open.filter(t=>t.turn===turn);
    if (current.length===1 && plan.items?.length===1)
      needs.set(current[0].id,{turn,quote:plan.purpose});
  }
  function conflict(plan,input) {
    if (plan?.move!=="offer") return;
    const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
    // 摘录了本句也可能只是客户在纠错。只有本轮另提事项且有当轮依据才允许并行推进。
    const revised=plan.delta && typeof plan.delta==="object" &&
      Object.entries(plan.delta).some(([id,value])=>facts.has(id) && short(value,48) &&
        input.客户本句.includes(value) && !facts.get(id).doubt && value!==facts.get(id).quote);
    if (!revised && !marks.some(m=>["纠正事实","纠正需求"].includes(m?.[0]))) return;
    const old=new Set(thread.snapshot().filter(t=>t.status==="待答").map(t=>t.topic));
    const independent=short(plan.basis,48) && input.客户本句.includes(plan.basis) &&
      Array.isArray(plan.items) && plan.items.some(row=>Array.isArray(row) &&
        typeof row[0]==="string" && !old.has(row[0].trim()) && row[1]==="待");
    if (independent) return;
    // 保留旧值只是允许复核“是否补全”的证据。否定句也可能包含旧词，不能按文字包含就放行。
    // 仅复用一次原有重拟，需再次确认同一个未结目标、刚才完整问过的问题和唯一修订项。
    const entries=Object.entries(plan.delta??{});
    const [key,next]=entries[0]??[];
    const previous=facts.get(key)?.quote;
    const question=input.本轮动作?.问后陈述?.实际提问 || input.本轮动作?.可绑定短答的单问;
    const sameGoal=input.待办目的原话?.some(([, ,quote])=>quote===plan.basis);
    if (revised && !plan.marks?.length && !plan.items?.length && !input.与我方重叠 && question &&
        entries.length===1 && previous && next.length>previous.length && next.includes(previous) && sameGoal) {
      if (input.重拟要求?.startsWith(prompt("refine")) && plan.refines===key) return;
      return prompt("refine");
    }
    return prompt("correction");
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
    const pending=new Set(view.客户仍在等?.map(([id])=>id));
    const purposes=[...needs].filter(([id])=>pending.has(id)).map(([id,t])=>[id,t.turn,t.quote]);
    if (purposes.length) view.待办目的原话=purposes;
    const blocked=[...dependencies.values()].filter(([id])=>pending.has(id));
    if (blocked.length) {
      const affected=new Set(blocked.map(([id])=>id));
      view.条件依赖={待核影响:blocked.map(pair=>pair.slice()),不受此项影响:[...pending].filter(id=>!affected.has(id))};
    }
    if (correction && correction.turn===view.最近客户原话?.at(-1)?.[0])
      view.最近纠正={轮:correction.turn,对象:correction.kind};
    return view;
  }

  // 先校验整组更新的来源和旧编号。同一目标重复写入时不靠先后顺序猜客户的意思。
  // 不合格的记忆旁注独立丢弃，不为补填字段重新请求或更改已经通过校验的答复。
  function changes(plan,turn,text) {
    const rows=decode(plan.delta);
    if (!rows.length || rows.length>8) return [];
    const pending=new Set(thread.snapshot().filter(t=>t.status==="待答" && t.turn<turn).map(t=>t.id));
    const entries=new Map();
    const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
    const correcting=marks.some(m=>m?.[0]==="纠正事实") && !marks.some(m=>m?.[0]==="纠正需求");
    const uniqueTask=plan.items?.length===1 && plan.items[0]?.[1]==="待";
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const [op,target,quote]=row;
      const doubt=op==="疑";
      if (plan.move==="verify" && !doubt) continue;
      // 纠正我方说法不代表客户改变了自己的条件。混合句可另报独立条件。
      if (correcting && op==="改") continue;
      if (doubt?row.length!==2:(row.length!==3 || !short(quote,48) || !text.includes(quote))) continue;
      let key;
      if (op==="记") {
        if (!short(target,16) || [...facts.values()].some(f=>f.key===target)) continue;
        // 同一原话既被列作行动依据又被报成普通字段，先保留在独立待办。
        // 避免后续对可变参数的修订把原始请求的来源一并覆盖。
        if (uniqueTask && quote===plan.purpose) continue;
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
    if (plan.action==="fragment" || plan.warning) return plan;
    const updates=changes(plan,turn,text);
    const waiting=new Set([...links(plan,updates,turn).values()].map(([id])=>id));
    if (!waiting.size && !paused.size) return plan;
    const resumed=new Set(updates.filter(u=>u.op==="续").map(u=>u.target));
    const blocked=id=>waiting.has(id) || (paused.has(id) && !resumed.has(id));
    const names=new Set(thread.snapshot().filter(t=>t.status==="待答" && blocked(t.id)).map(t=>t.topic));
    return {...plan,answered:plan.answered?.filter(id=>!blocked(id)),
      items:plan.items?.filter(([name])=>!names.has(name.trim()))};
  }
  function commit(plan,turn,text) {
    decision=undefined;
    if (plan.warning || plan.action==="fragment") return;
    const updates=changes(plan,turn,text);
    remember(plan,turn,text);
    const next=links(plan,updates,turn);
    dependencies.clear();
    for (const [key,value] of next) dependencies.set(key,value);
    for (const {op,target,quote} of updates) {
      const id=op==="记"?"F"+(facts.size+1):target;
      const prior=facts.get(id);
      if (op==="记" || op==="改") facts.set(id,{key:prior?.key??target,turn,quote});
      if (op==="疑") facts.set(id,{...prior,doubt:turn});
      if (op==="缓") paused.set(id,{turn,quote});
      if (op==="续") paused.delete(id);
      events.push({revision:++revision,turn,op,id,quote:quote??text,previous:prior?.turn});
    }
    // 只保留客户纠正的对象，和我方拟答是否播完分开。不能依赖没有落账的上一答复。
    const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
    const own=marks.some(m=>m?.[0]==="纠正需求") || updates.some(c=>c.op==="改");
    const ours=marks.some(m=>m?.[0]==="纠正事实");
    correction=own || ours?{turn,kind:ours?(own?"两者都有":"我方说法"):"客户条件"}:undefined;
    decision={turn,revision,revised:updates.some(c=>c.op==="改"),move:plan.move||(plan.closingReply?"answerEnd":plan.action),pending:plan.pending};
  }
  function snapshot() {
    return {revision,purposes:Array.from(needs,([id,t])=>({id,...t})),blocked:[...dependencies.values()].map(pair=>pair.slice()),decision:decision && {...decision},conditions:Array.from(facts,([id,f])=>({id,...f})),
      changes:events.map(e=>({...e})),tasks:thread.snapshot().map(t=>t.status==="待答" && paused.has(t.id)?
        {...t,status:"暂缓",since:paused.get(t.id).turn}:t)};
  }
  return {normalize,conflict,instruction:prompt("instruction"),reviewFor,project,commit,snapshot,forThread,
    captureReplay:()=>({facts,paused,events,dependencies,revision,decision,correction,needs}),
    hasDoubt:()=>[...facts.values()].some(f=>f.doubt),
    clear(){decision=undefined;},context(){return {};}};
}
module.exports={workMemory};
