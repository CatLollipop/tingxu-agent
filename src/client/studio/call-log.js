"use strict";
(() => {
  const byId=id=>document.getElementById(id);
  const dialog=byId("inspect"),list=byId("logList"),expand=byId("expand"),foot=byId("logFoot");
  const note=foot.textContent,entries=new Map();
  const labels={start:"请求中",done:"已返回",cancelled:"已取消",error:"失败",unknown:"结果未知"};
  const stages={
    dialogue:{
      label:"正式拟答",purpose:"根据岗位和本轮对话拟写回复。程序核对后决定实际播出内容。",
      result:"这是候选回复。实际播出了什么，请看对练记录。",
    },
    plan:{
      label:"业务决策",purpose:"判断客户要办什么、哪些联系已同意或拒绝，以及本通是否该继续。程序会再核对证据。",
      result:"这是模型的决策建议。核对实际回复、许可和待办时，请看对练记录。",
    },
    hearing:{
      label:"识别复核",purpose:"根据通话和转写差异判断是否需要澄清或收口，按识别情况触发。",
      result:"这是转写差异的处理建议。",
    },
    question:{
      label:"提前准备问句",purpose:"为客户可能的回答准备备选问句。程序会对照实播和客户终稿核验能否复用。",
      result:"这是备选问句。可以在对练记录中核对实际采用了哪一句。",
    },
    strategy:{
      label:"任务规划",purpose:"在启用后台规划的模式中，为后续步骤提出可参考的建议。",
      result:"这是供后续轮次参考的建议。",
    },
    expect:{
      label:"验收预期",purpose:"开启逐轮验收后，先用答复前的通话和岗位标准判断这轮应当怎么做。",
      result:"这是验收模型给出的预期，调用时未读取本轮答复。",
    },
    assess:{
      label:"核对评分",purpose:"开启逐轮验收后，用回复、播放回执和前一步的预期核对本轮表现。",
      result:"这是验收模型的核对结果，最终判定请查看本通评分。",
    },
  };
  const pretty=value=>JSON.stringify(value,null,2);
  const two=n=>String(n).padStart(2,"0");
  let timer;
  function node(parent,tag,style,text) {
    const el=document.createElement(tag);
    el.className=style;
    if (text!=null) el.textContent=text;
    parent.append(el);
    return el;
  }
  function parsed(text) {
    if (typeof text!=="string") return text;
    try {return JSON.parse(text);} catch {return text;}
  }
  function clock(at) {
    const d=new Date(at);
    return [d.getHours(),d.getMinutes(),d.getSeconds()].map(two).join(":")+"."+String(d.getMilliseconds()).padStart(3,"0");
  }
  async function copy(value) {
    clearTimeout(timer);
    const text=pretty(value);
    try {
      await navigator.clipboard.writeText(text);
      foot.textContent="已复制 JSON，包含本通对练内容，请妥善保管。";
      timer=setTimeout(()=>{foot.textContent=note;},3200);
    } catch {
      foot.textContent="浏览器未允许自动复制，请手动复制选中的内容。";
      const field=node(foot,"textarea","log-manual");
      field.readOnly=true;
      field.setAttribute("aria-label","手动复制调用记录");
      field.value=text;
      field.focus();
      field.select();
      field.onblur=()=>{foot.textContent=note;};
    }
  }
  // 结构化内容按实际消息和字段顺序展开。所有用户输入、指令、服务端返回都作为纯文本处理。
  function fields(parent,value) {
    if (!value || typeof value!=="object" || Array.isArray(value)) {
      node(parent,"pre","log-text",typeof value==="string"?value:pretty(value));
      return;
    }
    const table=node(parent,"div","log-fields");
    for (const [key,v] of Object.entries(value)) {
      const row=node(table,"div","log-pair");
      node(row,"div","log-label",key);
      const cell=node(row,"div","log-value");
      if (key==="通话" && Array.isArray(v) && v.length && v.every(line=>Array.isArray(line) && line.length===2)) {
        for (const [who,text] of v) {
          const line=node(cell,"div","log-turn");
          node(line,"strong","",who);
          node(line,"span","",text);
        }
      } else if (key==="工作指导" && v && typeof v==="object") {
        fields(cell,v);
      } else {
        cell.textContent=typeof v==="string" && v?v:pretty(v);
      }
    }
    if (!table.childElementCount) table.textContent="{}";
  }
  function stageInfo(data) {
    if (data.stage==="dialogue" && data.preview) return {
      ...stages.dialogue,label:"提前拟答",purpose:"根据客户尚未定稿的话提前写候选回复。程序会在收到正式终稿后核对。",
    };
    if (data.stage==="dialogue" && data.retry) return {
      ...stages.dialogue,label:"重新拟答",purpose:"上一份拟答未通过核对，本次按请求中的修正要求重新拟答。",
    };
    if (data.stage==="question" && data.body.thinking?.type==="enabled")
      return {...stages.question,label:"深度准备问句"};
    return stages[data.stage]??{label:data.stage,purpose:"可展开查看这次模型请求中的指令和资料。",
      result:"这是该模型调用返回的内容。"};
  }
  function context(pane,data) {
    const {messages,...parameters}=data.body;
    node(pane,"p","log-explain","下方按消息顺序整理本次发给模型的指令与资料。");
    const params=node(pane,"details","log-section");
    node(params,"summary","","模型和请求参数");
    fields(params,parameters);
    messages.forEach(({role,content},index)=>{
      const part=node(pane,"details","log-section");
      const caption=role==="system"?"系统提示词":role==="user"?"本次请求提供的资料":"历史消息";
      node(part,"summary","",two(index+1)+"　"+caption);
      part.open=role!=="system";
      fields(part,role==="system"?content:parsed(content));
    });
  }
  function response(pane,data) {
    pane.replaceChildren();
    const status=labels[data.phase]+(data.httpStatus?" · HTTP "+data.httpStatus:"");
    node(pane,"p","log-path",status+(data.error?" · "+data.error:""));
    if (data.response==null) return;
    const output=data.response.choices?.[0]?.message?.content;
    if (output) {
      node(pane,"p","log-explain",stageInfo(data).result);
      fields(pane,parsed(output));
    }
    const raw=node(pane,"details","log-section");
    node(raw,"summary","","返回 JSON（已脱敏）");
    node(raw,"pre","log-raw",pretty(data.response));
  }
  function build(entry) {
    const {data,item}=entry;
    const box=node(item,"div","log-box");
    node(box,"p","log-purpose",stageInfo(data).purpose);
    entry.usage=node(box,"div","log-usage",usageText(data));
    const tabs=node(box,"div","log-tabs");
    const panes=["本轮判断资料","实际发送消息","模型返回"].map((name,i)=>{
      const tab=node(tabs,"button","",name);
      const pane=node(box,"div","log-pane");
      pane.hidden=i!==0;
      tab.setAttribute("aria-pressed",String(i===0));
      tab.onclick=()=>{
        panes.forEach(part=>{
          part.tab.setAttribute("aria-pressed",String(part.tab===tab));
          part.pane.hidden=part.tab!==tab;
        });
        if (i===1 && !pane.childElementCount) {
          node(pane,"p","log-path",data.method+"  "+data.url);
          node(pane,"p","log-explain","这是实际请求体的记录，密钥已隐藏。");
          node(pane,"pre","log-raw",pretty(data.body));
        }
        if (i===2 && !pane.childElementCount) response(pane,data);
      };
      return {tab,pane};
    });
    node(tabs,"button","log-copy","复制本次").onclick=()=>copy(data);
    context(panes[0].pane,data);
    entry.result=panes[2].pane;
  }
  function expanded() {
    const all=entries.size && [...entries.values()].every(e=>e.item.open);
    expand.textContent=all?"全部收起":"全部展开";
  }
  function usageText(data) {
    const usage=data.response?.usage;
    const counts=[["输入",usage?.prompt_tokens],["输出",usage?.completion_tokens],
      ["其中推理",usage?.completion_tokens_details?.reasoning_tokens??usage?.reasoning_tokens],
      ["缓存命中",usage?.prompt_cache_hit_tokens??usage?.prompt_tokens_details?.cached_tokens],
      ["合计",usage?.total_tokens]];
    const text=counts.filter(([,n])=>Number.isFinite(n)).map(([name,n])=>name+" "+n).join("　");
    return data.body.model+(text?"　·　"+text+" tokens":"");
  }
  function summary() {
    const usage=[...entries.values()].map(e=>e.data.response?.usage?.total_tokens).filter(Number.isFinite);
    const total=usage.reduce((a,b)=>a+b,0).toLocaleString("zh-CN");
    byId("totals").textContent=entries.size+" 次调用"+(usage.length?"　·　"+total+" tokens"+
      (usage.length<entries.size?"（"+usage.length+" 次有用量）":""):"");
    byId("count").textContent=entries.size;
    byId("copyLog").disabled=expand.disabled=!entries.size;
    expanded();
  }
  function add(event) {
    if (!entries.size) list.replaceChildren();
    const data={...event};
    const user=data.body.messages.findLast(m=>m.role==="user");
    const input=parsed(user?.content);
    const text=data.stage==="strategy"?input?.通话?.at(-1)?.[1]:data.stage==="question"?input?.正在提问:input?.客户本句;
    const item=node(list,"details","log-entry");
    const head=node(item,"summary","log-head");
    node(head,"span","log-id","#"+two(data.id));
    node(head,"span","log-kind",stageInfo(data).label);
    node(head,"span","log-time",clock(data.at));
    const ms=node(head,"span","log-ms");
    const state=node(head,"span","log-state");
    node(head,"span","log-line",typeof text==="string"?text:data.body.model);
    const entry={item,state,ms,data};
    entries.set(data.id,entry);
    item.ontoggle=()=>{
      if (item.open && !entry.result) build(entry);
      expanded();
    };
    return entry;
  }
  // 只更新这次请求的状态和返回。并发请求乱序完成时，已展开的上下文、选择和滚动位置保持原样。
  function update(entry) {
    const {data,item,state,ms,result}=entry;
    item.dataset.phase=data.phase;
    state.textContent=labels[data.phase];
    ms.textContent=Number.isFinite(data.ms)?data.ms+" ms":"";
    if (entry.usage) entry.usage.textContent=usageText(data);
    if (result?.childElementCount) response(result,data);
  }
  function log(event) {
    if (event?.type!=="llmTrace") return;
    let entry=entries.get(event.id);
    if (event.phase==="start") {
      if (entry) return;
      entry=add(event);
    } else {
      if (!entry) return;
      const {at,...fields}=event;
      Object.assign(entry.data,fields,{finishedAt:at});
    }
    update(entry);
    summary();
  }
  function end() {
    for (const entry of entries.values()) {
      if (entry.data.phase==="start") {
        entry.data.phase="unknown";
        update(entry);
      }
    }
  }
  function reset() {
    clearTimeout(timer);
    entries.clear();
    list.replaceChildren();
    foot.textContent=note;
    const blank=node(list,"div","log-empty");
    node(blank,"strong","","本通还没有模型调用");
    node(blank,"p","","发起模型调用后，可查看它负责什么、发了哪些消息、返回了什么。");
    summary();
  }
  byId("trace").onclick=()=>dialog.showModal();
  byId("copyLog").onclick=()=>copy([...entries.values()].map(e=>e.data));
  expand.onclick=()=>{
    const open=[...entries.values()].some(e=>!e.item.open);
    for (const {item} of entries.values()) item.open=open;
    expanded();
  };
  function forRequests(ids) {
    return ids.map(id=>entries.get(id)?.data).filter(Boolean)
      .map(data=>({...data,label:stageInfo(data).label,status:labels[data.phase]}));
  }
  window.callLog={begin:reset,log,end,reset,forRequests};
  reset();
})();
