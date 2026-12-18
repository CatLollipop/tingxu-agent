"use strict";

(()=>{
  const el=id=>document.getElementById(id);
  const panel=el("turnCorrection"),form=el("correctionForm"),expectation=el("correctionExpectation");
  const suggestion=el("correctionSuggestion"),examples=el("correctionCases"),resultPanel=el("correctionResults");
  const propose=el("proposeCorrection"),compare=el("runCorrection"),activate=el("activateCorrection");
  const retry=el("correctionRetry");
  const recommendation=el("correctionRecommendation"),recommendationText=el("correctionRecommendationText");
  const adopt=el("adoptCorrectionRecommendation"),skip=el("skipCorrectionRecommendation");
  const actions={reply:"回答",offer:"征询",clarify:"澄清",verify:"核实",confirm:"确认",keep:"继续本通",end:"收口",
    stop:"收口",answerEnd:"答疑后收口",fragment:"继续听",wait:"等待",status:"说明进度"};
  const scores={pass:"符合预期",fail:"偏离预期",block:"触碰红线",review:"待复核"};
  const verdicts={meets:"达标",misses:"未达标",unclear:"待核"};
  const areas={recognition:"语音识别",playback:"播放和打断",system:"程序运行",business:"岗位设定或业务资料",insufficient:"证据不足"};
  const audioUrls=new Set();
  let turn,scoreDialog,data,trial,version,busy=false;
  const actionName=value=>actions[value]??value;

  function add(parent,tag,text,className) {
    const node=document.createElement(tag);
    if (text!==undefined) node.textContent=text;
    if (className) node.className=className;
    parent.append(node);
    return node;
  }
  function info(text,error=false) {
    const notice=el("correctionNotice");
    notice.textContent=text;
    notice.dataset.error=String(error);
  }
  function pair(list,label,text) {
    if (!text) return;
    add(list,"dt",label);add(list,"dd",text);
  }
  function media(parent,base64,label) {
    if (!base64) return;
    const pcm=Uint8Array.from(atob(base64),byte=>byte.charCodeAt(0));
    const url=URL.createObjectURL(new Blob([pcm],{type:"audio/wav"}));
    audioUrls.add(url);
    const audio=add(parent,"audio");
    audio.controls=true;audio.preload="metadata";audio.src=url;
    audio.setAttribute("aria-label",label);
  }
  function clearResults() {
    for (const url of audioUrls) URL.revokeObjectURL(url);
    audioUrls.clear();
    resultPanel.replaceChildren();resultPanel.hidden=true;
    trial=undefined;
  }
  function controls() {
    panel.setAttribute("aria-busy",String(busy));
    expectation.readOnly=busy||Boolean(version);
    propose.disabled=busy||Boolean(version)||!expectation.value.trim();
    compare.disabled=busy||Boolean(version)||!data?.canReplay;
    activate.hidden=Boolean(version)||trial?.ready!==true;
    activate.disabled=busy||trial?.ready!==true;
    const adopted=data?.adopted===true || Boolean(data?.proposal?.adoptedText);
    adopt.disabled=busy||Boolean(version)||adopted;
    adopt.textContent=adopted?"已采纳":"原样采纳";
    skip.disabled=busy||Boolean(version);
    const failed=!adopted && trial?.ready===false && [trial.original?.verdict,trial.counterexample?.verdict]
      .some(verdict=>["misses","unclear"].includes(verdict?.after));
    retry.hidden=!failed;
    retry.disabled=busy;
    propose.textContent=retry.hidden?"生成规则建议":"重新生成建议";
    el("correctionHistory").hidden=!version;
    el("closeCorrection").disabled=busy;
  }
  async function request(action,fields) {
    const res=await fetch("/turn-correction",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action,...fields})});
    const json=await res.json();
    if (!res.ok) throw new Error(json.error||"本机纠正服务暂不可用。");
    return json;
  }
  async function run(job) {
    if (busy) return;
    busy=true;controls();
    try {await job();}
    catch (error) {info(error instanceof TypeError?"无法连接本机工作台，请重试。":error.message,true);}
    finally {busy=false;controls();}
  }
  function context(original) {
    const base=el("correctionContext");
    base.replaceChildren();
    const facts=add(base,"dl");
    pair(facts,"上一句实播",original?.previousAssistant??turn.previousAssistant);
    pair(facts,"客户原话",original?.customer??turn.customer);
    pair(facts,turn.receipt==="done"?"这轮实播":"这轮拟答",turn.reply);
    pair(facts,"最终动作",actionName(turn.decisionTrace?.selected)??turn.result?.actual);
    pair(facts,"评分指出",turn.result?.reason);
  }
  function diff(before,after) {
    const left=[...(before??"")],right=[...(after??"")];
    const max=Math.min(left.length,right.length);
    let start=0,end=0;
    while (start<max && left[start]===right[start]) start++;
    while (end<max-start && left[left.length-end-1]===right[right.length-end-1]) end++;
    function render(node,parts) {
      node.replaceChildren();
      if (!parts.length) {node.textContent="此模块暂无岗位补充规则。";return;}
      const changed=parts.slice(start,parts.length-end).join("");
      node.append(parts.slice(0,start).join(""));
      if (changed) add(node,"mark",changed);
      if (end) node.append(parts.slice(parts.length-end).join(""));
    }
    render(el("correctionBefore"),left);render(el("correctionAfter"),right);
  }
  function paintSuggestion() {
    const {proposal,original}=data;
    context(original);
    suggestion.hidden=false;
    const applies=proposal.kind==="rule";
    el("correctionSuggestionTitle").textContent=applies?"建议改动":"建议先核对";
    el("correctionModule").textContent=proposal.moduleTitle??areas[proposal.area]??"";
    el("correctionReason").textContent=proposal.reason;
    el("correctionRules").hidden=!applies;
    examples.hidden=!applies;
    if (!applies) return;
    diff(proposal.before,proposal.after);
    const inputs=el("correctionCaseInputs");inputs.replaceChildren();
    const real=add(inputs,"div",undefined,"correction-sample");
    add(real,"strong","本轮客户原声");
    add(real,"p",data.canReplay?(original?.customer??turn.customer??""):"本轮没有可回放的原声。请用麦克风复现，再从有原声的轮次试跑。");
    const counter=add(inputs,"div",undefined,"correction-sample");
    add(counter,"strong","相近反例 · 模拟客户发言");
    add(counter,"p",proposal.counterexample?.text);
    if (proposal.counterexample?.change) add(counter,"p","变化条件 · "+proposal.counterexample.change);
    if (proposal.counterexample?.expected) add(counter,"p","预期接法 · "+proposal.counterexample.expected);
  }
  function outcome(cases,title,value,verdict) {
    const side=add(cases,"article",undefined,"correction-outcome");
    const heading=add(side,"div",undefined,"row correction-outcome-head");
    add(heading,"h4",title);
    if (Object.hasOwn(verdicts,verdict)) add(heading,"span",verdicts[verdict],"correction-verdict").dataset.status=verdict;
    add(side,"p",value?.text||"本轮没有播报内容。");
    media(side,value?.audio,title+"答复");
    const more=add(side,"dl");
    const trace=value?.decisionTrace;
    pair(more,"最终动作",actionName(trace?.selected)??(value?.ending?"收口":value?.hold?"等待":""));
    pair(more,"判断依据",trace?.reason);
    pair(more,"评审",scores[value?.score?.status]);
    pair(more,"需要复核",value?.warning);
  }
  function resultCase(title,value,isOriginal) {
    const section=add(resultPanel,"section",undefined,"correction-case");
    add(section,"h3",title);
    if (!value) {add(section,"p","本次未完成试跑。");return;}
    if (isOriginal) {
      add(section,"p","两版使用的原通话终稿 · "+(value.originalTranscript??value.transcript??""));
      if (value.originalTranscript && value.originalTranscript!==value.transcript)
        add(section,"p","原声重识别结果 · "+value.transcript);
    } else add(section,"p","模拟文本 · "+(value.transcript??""));
    if (value.expected) add(section,"p","预期接法 · "+value.expected);
    if (isOriginal) media(section,value.inputAudio??value.audio,"本轮客户原声");
    if (value.coverage?.some(item=>!item.ran)) add(section,"p","这段样本没有触发改动的模块。");
    const cases=add(section,"div",undefined,"correction-pair");
    outcome(cases,"当前规则",value.before,value.verdict?.before);
    outcome(cases,"建议规则",value.after,value.verdict?.after);
    if (value.verdict?.reason) add(section,"p","试跑评审 · "+value.verdict.reason);
  }
  function open(message,source) {
    if (panel.open) return;
    turn=message;scoreDialog=source;data=undefined;version=undefined;
    expectation.value="";clearResults();suggestion.hidden=examples.hidden=true;
    const advice=["fail","block"].includes(turn.result?.status) && typeof turn.result.suggestion==="string"
      ?turn.result.suggestion:"";
    recommendationText.textContent=advice;
    recommendation.hidden=!advice.trim() || /^(无|无建议|暂无建议|无需调整)[。！]?$/u.test(advice.trim());
    el("correctionTurn").textContent="第 "+turn.turn+" 轮";
    context();info(turn.hasAudio===false?"本轮没有可用原声，可以先看规则建议。":"");
    controls();panel.showModal();expectation.focus();
  }
  function resetProposal() {
    data=undefined;
    suggestion.hidden=examples.hidden=true;
    clearResults();
  }
  expectation.oninput=()=>{resetProposal();info("");controls();};
  adopt.onclick=()=>{
    if (!turn?.correctionId || adopt.disabled) return;
    resetProposal();
    info("正在确认这条建议适合放进哪个模块…");
    void run(async()=>{
      data={...await request("suggest",{correctionId:turn.correctionId,adopt:true}),fromRecommendation:true};
      paintSuggestion();
      if (data.proposal.kind==="rule") info(data.canReplay?"建议已原样带入待试跑草稿。核对两组后再启用。":
        "建议已原样带入待试跑草稿。需要有原声的轮次才能试跑。");
      else info("");
      suggestion.scrollIntoView({block:"nearest"});
    });
  };
  skip.onclick=()=>{
    recommendation.hidden=true;
    if (data?.fromRecommendation) resetProposal();
    info("已跳过本轮评分建议。");
    controls();
    expectation.focus();
  };
  form.onsubmit=event=>{
    event.preventDefault();
    const text=expectation.value.trim();
    if (!text || !turn?.correctionId) return;
    resetProposal();
    info("正在查看这一轮的上下文和现行规则…");
    void run(async()=>{
      data=await request("suggest",{correctionId:turn.correctionId,expectation:text});
      paintSuggestion();
      info(data.proposal.kind==="rule" && data.canReplay?"确认建议和反例之后，可以试跑两组。":"");
      suggestion.scrollIntoView({block:"nearest"});
    });
  };
  retry.onclick=()=>form.requestSubmit(propose);
  compare.onclick=()=>{
    if (!data?.ticket || !data.canReplay) return;
    clearResults();info("正在用原声和相近反例对照两版…");
    void run(async()=>{
      const tested=await request("trial",{ticket:data.ticket});
      resultCase("原声对照",tested.original,true);
      resultCase("反例对照 · 模拟输入",tested.counterexample,false);
      trial=tested;
      resultPanel.hidden=false;
      resultPanel.focus();
      info(trial.ready?"核对两组接法后，可确认启用。":
        trial.reason||"有样本未覆盖改动或结果需复核，本次暂不能启用。",!trial.ready);
    });
  };
  activate.onclick=()=>{
    if (trial?.ready!==true || !data?.ticket || version) return;
    void run(async()=>{
      const activated=await request("activate",{ticket:data.ticket,confirmed:true});
      version=activated.version?.id??activated.version??activated.state?.active?.id;
      info("已启用。这个岗位的下一通使用新规则，已接通的通话沿用原版本。");
    });
  };
  el("correctionHistory").onclick=()=>{
    const role=data?.original?.roleId;
    if (role && el("scenarioPick").value!==role) {
      info("请先切回本轮所在的岗位，再打开高级提示词的历史版本。",true);return;
    }
    panel.close();
    if (scoreDialog?.open) scoreDialog.close();
    el("openAdvancedPrompts").click();
    el("advancedHistory").open=true;
  };
  el("closeCorrection").onclick=()=>panel.close();
  panel.addEventListener("cancel",event=>{if (busy) event.preventDefault();});
  panel.addEventListener("close",()=>{clearResults();});
  window.turnCorrection={open};
})();
