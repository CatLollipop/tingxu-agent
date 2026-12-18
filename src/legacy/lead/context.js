"use strict";

// 客户原话是本通证据。去掉标点和空格仅用于核对，保留正负号、数字、车型和原文。
const clean=value=>typeof value==="string"?value.trim():"";
const normalize=value=>clean(value).normalize("NFKC").replace(/[，。！？、,.!?\s]/gu,"").toLowerCase();
function cited(text,quote) {
  const key=normalize(quote);
  return !!key && normalize(text).includes(key);
}
const fields=["车型","用途","地点","预算","时间","偏好","人数","座位","车身","动力","顾虑","排除","待核"];
const stages=["探索","比较","行动","暂缓","退出"];
const stops=["无购车计划","谢绝本品牌","结束本通","暂不方便"];
const details=raw=>clean(raw).length<=48 && !/\d{6}|[{}<>@\n]/u.test(raw)?clean(raw):"";

function createContext() {
  let stage="探索",need="",basis="";
  const facts={};
  function snapshot() {
    return {阶段:stage,当前需要:need,依据:basis,有效条件:{...facts}};
  }
  // 只在正式发言进入会话后写入。条件按维度替换，质疑坐席所说的事实不能改客户选车。
  function update(raw,text) {
    const evidence=details(raw.stageQuote);
    const valid=cited(text,evidence);
    // 不接受裸的 next=结束 或 buy=无意。拒绝一个条件时，只有明确谢绝品牌或结束本通才收口。
    const unavailable=raw.stop==="暂不方便" && raw.next==="结束" && raw.stage==="退出";
    const stop=stops.includes(raw.stop) && cited(text,raw.stopQuote) &&
      !["顾虑","纠正","质疑答复"].includes(raw.stance) && (raw.stance!=="暂不了解" || unavailable) &&
      (raw.stance!=="拒绝单项" || ["谢绝本品牌","结束本通","暂不方便"].includes(raw.stop) &&
        raw.stage==="退出" && raw.next==="结束")?raw.stop:"";
    if (valid && stages.includes(raw.stage) && (raw.stage!=="退出" || stop)) {
      stage=raw.stage;
      basis=evidence;
      need=details(raw.need)||need;
    }
    if (stop) stage=stop==="暂不方便"?"暂缓":"退出";
    for (const field of fields) {
      const q=details(raw.facts?.[field]);
      if (!cited(text,q) || field==="车型" && raw.stance==="质疑答复") continue;
      if (field==="预算" && !/[万千元0-9]/u.test(q)) continue;
      facts[field]=q;
    }
    return stop;
  }
  return {update,snapshot};
}

// 客户本轮必须有实际推进依据。历史条件可以补全对象，不能靠坐席上次提过或一声附和造出机会。
function storeOffer(raw,text,context,previous) {
  const basis=details(raw.basis),help=details(raw.help),gain=details(raw.gain);
  // 泛问规则时不能仅凭“需门店”就把回答替换为征询。
  if (raw.events==="提问:其他" && raw.stage==="探索" && raw.next!=="问联系") return;
  // 刚才已经提出需求，下一句才补上地点或时间时，原问题仍是依据。拒用无关的历史片段。
  const supplement=previous && cited(previous.依据+" "+text,basis) && ["地点","时间","预算","用途","偏好","车型"].some(k=>{
    const value=context.有效条件[k];
    const key=clean(value).replace(/^(?:我在|在|我想去|我想看)/u,"");
    return value!==previous.有效条件[k] && cited(text,value) && normalize(key).length>=2 && cited(help,key);
  });
  if (!["答疑","问联系"].includes(raw.next) || raw.gap!=="需门店" || !["探索","比较","行动"].includes(raw.stage) ||
      (!cited(text,raw.stageQuote) || !cited(text,basis)) && !supplement || normalize(basis).length<2 || !gain ||
      ["拒绝单项","暂不了解","质疑答复","暂缓","纠正"].includes(raw.stance) ||
      ["半句","等","提问:身份","提问:联系"].includes(raw.events)) return;
  // 用途来自模型，最终只允许一个征询句，禁止把渠道和承诺混进同意对象。
  if (!/^[\p{Script=Han}a-zA-Z0-9 +·-]{4,24}$/u.test(help) ||
      /微信|号码|电话|联系|顾问|保证|一定|已经|承诺|马上|登记|安排好|确认好|发给|添加|\d{5}|\d+(?:元|万)|^((帮)?您)?(核实|确认|沟通|了解|看看|对接|介绍|解答)(一下|详情|情况|需求|问题|具体情况|相关事宜)?$/u.test(help)) return;
  const quotes=normalize([text,...Object.values(context.有效条件)].join(""));
  if ((help.match(/[\d]+/gu)||[]).some(n=>!quotes.includes(n))) return;
  const task=help.replace(/^(?:帮|给|为)您/u,"");
  return {依据:basis,可协助:task,客户收益:gain,ask:"方便让门店顾问联系您，帮您"+task+"吗？"};
}
// 回答可能在用户补充地点前被中断。仅当真实待办、当下补充和模型理解都指向
// 同一个问题时，允许沿用待办原话。重建的是一次征询机会，不是同意，也不追加别的事项。
function continueWork(raw,input) {
  // 中途插话后，模型可能把尚未处理的问题和本句一起作为依据。两段必须逐字对应同一待办，
  // 并且本句要有新的行动证据。不能把上次征询或一句附和当成客户的新需求。
  const text=input.客户本句;
  const activeField=raw.events?.startsWith("提问:")?raw.events.slice(3):"";
  if (["库存","提车时间","置换"].includes(activeField) && raw.next==="问联系" && raw.gap==="需门店" &&
      raw.stage==="行动" && cited(text,raw.stageQuote) && normalize(raw.stageQuote).length>=4 &&
      ["地点","时间","车型"].some(k=>cited(text,raw.facts?.[k]) && cited(raw.help,raw.facts[k])) &&
      (input.未完事项||[]).some(([k,source])=>{
        if (activeField!==k || !normalize(source)) return false;
        const previous=normalize(source),evidence=normalize(raw.basis);
        return evidence===previous+normalize(raw.stageQuote) ||
          evidence===previous && previous===normalize(input.整通记忆?.依据) &&
          normalize(text)===normalize(raw.stageQuote) && /[?？]/u.test(text);
      })) return {...raw,basis:raw.stageQuote};
  if (raw.events!=="回答" || !["答疑","问联系"].includes(raw.next) || raw.stop || raw.target && raw.target!=="业务" && raw.target!=="无") return raw;
  const place=details(raw.facts?.地点).replace(/^(?:我在|在)/u,"");
  if (!cited(text,place) || !/^[\p{Script=Han}]{2,8}$/u.test(place) || !cited(text,raw.stageQuote)) return raw;
  const open=(input.未完事项||[]).filter(([field])=>["置换","库存","提车时间"].includes(field));
  const topic=clean(raw.need)+" "+clean(raw.help);
  const tasks={置换:["置换","哪些旧车能参加置换"],库存:["现车","现车情况"],提车时间:["交车","交车时间"]};
  const matches=open.filter(([field])=>topic.includes(field) || topic.includes(tasks[field][0]));
  if (matches.length!==1) return raw;
  const [field,source]=matches[0];
  if (field==="置换" && !/资格|范围|哪些|什么车|能否|可以|能不能|适用/u.test(source)) return raw;
  if (raw.gap!=="需门店" && !(field==="置换" && raw.gap==="待澄清" && normalize(text).length<=place.length+3)) return raw;
  if (raw.basis && !cited(text,raw.basis) && !cited(source,raw.basis)) return raw;
  const prior=input.整通记忆.有效条件;
  if (raw.facts.车型 && cited(text,raw.facts.车型) && raw.facts.车型!==prior.车型) return raw;
  const model=field==="库存" && /^[\p{Script=Han}a-zA-Z0-9 +]{2,10}$/u.test(prior.车型||"")?prior.车型:"";
  return {...raw,gap:"需门店",basis:raw.stageQuote,help:"核实"+place+model+tasks[field][1],
    gain:field==="置换"?"确认旧车能否参与":"到店前确认"};
}
module.exports={createContext,storeOffer,continueWork,clean,normalize,cited};
