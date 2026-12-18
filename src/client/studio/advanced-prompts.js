"use strict";

(()=>{
  const el=id=>document.getElementById(id);
  const panel=el("advancedPrompts"),editor=el("advancedText"),picker=el("advancedAudio"),track=el("advancedTrack");
  const previous=el("advancedPrevious"),sourceAudio=el("advancedSourceAudio"),results=el("advancedResult");
  const sampleRate=8000,maxSeconds=24,maxFileSize=24*1024*1024;
  const actions={reply:"继续答复",offer:"征询下一步",clarify:"需要补问",verify:"需要核实",keep:"继续本通",
    confirm:"确认条件",end:"结束本通",stop:"结束本通",answerEnd:"回答后结束",wait:"等客户继续",status:"说明进度"};
  const coverageHints={decision:"需要分项决策模式",hearing:"需要启用独立识别复核及第二路识别"};
  let role,moduleId,state,modules=[],rules={},busy=false,stale=false,recording,comparison,sourceUrl;
  const outputUrls=new Set();
  let sampleRevision=0;

  function add(parent,tag,text,cls) {
    const node=document.createElement(tag);
    if (text!==undefined) node.textContent=text;
    if (cls) node.className=cls;
    parent.append(node);
    return node;
  }
  function info(message,error=false) {
    const notice=el("advancedNotice");
    notice.textContent=message;
    notice.dataset.error=String(error);
  }
  function versionName(version) {
    if (!version || version.id==="default") return "系统默认";
    return String(version.version??version.id).replace(/^v(?=\d+)/u,"V");
  }
  function savedRules() {return state?.draft?.rules??state?.active?.rules??{};}
  function dirty() {
    return modules.some(({id})=>(rules[id]??"").trim()!==(savedRules()[id]??""));
  }
  function usableTrial() {
    return Boolean(state?.trialReady && state?.draft && comparison?.ready===true);
  }
  function controls() {
    const available=Boolean(state&&!busy&&!stale);
    const pending=dirty();
    panel.setAttribute("aria-busy",String(busy));
    editor.readOnly=!available;
    picker.disabled=!available;
    track.disabled=!available;
    previous.readOnly=!available;
    el("advancedSave").disabled=!available||!pending;
    el("advancedRun").disabled=!available||pending||!recording||!state?.draft;
    el("advancedActivate").disabled=!available||pending||!usableTrial();
    el("advancedReload").hidden=!stale;
    el("advancedReload").disabled=busy;
    el("advancedCompare").hidden=!state;
    for (const b of el("advancedHistoryList").querySelectorAll("button")) b.disabled=!available;
    el("advancedDraftState").textContent=pending?"有未保存的修改":state?.draft?"草稿 "+versionName(state.draft):"暂无草稿";
  }
  function setBusy(value) {busy=value;controls();}

  async function api(body) {
    const response=await fetch("/advanced-prompts?role="+encodeURIComponent(role),
      {method:body?"POST":"GET",headers:body?{"Content-Type":"application/json"}:undefined,
        body:body?JSON.stringify(body):undefined,cache:"no-store"});
    const result=await response.json();
    if (!response.ok) {
      const error=new Error(result.error||"操作未能完成，请重试。");
      error.status=response.status;
      throw error;
    }
    return result;
  }
  async function run(operation) {
    if (busy) return;
    setBusy(true);
    try {await operation();}
    catch (error) {
      if (error.status===409 || !state) stale=true;
      info(error instanceof TypeError?"无法连接本机工作台，请重试。":error.message||"操作未能完成，请重试。",true);
    } finally {setBusy(false);}
  }

  function activeModule() {return modules.find(item=>item.id===moduleId);}
  function paintModule() {
    const m=activeModule();
    el("advancedModule").hidden=!m;
    if (!m) return;
    el("advancedModuleTitle").textContent=m.title;
    el("advancedModuleDescription").textContent=m.description;
    el("advancedModuleUsage").textContent=m.usedWhen;
    el("advancedBuiltIn").textContent=m.baseline;
    if (m.example) editor.placeholder=m.example;
    editor.maxLength=m.maxLength??3000;
    editor.value=rules[m.id]??"";
    el("advancedCount").textContent=editor.value.length+" / "+editor.maxLength;
    for (const b of el("advancedModules").children) b.setAttribute("aria-pressed",String(b.dataset.module===moduleId));
  }
  function paintHistory() {
    const list=el("advancedHistoryList");
    list.replaceChildren();
    const history=state?.history??[];
    el("advancedHistory").hidden=!history.length;
    const offered=new Set();
    for (const version of history) {
      const row=add(list,"div",undefined,"row advanced-history-row");
      add(row,"strong",versionName(version));
      const time=version.activatedAt??version.at;
      if (time) add(row,"small",(version.action==="rollback"?"回退 · ":"启用 · ")+new Date(time).toLocaleString("zh-CN"));
      add(row,"div",undefined,"spacer");
      if (!offered.has(version.id)) {
        offered.add(version.id);
        if (version.id===state.active.id) add(row,"span","当前生效");
        else {
          const restore=add(row,"button","回退到此版","plain");
          restore.type="button";
          restore.setAttribute("aria-label","回退到"+versionName(version));
          restore.onclick=()=>void rollback(version);
        }
      }
    }
  }
  function paint(data) {
    state=data.state;modules=data.modules;stale=false;
    rules={...savedRules()};
    if (!activeModule()) moduleId=modules[0]?.id;
    const tabs=el("advancedModules");
    tabs.replaceChildren();
    for (const m of modules) {
      const b=add(tabs,"button",m.title);b.type="button";b.dataset.module=m.id;
      b.onclick=()=>{moduleId=m.id;paintModule();};
    }
    el("advancedActive").textContent="生效版 · "+versionName(state.active);
    paintModule();
    paintHistory();
    controls();
  }
  function resetComparison() {
    comparison=undefined;
    results.hidden=true;
    results.replaceChildren();
    for (const url of outputUrls) URL.revokeObjectURL(url);
    outputUrls.clear();
    controls();
  }
  function resetSample() {
    recording=undefined;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl=undefined;
    sourceAudio.removeAttribute("src");
    sourceAudio.hidden=true;
    track.hidden=el("advancedTrackLabel").hidden=true;
    resetComparison();
  }
  function encode(bytes) {
    let binary="";
    for (let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(binary);
  }
  function wav(pcm) {
    const buffer=new ArrayBuffer(44+pcm.length),data=new DataView(buffer),bytes=new Uint8Array(buffer);
    function tag(offset,name) {for (let i=0;i<name.length;i++) bytes[offset+i]=name.charCodeAt(i);}
    tag(0,"RIFF");data.setUint32(4,36+pcm.length,true);tag(8,"WAVE");tag(12,"fmt ");
    data.setUint32(16,16,true);data.setUint16(20,1,true);data.setUint16(22,1,true);
    data.setUint32(24,sampleRate,true);data.setUint32(28,sampleRate*2,true);
    data.setUint16(32,2,true);data.setUint16(34,16,true);
    tag(36,"data");data.setUint32(40,pcm.length,true);bytes.set(pcm,44);
    return new Blob([bytes],{type:"audio/wav"});
  }
  async function pcmFor(decoded,value) {
    const rate=decoded.sampleRate,frames=Math.floor(decoded.duration*sampleRate);
    const render=new OfflineAudioContext(1,frames,sampleRate);
    const mono=render.createBuffer(1,decoded.length,rate),target=mono.getChannelData(0);
    const left=decoded.getChannelData(0),right=decoded.numberOfChannels>1?decoded.getChannelData(1):left;
    if (value==="mix") {
      for (let i=0;i<target.length;i++) target[i]=(left[i]+right[i])/2;
    } else target.set(value==="right"?right:left);
    const player=render.createBufferSource();player.buffer=mono;player.connect(render.destination);player.start();
    const samples=(await render.startRendering()).getChannelData(0);
    const pcm=new ArrayBuffer(samples.length*2),data=new DataView(pcm);
    for (let i=0;i<samples.length;i++) data.setInt16(i*2,Math.round(Math.max(-1,Math.min(1,samples[i]))*32767),true);
    return new Uint8Array(pcm);
  }
  async function prepareSample(file,value) {
    const revision=++sampleRevision;
    resetSample();
    if (!file) return;
    if (file.size>maxFileSize) return info("请选择最多 24 秒的客户发言片段。",true);
    await run(async()=>{
      info("正在本机读取录音…");
      const decoder=new AudioContext();
      let decoded;
      try {decoded=await decoder.decodeAudioData(await file.arrayBuffer());}
      catch {throw new Error("浏览器无法读取这段录音，请使用 WAV、MP3 或本机浏览器支持的音频格式。");}
      finally {await decoder.close();}
      if (decoded.duration>maxSeconds) throw new Error("请选择最多 24 秒、只有一段客户发言的录音。");
      if (decoded.duration<.2) throw new Error("录音过短，请换一段完整发言。");
      const pcm=await pcmFor(decoded,value);
      if (revision!==sampleRevision) return;
      recording=pcm;
      sourceUrl=URL.createObjectURL(wav(pcm));
      sourceAudio.src=sourceUrl;
      sourceAudio.hidden=false;
      track.hidden=el("advancedTrackLabel").hidden=decoded.numberOfChannels<2;
      info("客户录音已就绪。");
    });
  }
  function audioFor(parent,audio,heading) {
    if (typeof audio!=="string" || !audio) return;
    const bytes=Uint8Array.from(atob(audio),c=>c.charCodeAt(0));
    const url=URL.createObjectURL(new Blob([bytes],{type:"audio/wav"}));
    outputUrls.add(url);
    const player=add(parent,"audio");
    player.controls=true;player.preload="metadata";player.src=url;
    player.setAttribute("aria-label",heading+"的答复音频");
  }
  function paintOutcome(parent,heading,outcome) {
    const side=add(parent,"article",undefined,"advanced-outcome");
    add(side,"h4",heading);
    add(side,"p",outcome.text||"本轮无播出文字");
    audioFor(side,outcome.audio,heading);
    const details=add(side,"dl");
    const fact=(name,value)=>{add(details,"dt",name);add(details,"dd",value);};
    const trace=outcome.decisionTrace;
    const action=trace?.selected;
    fact("最终动作",trace?.label??actions[action]??action??
      (outcome.ending?"结束本通":outcome.hold?"等待客户继续":"继续本通"));
    if (trace?.reason) fact("判断依据",trace.reason);
    if (outcome.pending && outcome.pending!=="暂无") fact("待处理",outcome.pending);
    if (Array.isArray(outcome.positions) && outcome.positions.length) fact("本轮记录",outcome.positions.map(row=>
      typeof row==="string"?row:[row.type,row.scope,row.subject].filter(Boolean).join(" ")).join("；"));
    if (Number.isFinite(outcome.ms)) fact("生成答复",outcome.ms+" 毫秒");
    if (outcome.warning) fact("需要复核",outcome.warning);
    if (outcome.score) {
      fact("评分结果",outcome.score.status==="pass"?"通过":outcome.score.status==="fail"?"未通过":"待核对");
      if (outcome.score.reason) fact("评分说明",outcome.score.reason);
    }
    if (outcome.questionResult) {
      const result=add(side,"details",undefined,"advanced-prediction");
      add(result,"summary","展开提前准备的问句");
      add(result,"pre",JSON.stringify(outcome.questionResult,null,2));
    }
  }
  function paintComparison(result) {
    results.replaceChildren();
    const transcript=add(results,"div",undefined,"advanced-transcript");
    add(transcript,"strong","两版共用的识别文字");
    add(transcript,"p",result.transcript);
    if (result.coverage?.length) {
      const coverage=add(results,"ul",undefined,"advanced-coverage");
      for (const {id,ran} of result.coverage) {
        const name=modules.find(module=>module.id===id)?.title??id;
        const hint=ran||!coverageHints[id]?"":"（"+coverageHints[id]+"）";
        add(coverage,"li",name+(ran?" · 本轮已使用":" · 本轮未触发")+hint);
      }
    }
    const outcomes=add(results,"div",undefined,"advanced-results");
    paintOutcome(outcomes,"当前生效版 · "+versionName({id:result.before.revision??state.active.id}),result.before);
    paintOutcome(outcomes,"岗位草稿版 · "+versionName({id:result.after.revision??state.draft?.id}),result.after);
    results.hidden=false;
    results.scrollIntoView({block:"start"});
  }
  function confirm(title,detail,action) {
    const dialog=el("advancedConfirm");
    el("advancedConfirmTitle").textContent=title;
    el("advancedConfirmCopy").textContent=detail;
    el("advancedConfirmAction").textContent=action;
    dialog.returnValue="";
    return new Promise(resolve=>{
      dialog.addEventListener("close",()=>resolve(dialog.returnValue==="yes"),{once:true});
      dialog.showModal();
    });
  }
  el("advancedCancel").onclick=()=>el("advancedConfirm").close();
  el("advancedConfirmAction").onclick=()=>el("advancedConfirm").close("yes");
  async function rollback(version) {
    if (!await confirm("回退到 "+versionName(version)+"？","这个岗位的下一通对练会用所选版本。已接通的对练继续使用原版本。","确认回退")) return;
    await run(async()=>{
      const result=await api({action:"rollback",generation:state.generation,versionId:version.id,confirmed:true});
      resetComparison();paint(result);info("已回退，下一通对练生效。");
    });
  }
  async function closePanel() {
    if (busy) return info("当前操作正在完成，请稍候。");
    if (dirty() && !await confirm("关闭高级提示词？","当前未保存的修改将被丢弃。","丢弃修改")) return;
    panel.close();
  }
  el("closeAdvancedPrompts").onclick=()=>void closePanel();
  panel.addEventListener("cancel",event=>{event.preventDefault();void closePanel();});
  panel.addEventListener("close",()=>{
    sampleRevision++;
    picker.value="";previous.value="";track.value="left";
    resetSample();
  });
  function loadRole() {
    return run(async()=>{
      const data=await api();
      resetComparison();paint(data);
      info("");
    });
  }
  el("advancedReload").onclick=async()=>{
    if (dirty() && !await confirm("重新读取岗位版本？","当前未保存的修改将被丢弃。请先复制需要保留的内容。","重新读取")) return;
    void loadRole();
  };
  el("openAdvancedPrompts").onclick=()=>{
    const rolePicker=el("scenarioPick"),selected=rolePicker.selectedOptions[0];
    if (!selected?.value || !window.tingxuStudio?.snapshot || rolePicker.options.length===1 && rolePicker.disabled) return;
    role=selected.value;
    el("advancedRole").textContent=selected.textContent;
    state=undefined;
    modules=[];rules={};stale=false;
    el("advancedActive").textContent="正在读取岗位版本";
    el("advancedModules").replaceChildren();
    el("advancedHistory").hidden=true;
    paintModule();
    info("正在读取这个岗位的设置…");
    panel.showModal();
    void loadRole();
  };
  editor.oninput=()=>{
    rules[moduleId]=editor.value;
    el("advancedCount").textContent=editor.value.length+" / "+editor.maxLength;
    resetComparison();
  };
  previous.oninput=()=>resetComparison();
  picker.onchange=()=>{track.value="left";void prepareSample(picker.files[0],track.value);};
  track.onchange=()=>void prepareSample(picker.files[0],track.value);
  el("advancedSave").onclick=()=>void run(async()=>{
    const data=await api({action:"save",generation:state.generation,rules});
    resetComparison();paint(data);info(data.state.draft?"岗位草稿已保存。选一段录音试跑两版。":"已恢复为当前生效内容，草稿已清除。");
  });
  el("advancedRun").onclick=()=>void run(async()=>{
    const dial=window.tingxuStudio.snapshot({forComparison:true});
    if (!dial || dial.scenarioId!==role) throw new Error("请检查当前岗位草稿，再试跑对照。");
    resetComparison();
    info("正在识别录音并生成两版答复，请稍候…");
    const data=await api({action:"compare",generation:state.generation,dial,pcm:encode(recording),previousAssistant:previous.value.trim()});
    comparison=data.comparison;
    paint(data);
    paintComparison(comparison);
    info(usableTrial()?"试听两版并核对判断后，即可确认启用。":
      "本次对照还有未触发的模块，或有结果需要复核。换一段能覆盖改动的录音再试。",!usableTrial());
  });
  el("advancedActivate").onclick=async()=>{
    if (!usableTrial() || dirty() || busy) return;
    if (!await confirm("确认启用岗位草稿？","从这个岗位的下一通对练生效。当前通话继续使用接通时的版本。","确认启用")) return;
    await run(async()=>{
      const data=await api({action:"activate",generation:state.generation,confirmed:true});
      resetComparison();paint(data);info("已启用，下一通对练生效。");
    });
  };
})();
