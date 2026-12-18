"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {decodeItems}=require("../shared/reply-items");
const instructions=prompt("protocol");
const carry=prompt("carry");

function validTopic(value) {
  return typeof value==="string" && value.trim() && value.length<=40 && !/[\p{Cc}\p{Cs}<>]/u.test(value);
}

function checkItems(plan,input) {
  const items=plan.items;
  if (items!==undefined) {
    if (!Array.isArray(items) || items.length>8 || items.some(row=>!Array.isArray(row) || row.length!==2 ||
      !validTopic(row[0]) || !["答","待"].includes(row[1])) ||
      new Set(items.map(([name])=>name.trim())).size!==items.length)
      return prompt("badItems");
  }
  const ids=new Set(input.客户仍在等?.map(([id])=>id));
  for (const refs of [plan.answered,plan.withdrawn]) {
    if (refs===undefined) continue;
    if (!Array.isArray(refs)) return prompt("badRefs");
  }
  // 旧版整数编号不做字符串强转。重复或未知编号不产生副作用，只有互相矛盾的已知编号才需重拟。
  if (plan.answered?.some(id=>ids.has(id) && plan.withdrawn?.includes(id)))
    return prompt("badRefs");
}

// 模型有时把同一项撤销同时写进旧编号和新增明细。只在名称唯一、编号一致时
// 去掉冗余行，不用相似度、偏好或撤销个数猜测要撤哪一项。编号冲突仍交给原校验。
function normalizeTasks(plan,waiting) {
  if (!Array.isArray(plan?.items)) return plan;
  const decoded=decodeItems(plan.items);
  if (decoded!==plan.items) return {...plan,items:decoded};
  if (!waiting?.length || !Array.isArray(plan.withdrawn)) return plan;
  const items=plan.items.filter(row=>{
    if (!Array.isArray(row) || row.length!==2 || row[1]!=="撤" || typeof row[0]!=="string") return true;
    const matches=waiting.filter(([,topic])=>topic===row[0].trim());
    return matches.length!==1 || !plan.withdrawn.includes(matches[0][0]);
  });
  return items.length===plan.items.length?plan:{...plan,items};
}

// 一个客户话轮可包含多个能独立答复、撤销或改口的诉求。编号由本通分配，
// 模型只能引用已有编号，不能凭空创建许可。旧的单项待答仍支持按客户轮号引用。
function conversationThread(replay) {
  const open=new Map(replay?.open),closed=new Map(replay?.closed);
  let delivery=replay?.delivery;
  function context(history) {
    const turns=history.filter(([who])=>who==="客户");
    const focus=turns.slice(-3).map(([,value],i,rows)=>[turns.length-rows.length+i+1,value]);
    return {
      最近客户原话:focus.length?focus:undefined,
      客户仍在等:open.size?Array.from(open,([id,t])=>[id,t.topic]):undefined,
      // 回看同一诉求的发起人和条件。按原话轮去重，避免把拆成两项的话误当作两次追问。
      待答来源:open.size?[...new Map(Array.from(open.values(),t=>[t.turn,t.words]))]:undefined,
      已处理诉求:closed.size?Array.from(closed,([id,t])=>[id,t.topic,t.status]):undefined
    };
  }
  function settle(id,status) {
    const task=open.get(id);
    if (!task) return;
    closed.set(id,{...task,status});
    open.delete(id);
  }
  function retain(turn,words) {
    // 未播放的决定若已拆项，保留全部分项。不得再加一条重复的整句。
    if (delivery?.turn===turn && delivery.split) {
      delivery=undefined;
      return;
    }
    delivery=undefined;
    open.set(turn,{turn,topic:words,words});
  }
  function commit(turn,words,plan) {
    delivery=undefined;
    if (plan.warning || !["reply","answerEnd","end","wait"].includes(plan.action)) return;
    const ids=list=>Array.isArray(list)?list.filter(id=>open.has(id)):[];
    // 客户在正式终稿撤销事项，和我方说没说完无关。先核对旧编号再登记新增项，
    // 避免本轮伪造的未来编号把刚提出的问题消掉。
    const withdrawn=ids(plan.withdrawn);
    for (const id of withdrawn) settle(id,"撤销");
    const answered=ids(plan.answered);
    const tasks=Array.isArray(plan.items)?plan.items:[];
    for (const [i,[topic,state]] of tasks.entries()) {
      // 同一回复可能既引用旧编号又原样列出主题。精确相同的未结项沿用原编号和来源；
      // 不靠相似度合并不同条件，已取消后重提的请求重新编号。
      const name=topic.trim();
      const existing=Array.from(open).find(([,task])=>task.topic===name);
      const id=existing?.[0]??turn+"."+(i+1);
      if (!existing) open.set(id,{turn,topic:name,words});
      if (state==="答") answered.push(id);
    }
    if (!tasks.length && plan.unresolved===true) retain(turn,words);
    // 明确等待期间可以按客户终稿撤销某项，不能结清任何尚未播出的答复。
    if (plan.action==="end" || plan.action==="wait") return;
    // 已有待答，且本轮明确没有新问题时，补充条件只留在客户原话里。若此时被打断，
    // 仍保留旧项，不能再把这句补充单独挂账。未拆项的旧协议继续保留整句。
    const split=tasks.length>0 || (open.size>0 && Array.isArray(plan.items)) ||
      [...answered,...withdrawn].some(id=>typeof id==="string");
    delivery={turn,words,answered,split,kind:plan.action==="answerEnd"?"closing":"reply",
      text:plan.text.trim()};
  }
  function played(text,receipt,kind) {
    const sent=delivery;
    delivery=undefined;
    if (!sent || sent.kind!==kind || sent.text!==text) return;
    if (receipt==="done") {
      for (const id of sent.answered) settle(id,"已答");
    } else if (!sent.split) {
      // 单项旧协议没有拆项信息，保留引发本次答复的原话供后续核实。
      retain(sent.turn,sent.words);
    }
  }
  // 给工作台留可核对的来源快照。LLM 上下文只引用序号和主题，避免重复提交客户长句。
  function snapshot() {
    return [...Array.from(open,([id,t])=>({id,...t,status:"待答"})),...Array.from(closed,([id,t])=>({id,...t}))];
  }
  return {context,commit,played,retain,snapshot,hasOpen:()=>open.size>0,
    captureReplay:()=>({open,closed,delivery})};
}
module.exports={conversationThread,normalizeTasks,checkItems,instructions,carry};
