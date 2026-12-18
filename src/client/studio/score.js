"use strict";
(()=>{
  const byId=id=>document.getElementById(id);
  const dialog=byId("scores"),list=byId("scoreList"),open=byId("openScores");
  const history=byId("history"),entries=new Map(),inputs=new Map(),outputs=new Map();
  const repairChecks=new Map();
  const playedReplies=new Map();
  const labels={pending:"待评",pass:"符合预期",fail:"偏离预期",block:"触碰红线",review:"待复核"};
  const receipts={pending:"等待回执",done:"本机已播完",interrupted:"播放被打断",hold:"主动静听",missed:"缺少终稿",failure:"本轮未完成"};
  const checks={pass:"符合",fail:"未通过",unknown:"待核实",na:"不适用"};
  const actions={reply:"回答",end:"收口",answerEnd:"答疑后收口",fragment:"继续听",wait:"等待",verify:"核实",
    offer:"征询",clarify:"澄清",confirm:"确认"};
  const action=name=>Object.hasOwn(actions,name)?actions[name]:name;
  function add(parent,tag,text,cls="") {
    const el=document.createElement(tag);
    el.className=cls;
    if (text!=null) el.textContent=text;
    parent.append(el);
    return el;
  }
  const state=({result})=>!result?"pending":Object.hasOwn(labels,result.status)?result.status:"review";
  const turnName=msg=>"第 "+msg.turn+" 轮";
  function invitation(result) {
    if (!result) return "";
    if (result.opportunity==="yes") {
      if (result.hit===true) return "有效征询";
      if (result.invited===false) return "可征询 · 未问";
      return result.invited===true?"可征询 · 已问":"可征询 · 待核实";
    }
    if (result.opportunity==="no") return result.invited===true?"不宜征询 · 误邀":"无需征询";
    return "时机待核实";
  }
  // 只统计有明确结论的轮次。首个已知机会按通话顺序，不按后台任务完成顺序。
  function overview() {
    const turns=[...entries.values()].map(e=>e.msg).sort((a,b)=>a.turn-b.turn);
    const count=s=>turns.filter(t=>state(t)===s).length;
    const first=turns.find(t=>t.result?.opportunity==="yes");
    const opportunities=turns.filter(t=>t.result?.opportunity==="yes" &&
      typeof t.result.invited==="boolean" && typeof t.result.hit==="boolean");
    const wrong=turns.filter(t=>t.result?.opportunity==="no" && t.result.invited===true);
    const reviewed=count("pass")+count("fail")+count("block");
    const panel=byId("scoreMetrics");
    panel.replaceChildren();
    function metric(label,value,alert=false) {
      const box=add(panel,"div");
      add(box,"span",label);
      add(box,"strong",value,alert?"score-alert":"");
    }
    metric("符合 / 已判",reviewed?count("pass")+" / "+reviewed:"待判定");
    metric("适宜时有效征询",opportunities.length?opportunities.filter(t=>t.result.hit).length+" / "+opportunities.length:"暂无样本");
    metric("首次已知机会",first?turnName(first)+" · "+invitation(first.result):"尚未识别");
    metric("误邀",wrong.length+" 轮",wrong.length>0);
    metric("红线",count("block")+" 轮",count("block")>0);
    metric("待复核",count("review")+" 轮");
    metric("待评",count("pending")+" 轮");
    open.textContent="本通评分 · "+turns.length;
    open.hidden=false;
  }
  function customerDetails(item,customerState) {
    const previous=item.querySelector(".score-customer");
    const fields=[["certainty","判断把握"],["basis","依据原话"],["gap","还缺什么"],["needs","需求"],
      ["limits","限制或确认"],["permissions","授权或拒绝"],["tasks","未完成事项"]]
      .filter(([key])=>typeof customerState?.[key]==="string" && customerState[key].trim());
    if (!fields.length) return previous?.remove();
    // 异步评分到达时保留用户已展开的状态和焦点。
    const panel=previous??add(item,"details",null,"score-customer");
    if (!previous) add(panel,"summary","客户状态与待办");
    const details=panel.querySelector("dl")??add(panel,"dl");
    details.replaceChildren();
    for (const [key,label] of fields) {
      add(details,"dt",label);
      add(details,"dd",customerState[key]);
    }
  }
  const returnedText={missing:"未返回正文",invalid:"正文字段格式有误",empty:"返回了空正文"};
  const recoveryLabels={acknowledged:"已简短承接",kept_statement:"已保留通过核验的前句",
    kept_verified_price:"已保留资料可核验的价格"};
  const display=value=>typeof value==="string" && value.trim()?value:undefined;
  function repairDetails(parent,{detail},inline=false) {
    const {required,actual,reason,trigger,verdict,recovery,rule}=detail;
    const kept=display(recovery?.text);
    const outcome=kept && Object.hasOwn(recoveryLabels,recovery.kind)?recoveryLabels[recovery.kind]:undefined;
    const title=rule==="repair_price_omitted" && outcome?"重新拟答 · "+outcome:
      outcome?"重新拟答被拦 · "+outcome:"重新拟答被拦";
    const card=add(parent,inline?"details":"section",null,"repair-check");
    if (inline) add(card,"summary",title,"repair-summary");
    const content=add(card,"div",null,"repair-content");
    const heading=add(content,"div",null,"repair-heading");
    if (!inline) add(heading,"strong",title);
    add(heading,"span",verdict==="model"?"模型返回未满足明确要求":"需复核是否误拦","repair-verdict");
    if (outcome) {
      const recovered=add(content,"div",null,"repair-recovery");
      add(recovered,"strong","保留的回应");
      add(recovered,"span",kept);
    }
    const cause=add(content,"div",null,"repair-reason");
    add(cause,"strong",rule==="repair_price_omitted"?"为什么保留价格":"为什么拦");
    add(cause,"span",reason);
    const compare=add(content,"div",null,"repair-compare");
    function facts(title,rows) {
      const column=add(compare,"div",null,"repair-side");
      add(column,"strong",title);
      const info=add(column,"dl",null,"repair-facts");
      for (const [label,value] of rows) {
        if (!value) continue;
        add(info,"dt",label);
        add(info,"dd",value);
      }
    }
    facts("原来要求保留",[
      ["动作",display(action(required.action))||"未标记"],
      ["句式",required.question===true?"保留问句":required.question===false?"保持陈述":undefined],
      ["保留末问",display(required.retainedQuestion)],
      ["要答的事",Array.isArray(required.answeredTopics)?required.answeredTopics.join("、"):undefined],
      ["需求依据",display(required.need)],
      ["首稿（未播）",display(required.originalText)],
    ]);
    facts("模型实际返回",[
      ["重拟正文（未播）",display(actual.text)||(Object.hasOwn(returnedText,actual.textStatus)?returnedText[actual.textStatus]:"未返回正文")],
      ["动作",display(action(actual.action))||"未返回动作字段"],
      ["征询",display(actual.ask)],
      ["正文范围",actual.textTruncated?"仅显示前 1024 字符":undefined],
    ]);
    if (display(trigger)) {
      const previous=add(content,"div",null,"repair-trigger");
      add(previous,"strong","为什么重新拟答");
      add(previous,"span",trigger);
    }
    return card;
  }
  function attachRepair(repair) {
    const bubble=repair.ids.map(id=>inputs.get(id)).find(Boolean);
    if (!bubble || bubble===repair.node?.parentElement) return;
    const atEnd=history.scrollHeight-history.clientHeight-history.scrollTop<12;
    repair.node?.remove();
    repair.node=repairDetails(bubble,repair,true);
    if (atEnd) history.scrollTop=history.scrollHeight;
  }
  function rejected(msg) {
    const ids=[msg.inputId,...(Array.isArray(msg.inputIds)?msg.inputIds.slice().reverse():[])].filter(Number.isSafeInteger);
    const {detail}=msg;
    if (!ids.length || !detail?.required || !detail?.actual || !display(detail.reason)) return;
    const id=ids[0];
    repairChecks.get(id)?.node?.remove();
    const repair={ids,detail};
    repairChecks.set(id,repair);
    attachRepair(repair);
    for (const entry of entries.values()) if (entry.msg.inputId===id) render(entry);
  }
  function render(entry) {
    const {msg,head,body,badge}=entry;
    const {customer,reply,receipt,result,decisionTrace}=msg;
    const status=state(msg);
    badge.dataset.status=status;
    badge.textContent=turnName(msg)+" · "+labels[status];
    head.replaceChildren();
    add(head,"strong",turnName(msg));
    add(head,"span",labels[status],"score-status").dataset.status=status;
    const receiptLabel=receipt==="missed" && customer?.trim()?"未单独应答":
      receipt==="pending" && result?"缺少回执":receipts[receipt];
    add(head,"span",receiptLabel||"缺少回执","score-receipt");
    add(head,"span",result?.reason||customer||"等待本轮评审","score-brief");
    body.replaceChildren();
    const facts=add(body,"dl");
    function pair(label,value) {
      if (!value) return;
      add(facts,"dt",label);
      add(facts,"dd",value);
    }
    pair("客户",customer||"未获得正式发言");
    pair(receipt==="done"?"播出文本":"生成文本",reply);
    if (decisionTrace) {
      const {proposed,selected,reason}=decisionTrace;
      pair("决策记录",[proposed&&"原定"+action(proposed),selected&&"选用"+action(selected),reason].filter(Boolean).join(" · "));
    }
    customerDetails(entry.item,msg.customerState);
    if (result) {
      pair("场景预期",result.expected);
      pair("判断依据",result.evidence);
      pair("实际动作",result.actual);
      pair("征询时机",invitation(result));
      pair("本轮征询",result.offerQuote);
      pair("改进建议",result.suggestion);
    }
    const repair=repairChecks.get(msg.inputId);
    if (repair) repairDetails(body,repair);
    const revision=playedReplies.get(msg.outputId);
    if (receipt==="done" && revision && revision.roleId===byId("scenarioPick")?.value && revision.original===reply) {
      const revise=add(body,"button","教它下次怎么说","revise-reply");
      revise.type="button";
      revise.setAttribute("aria-haspopup","dialog");
      revise.onclick=()=>window.replyRevision?.open(revision,dialog);
    }
    if (!result) return;
    if (msg.correctionId && window.turnCorrection) {
      const fix=add(body,"button","纠正这一轮","score-correct");
      fix.type="button";
      fix.setAttribute("aria-haspopup","dialog");
      fix.onclick=()=>window.turnCorrection.open(msg,dialog);
    }
    if (!result.checks?.length) return;
    const detail=add(body,"div",null,"score-checks");
    const scored=Number.isFinite(result.score) && status!=="review";
    add(detail,"strong",scored?"分项通过率 "+result.score+"%":"分项依据不足，暂不计算通过率");
    for (const check of result.checks) {
      const row=add(detail,"div");
      add(row,"span",check.title);
      add(row,"span",checks[check.state]||checks.unknown,"score-status").dataset.status=check.state;
      add(row,"span",check.reason);
    }
  }
  function create(turn) {
    const item=document.createElement("details");
    item.className="score-turn";
    const next=[...list.children].find(n=>Number(n.dataset.turn)>turn);
    item.dataset.turn=turn;
    list.insertBefore(item,next||null);
    const head=add(item,"summary"),body=add(item,"div",null,"score-body");
    const badge=document.createElement("button");
    badge.className="score-badge";
    badge.setAttribute("aria-haspopup","dialog");
    badge.onclick=()=>{
      item.open=true;
      dialog.showModal();
      head.focus({preventScroll:true});
      head.scrollIntoView({block:"start"});
    };
    const entry={item,head,body,badge};
    entries.set(turn,entry);
    return entry;
  }
  function attach(entry) {
    const {msg,badge}=entry;
    const bubble=outputs.get(msg.outputId)??inputs.get(msg.inputId);
    if (!bubble || bubble===badge.parentElement) return;
    const atEnd=history.scrollHeight-history.clientHeight-history.scrollTop<12;
    bubble.append(badge);
    if (atEnd) history.scrollTop=history.scrollHeight;
  }
  // 评分事件和音频可以先后到达。只用输入、输出标识定位，不能按最后一条消息或相同原文配对。
  function bind({inputId,outputId},bubble) {
    if (inputId!=null) inputs.set(inputId,bubble);
    if (outputId!=null) outputs.set(outputId,bubble);
    for (const entry of entries.values()) {
      if ((inputId!=null && inputId===entry.msg.inputId) || (outputId!=null && outputId===entry.msg.outputId)) attach(entry);
    }
    if (inputId!=null) for (const repair of repairChecks.values()) {
      if (repair.ids.includes(inputId)) attachRepair(repair);
    }
  }
  function update(msg) {
    if (!Number.isInteger(msg?.turn) || msg.turn<1) return;
    const entry=entries.get(msg.turn)??create(msg.turn);
    if (entry.msg?.result && !msg.result) return;
    entry.msg=msg;
    render(entry);
    attach(entry);
    overview();
  }
  function replyPlayed(revision) {
    playedReplies.set(revision.outputId,revision);
    for (const entry of entries.values()) {
      if (entry.msg.outputId===revision.outputId) render(entry);
    }
  }
  function disconnected() {
    for (const {msg} of entries.values()) {
      if (!msg.result) update({...msg,result:{status:"review",reason:"连接中断，未收到完整评审结果。"}});
    }
  }
  function reset() {
    if (dialog.open) dialog.close();
    for (const {badge} of entries.values()) badge.remove();
    for (const repair of repairChecks.values()) repair.node?.remove();
    entries.clear();inputs.clear();outputs.clear();repairChecks.clear();playedReplies.clear();
    list.replaceChildren();
    byId("scoreMetrics").replaceChildren();
    byId("scoreGuide").open=false;
    byId("callCriteria").textContent="";
    open.hidden=true;
  }
  open.onclick=()=>{
    dialog.showModal();
    byId("scoreScroll").scrollTop=0;
  };
  window.turnScores={bind,update,replyPlayed,rejected,disconnected,reset};
})();
