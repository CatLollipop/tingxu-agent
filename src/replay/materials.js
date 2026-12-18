"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {ServiceFailure}=require("./recovery.js");

// 企业审核通过的条目是一组可照读的问答。只有适用条件和有效期同时满足才可使用。
// 金额用途和政策层级是资料属性，不能用另一种金额替代，也不能据此推断个人资格。
const required={
  基础权益:[], 官方说明:[], 指导价:["vehicle"], 落地价:["vehicle","variant","city"],
  国家补贴:[], 地方补贴:["city"]
};
const purposePrompt=prompt("materialKind");
const selectPrompt=prompt("material");
const plain=v=>typeof v==="string" && v.trim().length>0 && !/[\p{Cc}<>]/u.test(v);
const record=v=>v && typeof v==="object" && !Array.isArray(v) &&
  [null,Object.prototype].includes(Object.getPrototypeOf(v));
const questionKey=text=>text.normalize("NFKC").trim();
const agrees=(a,b)=>a.field===b.field && a.kind===b.kind && a.answer===b.answer;
const conflict=(item,items)=>items.some(other=>questionKey(item.question)===questionKey(other.question) && !agrees(item,other));

// 只校验企业问答标注的一致性，不从客户话术猜类别。金额类两端都需写明唯一口径。
// 例如错挂在指导价下的落地价问题，即使逐字命中也不能照读指导价。
const labels={
  指导价:/指导价/u, 落地价:/落地价/u, 国家补贴:/(?:国家|全国).*补贴/u, 地方补贴:/地方.*补贴/u
};
function explicitBasis({kind,field,question,answer}) {
  if (field==="价格" && kind!=="指导价" && kind!=="落地价") return false;
  if (["指导价","落地价"].includes(kind) && field!=="价格") return false;
  if (["国家补贴","地方补贴","基础权益"].includes(kind) && field!=="优惠") return false;
  return [question,answer].every(text=>Object.entries(labels).every(([name,label])=>
    label.test(text)===(name===kind)));
}

function createMaterials({materials=[],generate,now=Date.now}={}) {
  if (!Array.isArray(materials) || typeof now!=="function") throw TypeError("企业资料或时钟格式无效");
  const ids=new Set();
  // 未授权、过期、异地等同题版本也阻止直达，不把它们提供给模型。
  const counts=new Map();
  for (const item of materials) if (plain(item?.question)) {
    const key=questionKey(item.question);
    counts.set(key,(counts.get(key)??0)+1);
  }
  const entries=materials.filter(item=>item?.online===true).map(item=>{
    const {id,field,kind,question,answer,from,until,scope={}}=item;
    if (![id,field,question,answer].every(plain) || ids.has(id) || answer.length>240 || question.length>160 ||
        !plain(kind) || !Object.hasOwn(required,kind) || !Number.isSafeInteger(from) || !Number.isSafeInteger(until) ||
        from>=until || !record(scope) || !Object.values(scope).every(plain))
      throw TypeError("线上资料需唯一编号、有效问答、类别、条件和毫秒有效期");
    ids.add(id);
    return {id,field,kind,question,answer,from,until,scope:{...scope}};
  });
  async function choose(stage,system,input,choices) {
    const grammar="root ::= "+choices.map(v=>JSON.stringify(v)).join(" | ");
    const raw=await generate(stage,system,input,grammar);
    if (typeof raw!=="string" || !choices.includes(raw.trim()))
      throw new ServiceFailure(stage,Error("资料匹配结果越界"));
    return raw.trim();
  }
  // 条件仅来自本通已确认的状态。客户说了一个城市或型号，不代表它已经成为有效条件。
  function current(confirmed) {
    const at=now();
    return entries.filter(e=>e.from<=at && at<e.until &&
      required[e.kind].every(k=>Object.hasOwn(e.scope,k)) &&
      Object.entries(e.scope).every(([k,v])=>Object.hasOwn(confirmed,k) && confirmed[k]===v));
  }
  async function lookup({text,field,scope={}}) {
    if (!plain(text) || !plain(field) || !record(scope)) return null;
    const confirmed={...scope};
    const active=current(confirmed);
    const eligible=active.filter(e=>e.field===field);
    if (!eligible.length) return null;
    const read=item=>{
      // 等模型返回期间，资料可能失效或新条目开始生效。冲突时不允许模型自行裁定。
      const latest=current(confirmed);
      if (!latest.includes(item) || conflict(item,active) || conflict(item,latest)) return null;
      return {id:item.id,answer:item.answer};
    };
    // 归一化只用来排查撞题。标点、附加条件或追问有任何差异都回到语义核对。
    const exact=eligible.find(e=>e.question===text);
    if (exact && counts.get(questionKey(text))===1 && explicitBasis(exact)) return read(exact);
    const kind=await choose("materialKind",purposePrompt,{主题:field,客户:text},
      ["待核",...Object.keys(required)]);
    const options=eligible.filter(e=>e.kind===kind);
    if (!options.length) return null;
    if (options.every(e=>conflict(e,active))) return null;
    const list=options.map(({question,answer,scope},i)=>[i+1,question,answer,scope]);
    const pick=await choose("material",selectPrompt,{客户:text,类别:kind,资料:list},
      ["无",...list.map(([n])=>String(n))]);
    if (pick==="无") return null;
    return read(options[Number(pick)-1]);
  }

  // 合并到话轮理解时不再调用第二个模型。先在所有适用资料中检查撞题，再筛选可在线照读的类别。
  // 不能把库存、预约等需由销售落实的事项挂在通用的官方说明下。
  function selectable(scope) {
    if (!record(scope)) return [];
    const active=current(scope);
    // 同一话轮可能有多份资料，按题目一次归并，避免逐条两两比较。
    const groups=new Map();
    for (const item of active) {
      const key=questionKey(item.question);
      const prior=groups.get(key);
      if (prior===undefined) groups.set(key,item);
      else if (prior && !agrees(prior,item)) groups.set(key,null);
    }
    return active.filter(e=>groups.get(questionKey(e.question)) && explicitBasis(e) &&
      (e.kind!=="官方说明" || ["车型","配置","营业"].includes(e.field)));
  }
  lookup.options=({scope={}}={})=>selectable(scope).map(({id,field,kind,question,scope})=>
    ({id,field,kind,question,scope:{...scope}}));
  lookup.match=({text,field,scope={},kind,id}={})=>{
    if (![text,field,kind,id].every(plain)) return null;
    // 模型只返回所选编号和口径，放音前重新核对当前条件和有效期，绝不读取外部传来的答复。
    const item=selectable(scope).find(e=>e.id===id && e.field===field && e.kind===kind);
    if (!item) return null;
    // 金额问题的细微改写可能把政策上限变成个人所得。只接受客户整题与审核原题逐字一致。
    // 其他问法可由上层判断同义，但客户原话若已经对应另一道题，不能改答本题。
    if (Object.hasOwn(labels,kind) && text!==item.question) return null;
    if (counts.has(questionKey(text)) && questionKey(item.question)!==questionKey(text)) return null;
    return {id:item.id,answer:item.answer};
  };
  return lookup;
}
module.exports={createMaterials};
