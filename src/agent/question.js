"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {withSupplement}=require("../studio/prompt-modules");

const {createHash}=require("node:crypto");

// 仅在同一个本机工作台进程中，复用相同运营稿、相同开场的空历史规划。
// 键包含完整岗位与话术，任何客户发言、进展或动态提问都不进入这个缓存。
function openingPlans() {
  const cache=new Map();
  return function slot(guidance,text,mode,system) {
    const key=createHash("sha256").update(JSON.stringify([guidance,text,mode,system])).digest("hex");
    return {read:()=>cache.get(key),save(options) {
      if (!options.size) return;
      if (cache.size>=16) cache.delete(cache.keys().next().value);
      cache.set(key,options);
    }};
  };
}

// 只提前准备下一步追问。禁止把假设当成通话记录，或据此办理、承诺和结束通话。
// 仅原话对照组允许直接匹配。语义组只提供备选问句，不把预测的客户进展交给快答模型。
const instructions=prompt("protocol");

function shortAnswer(value) {
  const text=typeof value==="string"?value.trim().replace(/[。.][ ]*$/u,""):"";
  return /^[\p{Script=Han}]{1,8}$/u.test(text)?text:"";
}
function candidates(data) {
  const result=new Map();
  if (!Array.isArray(data?.options) || data.options.length>2) return result;
  for (const option of data.options) {
    if (!Array.isArray(option?.answers) || option.answers.length>5 ||
      typeof option.text!=="string" || !/^[^?？<>\p{Cc}\p{Cs}\p{N}]{2,64}[?？]$/u.test(option.text) ||
      ![option.progress,option.pending,option.info].every(s=>typeof s==="string" && s.trim() && s.length<=64 && !/[<>\p{Cc}\p{Cs}]/u.test(s))) continue;
    const plan={action:"reply",text:option.text,progress:option.progress,pending:option.pending,info:option.info,...(typeof option.ask==="string"?{ask:option.ask}:{})};
    for (const answer of new Set(option.answers)) {
      const key=shortAnswer(answer);
      if (!key || key!==answer || /^(?:嗯+|呃+|哦+|啊+|好|对)$/u.test(key)) continue;
      // 同一短答对应不同分支时两个都不用。
      result.set(key,result.has(key)?null:plan);
    }
  }
  return result;
}

// 语义选择沿用当前轮的快答请求。不给长句、追问、附和、多个分句或有歧义的原话提供捷径。
// 只允许略过起首的口头停顿判断长度，送给快答和终稿核对的仍然是完整原话。
function alternatives(options,text) {
  const answer=shortAnswer(text.trim().replace(/^(?:嗯|啊|呃)[,，]\s*/u,""));
  if (!answer || /^(?:嗯+|呃+|哦+|啊+|好|对)$/u.test(answer)) return;
  const groups=new Map();
  for (const [word,plan] of options) {
    if (!plan) return;
    if (!groups.has(plan)) groups.set(plan,[]);
    groups.get(plan).push(word);
  }
  return Array.from(groups,([plan,answers])=>({plan,answers}));
}

function planningMode(value="exact") {
  if (!["exact","deep","semantic","both"].includes(value)) throw Error("未知的工作台提问规划模式");
  return value;
}

// 仅在本通内生效。首次未命中后不为随后的每次提问付费，命中才允许再准备一次。
function questionPlanner(services,replay) {
  const mode=planningMode(services.planningMode);
  const system=withSupplement(instructions,services.promptSnapshot,"question");
  const deepPlanning=mode==="deep" || mode==="both";
  const semantic=mode==="semantic" || mode==="both";
  let current=replay?.ready?{...replay.ready,controller:new AbortController(),ticket:{}}:undefined;
  let remaining=replay?.remaining??1,attempts=replay?.attempts??0;
  function clear() {
    clearTimeout(current?.timer);
    current?.controller.abort();
    current=null;
  }
  function ask(text,version,input) {
    clear();
    if (!remaining || attempts>=2 || !/^[^?？]*[?？]$/u.test(text)) return;
    attempts++;
    remaining--;
    const controller=new AbortController();
    const q=current={text,version,controller,ticket:{},input};
    const slot=version===0 && !input.通话.length?services.openingPlans?.(input.工作指导,text,mode,system):null;
    q.options=slot?.read();
    if (q.options) {q.cached=true;return;}
    return schedule(q,slot);
  }
  function schedule(q,slot) {
    const {controller,input}=q;
    const requestIds=q.requestIds=[];
    // 只延长后台任务的寿命。终稿决策同步取已完成结果，从不等规划请求。
    q.timer=setTimeout(()=>controller.abort(),deepPlanning?12000:4000);
    q.timer.unref?.();
    const request=()=>services.generate("question","",input,controller.signal,null,system,{deepPlanning});
    return Promise.resolve().then(()=>{
      controller.signal.throwIfAborted();
      const send=()=>services.withPreview?services.withPreview(true,request):request();
      return services.withPromptRequests?services.withPromptRequests(requestIds,send):send();
    }).then(data=>{
      if (current!==q || controller.signal.aborted) return;
      q.options=candidates(data);
      slot?.save(q.options);
    }).catch(()=>{
      if (!controller.signal.aborted) console.warn("下一问准备失败，将按客户实际发言处理。");
    }).finally(()=>clearTimeout(q.timer));
  }
  function played(text,receipt,version) {
    if (current && current.text===text && current.version===version && receipt==="done")
      current.complete=true;
    else clear();
  }
  function match(text,version) {
    if (semantic || !current?.complete || current.version+1!==version) return;
    return current.options?.get(shortAnswer(text));
  }
  function inspect(text,version) {
    if (!current?.complete || current.version+1!==version) return {};
    const {options,cached}=current;
    const usable=!!options?.size && (semantic?![...options.values()].includes(null):[...options.values()].some(Boolean));
    return {planReady:usable,planCached:!!cached,ticket:current.ticket,
      requestIds:current.requestIds,
      choices:semantic && usable?alternatives(options,text):undefined};
  }
  function replan() {
    if (!current?.complete || !current.input) return;
    current.cached=false;
    current.options=undefined;
    return schedule(current);
  }
  function captureReplay() {
    const ready=current?.complete && {text:current.text,version:current.version,complete:true,input:current.input,
      options:current.options,cached:current.cached};
    return {remaining,attempts,ready};
  }
  return {ask,played,match,inspect,clear,semantic,hit(){remaining=1;},replan,captureReplay};
}
module.exports={questionPlanner,openingPlans,planningMode};
