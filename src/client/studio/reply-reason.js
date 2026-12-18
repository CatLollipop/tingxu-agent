"use strict";

(()=>{
  const byId=id=>document.getElementById(id);
  const dialog=byId("replyReason"),run=byId("runReplyReason"),status=byId("replyReasonStatus");
  const calls=byId("replyReasonCalls"),program=byId("replyReasonProgram");
  const findings=byId("replyReasonFindings"),matches=byId("replyReasonMatches");
  const encoder=new TextEncoder();
  const literal=value=>typeof value==="string" && value.trim()?value:undefined;
  const originLabels={model:"当轮生成",preview:"复用了提前拟答",question:"复用了提前准备的问句",
    configured:"采用岗位配置",program:"由程序选择"};
  const playbackLabels={done:"本机已播完",interrupted:"播放被打断 · 下方是生成的全文",failed:"播放失败",
    playing:"播放中 · 下方是生成的全文",pending:"等待播放回执"};
  const configuredFields={
    工作目标:"岗位设定 → 工作目标",工作边界:"岗位设定 → 业务边界",沟通风格:"岗位设定 → 沟通风格",
    示范:"岗位设定 → 补充示范",应答要求:"业务资料 → 应答要求",参考话术:"话术与决策 → 常用接法",
    称谓依据:"岗位设定 → 角色名称和开场白",岗位决策:"话术与决策 → 决策提示",行动依据:"话术与决策 → 行动依据",
  };
  const moduleTitles={dialogue:"写给客户的回复",plan:"判断下一步",hearing:"识别分歧复核",question:"提前准备下一问"};
  const guidanceKeys=["工作目标","工作边界","沟通风格","示范","应答要求","参考话术","称谓依据"];
  const settingPaths={opening:"岗位设定 → 开场白",reminders:"通话控制 → 无响应提醒",
    silenceEnd:"通话控制 → 无响应结束语",closing:"通话控制 → 简短结束语",references:"话术与决策 → 常用接法与决策规则"};
  const actionLabels={reply:"回答",end:"收口",answerEnd:"答疑后收口",fragment:"继续听",wait:"等待",
    verify:"核实",offer:"征询",clarify:"澄清",confirm:"确认",keep:"保留原动作"};
  // 仅对真实发出的规则字段做归因。通话、客户本句、录音、转写差异等可留在本地请求详情中。
  const ruleKeys=["工作目标","工作边界","岗位决策","行动依据","行动依据格式","答复前核对",
    "本轮提醒","核对","重拟要求","许可核对","开场交接"];
  const unsafe=/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
  const analysisNote="手动分析会额外调用一次模型，仅发送这句 AI 答复、模型拟答和相关规则。";
  let active,pending;

  function add(parent,tag,text,cls="") {
    const el=document.createElement(tag);
    if (cls) el.className=cls;
    if (text!=null) el.textContent=text;
    parent.append(el);
    return el;
  }
  function parsed(text) {
    if (typeof text!=="string") return text;
    try {return JSON.parse(text);} catch {return text;}
  }
  function details(parent,label,cls="log-section") {
    const disclosure=add(parent,"details",null,cls);
    add(disclosure,"summary",label);
    return disclosure;
  }
  function raw(parent,label,object) {
    const disclosure=details(parent,label);
    disclosure.addEventListener("toggle",()=>{
      if (disclosure.open && !disclosure.querySelector("pre"))
        add(disclosure,"pre",JSON.stringify(object,null,2),"log-raw");
    });
  }
  function pair(parent,label,value) {
    if (!literal(value)) return;
    const row=add(parent,"div",null,"reason-fact");
    add(row,"strong",label);
    add(row,"p",value);
  }
  function programFacts(reason) {
    const {source,decision,warning,repairRejected}=reason;
    const origin=originLabels[reason.origin];
    program.replaceChildren();
    if (!source && !decision && !warning && !repairRejected && !origin) return;
    const section=add(program,"section");
    add(section,"h3","程序最后怎么处理");
    pair(section,"采用方式",origin);
    pair(section,"已匹配的配置来源",source?.label);
    pair(section,"可维护位置",settingPaths[source?.field]);
    pair(section,"采用的配置文字",source?.text);
    const actions=[["原定",decision?.proposed],["选用",decision?.selected]].filter(([,value])=>literal(value))
      .map(([label,value])=>label+" "+(actionLabels[value]??value));
    pair(section,"动作记录",actions.join(" → "));
    pair(section,"分项决策记录",decision?.reason);
    pair(section,"核对提示",warning);
    if (!repairRejected) return;
    const rejected=details(section,"重拟核对记录");
    rejected.open=true;
    pair(rejected,"程序命中的规则",repairRejected.rule);
    pair(rejected,"核对结果",repairRejected.reason);
    pair(rejected,"触发重拟的原因",repairRejected.trigger);
    pair(rejected,"要求保留的问句",repairRejected.required?.retainedQuestion);
    pair(rejected,"重拟前的正文",repairRejected.required?.originalText??repairRejected.originalText);
    pair(rejected,"模型返回的重拟正文",repairRejected.actual?.text??repairRejected.revisedText);
    pair(rejected,"程序最后保留的文字",repairRejected.recovery?.text);
  }

  function sourceFields(data) {
    const fields=[];
    function field(label,text,localOnly=false) {
      if (!literal(text)) return;
      fields.push({label:"#"+data.id+" "+data.label+" · "+label,text,id:data.id+"-"+(fields.length+1),localOnly});
    }
    function instruction(label,value) {
      if (typeof value==="string") field(label,value);
      else if (value && typeof value==="object" && !Array.isArray(value)) {
        for (const [key,child] of Object.entries(value)) instruction(label+" / "+key,child);
      }
    }
    for (const {role,content} of data.body.messages) {
      if (role==="system" && literal(content)) {
        const marker="\n\n岗位补充说明如下。";
        const supplement=content.lastIndexOf(marker);
        const module=moduleTitles[data.stage];
        field(module?"系统提示词 · "+module:"系统提示词",supplement<0?content:content.slice(0,supplement));
        if (supplement>=0) field("高级提示词 → "+(module??data.label)+" → 岗位补充说明",content.slice(supplement+2));
      }
      if (role!=="user") continue;
      const input=parsed(content);
      if (!input || typeof input!=="object") continue;
      for (const key of guidanceKeys) instruction(configuredFields[key],input.工作指导?.[key]);
      for (const key of ruleKeys) instruction(configuredFields[key]??"随本轮发送 · "+key,input[key]);
      field("业务资料 → 资料正文（仅本地查看）",input.工作指导?.业务资料,true);
    }
    return fields;
  }

  function returned(data) {
    const text=data.response?.choices?.[0]?.message?.content;
    const result=parsed(text);
    if (typeof result==="string") return [result];
    const options=Array.isArray(result?.options)?result.options.map(item=>item?.text):[];
    return [result?.text??result?.reply,...options].filter(literal);
  }

  function modelCall(data,fields,targets,candidates) {
    const call=details(calls,"#"+data.id+"　"+data.label+" · "+data.status,"reason-call");
    const body=add(call,"div",null,"reason-call-body");
    const texts=returned(data);
    if (texts.length) {
      add(body,"h4","模型返回的候选正文");
      for (const text of texts) {
        add(body,"blockquote",text);
        candidates.push({label:"#"+data.id+" "+data.label,text});
      }
    } else {
      const output=parsed(data.response?.choices?.[0]?.message?.content);
      add(body,"p",literal(output?.action)?"模型返回的动作建议 · "+output.action:"此记录没有候选回复正文。","reason-note");
    }
    if (fields.length) {
      const list=details(body,"查看实际发出的提示词与资料 · "+fields.length+" 项");
      for (const field of fields) {
        const item=details(list,field.label);
        targets.set(field.id,{call,list,item});
        item.addEventListener("toggle",()=>{
          if (item.open && !item.querySelector("pre")) add(item,"pre",field.text,"log-text");
        });
      }
    }
    raw(body,"查看完整请求（含本轮上下文）",{method:data.method,url:data.url,body:data.body});
    if (data.response!=null) raw(body,"查看模型原始返回",data.response);
    if (data.error) pair(body,"模型请求错误",data.error);
  }

  function clip(text,limit) {
    return text.slice(0,limit).replace(/[\uD800-\uDBFF]$/u,"");
  }
  function pieces(text) {
    const fragments=[];
    for (let rest=text;rest.length>4200;) {
      // 优先沿原有换行切分，便于一条规则整段保留。原文始终可以在本地展开。
      const boundary=rest.lastIndexOf("\n",4200);
      const part=clip(rest,boundary>=1000?boundary+1:4200);
      fragments.push(part);
      rest=rest.slice(part.length);
      if (rest.length<=4200 && literal(rest)) fragments.push(rest);
    }
    return fragments.length?fragments:[text];
  }
  function analysisRequest(reply,candidates,groups) {
    const sources=[],origin=new Map(),known=new Set();
    const input={reply:clip(reply,320),candidates:candidates.filter(({text})=>!unsafe.test(text)).slice(0,8)
      .map(({label,text})=>({label:clip(label,100),text:clip(text,900)})),sources};
    const items=groups.map(group=>group.filter(field=>!field.localOnly).flatMap(field=>pieces(field.text).map((text,index)=>
      ({field,id:field.id+"-"+(index+1),label:clip(field.label,100),text}))));
    // 轮询各请求的证据，避免并行决策的规则被首个拟答的大段内容挤掉。
    for (let column=0;items.some(group=>group[column]) && sources.length<24;column++) {
      for (const group of items) {
        const part=group[column];
        if (!part || !literal(part.text) || unsafe.test(part.text) || known.has(part.text) || sources.length===24) continue;
        const {field,...source}=part;
        sources.push(source);
        const encoded=JSON.stringify(input);
        if (encoder.encode(encoded).length>26000 || encoder.encode(JSON.stringify(encoded)).length>28000) {
          sources.pop();
          continue;
        }
        known.add(source.text);
        origin.set(source.id,field);
      }
    }
    return {input,origin,partial:items.flat().some(({text})=>literal(text) && !known.has(text))};
  }

  function open({text,kind,reason={},playback}) {
    if (!literal(text) || dialog.open) return;
    reset();
    byId("replyReasonText").textContent=text;
    const receipt=typeof playback==="function"?playback():playback;
    byId("replyReasonPlayback").textContent=playbackLabels[receipt]??literal(receipt)??"暂无完整播放回执";
    programFacts(reason);
    calls.replaceChildren();
    const ids=[...new Set(Array.isArray(reason.requestIds)?reason.requestIds:[])];
    const records=window.callLog?.forRequests(ids)??[];
    const noCall=reason.origin==="configured" || reason.origin==="program";
    const recorded=ids.length>records.length?
      "有 "+(ids.length-records.length)+" 次关联请求的详情缺失。下方仅列出能核对的记录。":
      records.length?"以下记录与这句相连。模型候选经程序核对后才可能采用。":
      noCall?"此处没有关联的模型请求可供核对。请查看上方的程序或配置记录。":
      reason.origin==="question" && !reason.cached?"复用了准备好的问句，本通没有对应的原始生成请求可供核对。":
      kind==="opening"?"本通未记录这句开场白的来源。":"本通未记录这句与模型请求的关联。";
    byId("replyReasonCallsNote").textContent=reason.cached?
      "问句来自提前准备的缓存，原始生成请求没有保留在本通。"+(ids.length?recorded:""):recorded;
    const targets=new Map(),candidates=[],groups=[];
    for (const record of records) {
      const fields=sourceFields(record);
      groups.push(fields);
      modelCall(record,fields,targets,candidates);
    }
    // 兜底句由程序选用。手动分析应指向模型写的那句，避免把兜底误归因于模型提示词。
    const programChanged=reason.origin==="program";
    const draft=literal(reason.repairRejected?.actual?.text)??candidates.at(-1)?.text;
    const target=programChanged?draft:text;
    const request=analysisRequest(target??"",candidates,groups);
    byId("replyReasonFindingsTitle").textContent=programChanged?"可能影响模型拟答的提示词":"可能影响这句的提示词";
    active={...request,targets};
    run.disabled=!target || !request.input.sources.length || unsafe.test(request.input.reply);
    status.textContent=run.disabled?"当前缺少可用于分析的规则或回复。":(programChanged?
      "这句由程序选用。手动分析仅对照模型拟答及相关规则，会额外调用一次模型。":analysisNote)+
      (request.partial?"本次只分析能装入请求的部分，完整原文仍可在上方查看。":"");
    dialog.showModal();
    dialog.querySelector(".scroll").scrollTop=0;
  }

  function locate({call,list,item}) {
    call.open=list.open=item.open=true;
    item.querySelector("summary").focus({preventScroll:true});
    item.scrollIntoView({block:"nearest"});
  }

  run.onclick=async()=>{
    if (run.disabled || !active) return;
    const {input,origin,targets}=active;
    const task=pending=new AbortController();
    run.disabled=true;
    status.textContent="正在对照已发送的提示词和本句回复。";
    findings.hidden=true;
    matches.replaceChildren();
    try {
      const response=await fetch("/reply-explanation",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify(input),signal:task.signal});
      const result=await response.json();
      if (!response.ok) throw Error(literal(result?.error)??"本机排查服务暂不可用。");
      if (task!==pending || !dialog.open) return;
      status.textContent=result.summary;
      for (const {id,quote,reason} of result.matches??[]) {
        const field=origin.get(id),target=targets.get(field?.id);
        if (!target || !literal(quote) || !field.text.includes(quote)) continue;
        const item=add(matches,"li");
        add(item,"strong",field.label);
        add(item,"blockquote",quote);
        add(item,"p",reason);
        const link=add(item,"button","定位到当时发送的原文","plain");
        link.type="button";
        link.onclick=()=>locate(target);
      }
      findings.hidden=!matches.childElementCount;
      if (!findings.hidden) findings.scrollIntoView({block:"nearest"});
    } catch (error) {
      if (task===pending)
        status.textContent=error instanceof TypeError || error instanceof SyntaxError?
          "未收到本机排查结果，可以重试。":error.message;
    } finally {
      if (task===pending) {
        pending=undefined;
        run.disabled=false;
      }
    }
  };

  function reset() {
    pending?.abort();
    pending=active=undefined;
    if (dialog.open) dialog.close();
    findings.hidden=true;
    matches.replaceChildren();
  }
  dialog.addEventListener("close",()=>{if (!dialog.open) reset();});
  window.replyReason={open,reset};
})();
