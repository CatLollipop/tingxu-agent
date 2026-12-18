"use strict";
const $=id=>document.getElementById(id);
const studio=window.tingxuStudio;
const typing=window.tingxuTextType;
let socket,scoring=false,draining,ctx,inputCtx,rec,playing,turn=0,version=0,inputId=0;
let clock={at:0,label:"接通",times:[]};
const inputs=new Map();
const customerFinals=new Map();
let active=false,joining=false,muted=false,speaking=false,held=false,ready=false;
// 名称跟随本通的接通快照。编辑下一版草稿时，进行中的播报和既有记录仍用原称呼。
let roleName="听序",callRoleId,previousAssistant;

function show(state,label,byAgent=false) {
  document.body.dataset.state=state;
  document.body.dataset.call=active?"on":"off";
  const status=$("status");
  if (byAgent && studio) {
    status.textContent="";
    add("span",status,roleName,"role-label");
    add("span",status,label);
  } else status.textContent=byAgent?roleName+label:label;
  if (studio) status.title=byAgent?roleName+label:"";
  $("mic").disabled=joining || !ready;
  studio?.status({active,joining,ready,microphone:!!rec});
  $("micLabel").textContent=active?"挂断":joining?"正在接通":"开始通话";
  $("mute").disabled=!rec;
  $("mute").textContent=!rec?"文字模式":muted?"取消静音":"静音";
  $("mute").setAttribute("aria-pressed",String(muted));
  $("send").disabled=$("message").disabled=!active || speaking;
  $("message").placeholder=active?"也可以打字，按回车发送":"接通后可打字或选择示例";
  for (const b of $("suggestions").children) b.disabled=$("message").disabled;
  for (const b of $("history").querySelectorAll("button:not(.score-badge):not(.reply-explain)")) b.disabled=held || !!playing || state==="busy";
}
function send(type,props={}) {
  if (socket?.readyState===WebSocket.OPEN) socket.send(JSON.stringify({type,...props}));
}
function add(tag,parent,text,style) {
  const el=document.createElement(tag);
  if (text) el.textContent=text;
  if (style) el.className=style;
  parent.append(el);
  return el;
}
function scrollEnd() { $("history").scrollTop=$("history").scrollHeight; }
function bubble(role,text,who) {
  const el=add("div",$("history"),"","bubble "+role);
  const title=add("small",el,who);
  const body=add("p",el,text);
  scrollEnd();
  return {title,body};
}
function liveCaption(text,animate=false) {
  const element=$("liveText");
  if (!typing) element.textContent=text;
  else if (animate) typing.show(element,text,{live:true});
  else typing.finish(element,text);
  element.scrollTop=element.scrollHeight;
}
function replyText(p,animate=false) {
  p.body.hidden=false;
  if (!typing) return;
  if (animate) typing.show(p.body,p.text);
  else typing.finish(p.body,p.text);
}
function timing() { $("timing").textContent=clock.times.join(" · "); }
function cancelPlay() {
  const p=playing;
  if (!p) return;
  playing=null;
  for (const source of p.sources) {
    source.onended=null;
    source.stop();
    source.disconnect();
  }
  if (p.id) {
    replyText(p);
    p.title.textContent=roleName+(p.started?" · 已打断":" · 未播出");
  }
}
function track(id,title) {
  return {id,title,parts:[],sources:new Set(),tail:false,until:0};
}
function drained(p) {
  if (playing!==p || !p.tail || p.sources.size || held || (p.id && !p.started)) return;
  playing=null;
  if (p.id) {
    replyText(p);
    p.title.textContent=roleName+" · 已播完";
    send("done",{id:p.id});
    const action=add("button",p.title.parentElement,"重听");
    action.onclick=async()=>{
      if (playing || held || action.disabled) return;
      const v=version;
      try {
        await ctx.resume();
        if (v!==version || held || playing) return;
        const replay=playing=track(null,null);
        for (const part of p.parts) enqueue(replay,part);
        replay.tail=true;
        show("playing","本机重听");
      } catch {
        cancelPlay();
        show("error","重听失败");
      }
    };
    if (p.revision && p.revision.roleId===$("scenarioPick")?.value) {
      const revise=add("button",p.title.parentElement,"教它下次怎么说","revise-reply");
      revise.type="button";
      revise.setAttribute("aria-haspopup","dialog");
      revise.onclick=()=>window.replyRevision?.open(p.revision);
      window.turnScores?.replyPlayed(p.revision);
    }
    if (studio) previousAssistant=p.text;
    scrollEnd();
  }
  if (speaking) show("recording","你在说话");
  else show("idle",active?"正在聆听":"通话已结束");
}
function enqueue(p,buffer) {
  const source=ctx.createBufferSource();
  source.buffer=buffer;
  source.connect(ctx.destination);
  p.sources.add(source);
  source.onended=()=>{
    source.disconnect();
    p.sources.delete(source);
    drained(p);
  };
  const t=Math.max(ctx.currentTime,p.until);
  source.start(t);
  p.until=t+buffer.duration;
}
function started(p) {
  if (held || !p || playing!==p || !p.id || ctx.state!=="running") return;
  if (!p.started) {
    p.started=true;
    p.startedAt=ctx.currentTime;
    p.title.textContent=roleName+" · 播放中";
    send("play",{id:p.id});
    // 只有这条语音对应的发言能更新当前计时。空识别、附和后续播不重算开播。
    if (p.clock===clock) {
      clock.times.unshift(clock.label+"到开播 "+Math.round(performance.now()-clock.at)+" ms");
      timing();
    }
    replyText(p,true);
    scrollEnd();
  }
  if (p.protected) show("playing",p.kind==="opening"?"开场白播完后再回应":"结束语播完后挂断");
  else show("playing","在说话 · 可以直接插话",true);
  drained(p);
}
function playbackError(p) {
  if (playing!==p) return;
  cancelPlay();
  send("abort",{id:p.id});
  show("error","声音未完整播出");
}
function answer(evt) {
  if (evt.type==="audio") {
    cancelPlay();
    const {title,body}=bubble("agent",typing?"":evt.text,roleName+" · 待播放");
    body.hidden=!!typing;
    window.turnScores?.bind({outputId:evt.id},title.parentElement);
    clock.times.push(evt.staged?"并行合成后等待 "+evt.ms+" ms":evt.cached?"复用固定语音 "+evt.ms+" ms":"合成首段 "+evt.ms+" ms"+(evt.warm?"（已预热）":""));
    playing=track(evt.id,title);
    playing.clock=clock;
    playing.rate=evt.rate;
    playing.body=body;
    playing.protected=evt.protected;
    playing.kind=evt.kind;
    playing.text=evt.text;
    if (studio && window.replyReason) {
      const reason=add("button",title.parentElement,"排查回复原因","reply-explain");
      reason.type="button";
      reason.onclick=()=>window.replyReason.open({
        text:evt.text,kind:evt.kind,reason:evt.reason,playback:()=>title.textContent
      });
    }
    const inputIds=Array.isArray(evt.inputIds)?evt.inputIds.filter(Number.isSafeInteger):[];
    if (studio && callRoleId && inputIds.length && inputIds.every(id=>customerFinals.has(id))) {
      // 使用服务端确认参与本次决策的终稿，勿把被打断、附和或尚未处理的字句绑定到答复。
      playing.revision={roleId:callRoleId,customer:inputIds.map(id=>customerFinals.get(id)).join("，"),
        previousAssistant,original:evt.text,inputId:inputIds.at(-1),outputId:evt.id};
    }
    // 客户可能在合成期间就开口。受保护的话术仍播放，下行恢复不影响上行识别。
    if (playing.protected && held) {
      held=false;
      const current=playing;
      void ctx.resume().then(()=>started(current),()=>playbackError(current));
    }
  }
  const p=playing;
  if (!p || evt.id!==p.id) return;
  if (evt.type==="tail") {p.tail=true;drained(p);return;}
  try {
    const pcm=new Int16Array(Uint8Array.from(atob(evt.pcm),c=>c.charCodeAt(0)).buffer);
    const audio=ctx.createBuffer(1,pcm.length,p.rate);
    const out=audio.getChannelData(0);
    for (let i=0;i<pcm.length;i++) out[i]=pcm[i]/32768;
    p.parts.push(audio);
    enqueue(p,audio);
    if (!p.started) started(p);
  } catch {
    playbackError(p);
  }
}
function release() {
  if (rec) {
    rec.stream.getTracks().forEach(t=>t.stop());
    rec.source.disconnect();
    rec.node.disconnect();
    rec.node.port.close();
    rec=null;
  }
  $("meter").value=0;
  liveCaption("");
  speaking=muted=held=false;
  if (ctx?.state==="suspended") void ctx.resume();
}
// 录音和播放使用两个时钟。插话时只暂停下行，避免把下一句一起暂停。
// 只有正式终稿确认插话才撤销，空识别或服务端判为短附和时从同一位置续播。
function frame(data,endTime) {
  if (!active || muted || !rec || socket.readyState!==WebSocket.OPEN) return;
  const v=rec.vad.push(data,!!playing?.started && !held);
  rec.frameAt=performance.now()-1000*Math.max(0,inputCtx.currentTime-endTime);
  $("meter").value=v.level;
  if (v.start) {
    if (playing && !playing.id) cancelPlay();
    speaking=true;
    rec.previewPending=false;
    if (!playing?.protected) {
      held=true;
      void ctx.suspend();
    }
    liveCaption("正在听…");
    show("recording","你在说话");
    const remainingMs=studio && playing?.started?Math.max(0,Math.round(1000*(playing.until-ctx.currentTime))):undefined;
    const playedMs=studio && Number.isFinite(playing?.startedAt)?Math.max(0,Math.round(1000*(ctx.currentTime-playing.startedAt))):undefined;
    send("start",{inputId:++inputId,previewAtPause:true,remainingMs,playedMs});
  }
  for (const pcm of v.frames) socket.send(pcm.buffer);
  if (v.end) endSpeech(v);
  else if (v.active) {
    const {tailMs,prosody}=rec.vad.metrics();
    // 只把预判提前。保持本地判停和远端断句的余量，客户一旦续说立即撤销旧候选。
    if (tailMs===(studio?120:400)) {
      rec.previewPending=!!studio;
      send("pause",{inputId,prosody});
    } else if (rec.previewPending && tailMs===0) {
      rec.previewPending=false;
      send("voiceResume",{inputId});
    }
  }
}
function endSpeech({tailMs=0,prosody}=rec.vad.metrics()) {
  // 发言可以先后送识别，只有对应的有效终稿才能接管下一答的计时。
  inputs.set(inputId,{at:rec.frameAt-tailMs,label:"停声",times:["判停 "+tailMs+" ms"]});
  speaking=false;
  send("stop",{inputId,prosody});
  show("busy","等待识别终稿");
}
function resume(busy,completed) {
  if (completed!=null && completed<inputId) return;
  if (speaking || !active) return;
  inputs.clear();
  liveCaption("");
  held=false;
  const v=version;
  void ctx.resume().then(()=>{
    if (v!==version || held || !active) return;
    if (playing) started(playing);
    else if (!busy) show("idle","正在聆听");
  });
}
async function begin() {
  if (active || joining || !ready) return;
  const dial=studio?.snapshot();
  if (studio && !dial) return;
  const v=version;
  joining=true;
  $("notice").textContent="";
  show("busy","正在接通");
  let stream;
  try {
    ctx??=new AudioContext();
    const useMic=!studio?.typing();
    if (useMic) inputCtx??=new AudioContext();
    await Promise.all([ctx.resume(),useMic && inputCtx.resume()]);
    if (v!==version) return;
    if (ctx.state!=="running") throw Error();
    if (useMic) try {
      if (!window.captureLoaded) {await inputCtx.audioWorklet.addModule("/capture.js");window.captureLoaded=true;}
      if (v!==version) return;
      stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,
        noiseSuppression:true,autoGainControl:true}});
      if (v!==version) {stream.getTracks().forEach(t=>t.stop());return;}
      const source=inputCtx.createMediaStreamSource(stream);
      const node=new AudioWorkletNode(inputCtx,"phone-capture");
      rec={stream,source,node,vad:createVad()};
      node.port.onmessage=e=>{if (rec?.node===node && e.data?.pcm) frame(e.data.pcm,e.data.endTime);};
      stream.getAudioTracks()[0].onended=()=>{
        if (node!==rec?.node) return;
        if (speaking) endSpeech();
        release();
        $("notice").textContent="麦克风已断开，仍可以打字。";
        show("idle","文字模式");
      };
      source.connect(node).connect(inputCtx.destination);
    } catch {
      stream?.getTracks().forEach(t=>t.stop());
      if (v!==version) return;
      release();
      $("notice").textContent="麦克风未开启。可先打字对练，或在 Chrome 允许麦克风后重新接通。";
    }
    joining=false;
    active=true;
    clock={at:performance.now(),label:"接通",times:[]};
    roleName=dial?.brief?.name?.trim()||"听序";
    callRoleId=dial?.scenarioId;
    show("busy","正在开场",true);
    scoring=dial?.scoring===true;
    send("dial",dial||{});
  } catch {
    if (v!==version) return;
    joining=false;
    release();
    show("error","请允许浏览器播放声音");
  }
}
function receive(evt) {
  if (evt.type==="dialReady" && studio) {
    roleName=evt.name||roleName;
    clearConversation(false);
    studio.begin(evt.promptVersion);
    return;
  }
  if (evt.type==="score") {
    if (Number.isFinite(evt.estimatedYuan)) $("usage").textContent=evt.estimatedYuan.toFixed(3)+" 元 · 不设上限";
    return window.turnScores?.update(evt);
  }
  if (evt.type==="repairRejected") return window.turnScores?.rejected(evt);
  if (evt.type==="llmTrace") return studio?.log(evt);
  if (evt.type==="briefError") {
    active=joining=false;
    release();
    show("error",evt.field==="references"?"话术配置需要修正":"草稿未接通");
    $("notice").textContent=evt.message;
    studio?.locateReferenceError(evt);
    return;
  }
  if (evt.type==="hello") {
    ready=true;
    studio?.init(evt);
    $("providers").textContent=evt.models;
    if (evt.profile && !studio) {
      $("scenario").textContent=evt.profile;
      const examples=$("mode").value==="lead"?
        ["最近打算换车，正在看云舟。","我只想先了解，不用联系。","可以加微信，只发资料，别打电话。"]:
        ["我想看看云舟。","我担心白跑一趟。","周末有空，想去体验一下。"];
      Array.from($("suggestions").children).forEach((b,i)=>{b.textContent=b.dataset.text=examples[i];});
    }
    show("idle","等待接通");
    return;
  }
  if (evt.type==="state") {
    $("usage").textContent=evt.estimatedYuan.toFixed(3)+" 元 · 不设上限";
    if (evt.intent!=null) {
      $("intent").textContent=evt.intent;
      $("pending").textContent=evt.pending;
      if (studio) $("summary").textContent=active || turn?evt.intent:"";
    }
    if (evt.limit && !evt.review) $("notice").textContent="已到话术设置的通话时限。";
    if (evt.ended && active) hangup();
    return;
  }
  if (!active) return;
  switch (evt.type) {
    case "partial":
      liveCaption(evt.value,true);
      break;
    case "customer":
      clock=inputs.get(evt.inputId??inputId)??{at:performance.now(),label:"终稿",times:[]};
      if (evt.asrMs!=null) clock.times.push("定稿 "+evt.asrMs+" ms");
      turn++;
      {
        if (studio && Number.isSafeInteger(evt.inputId)) customerFinals.set(evt.inputId,evt.text);
        const recognized=evt.asrMs!=null;
        const currentCaption=recognized && (evt.inputId??inputId)===inputId;
        const prefix=currentCaption && typing?typing.prefixOf($("liveText"),evt.text):"";
        if (currentCaption) liveCaption("");
        const {title,body}=bubble("user",recognized && typing?"":evt.text,
          (scoring?"":"第 "+turn+" 轮 · ")+"你"+(recognized?"（识别终稿）":"（文字）"));
        if (recognized && typing) {
          typing.show(body,evt.text,{prefix});
          scrollEnd();
        }
        window.turnScores?.bind({inputId:evt.inputId??inputId},title.parentElement);
      }
      if (!speaking && !playing?.protected) show("busy","正在理解",true);
      break;
    case "backchannel":
      $("decision").textContent="说话中途的短附和，继续播放";
      break;
    case "synth":
      $("decision").textContent=evt.info||"接话";
      if (evt.prepared) clock.times.push(evt.semantic?"快答核对后复用问句":evt.planned?"已复用提问时的准备":"已复用提前准备");
      if (evt.ms || evt.prepared) clock.times.push("决策等待 "+evt.ms+" ms");
      timing();
      if (!held) show("busy","正在准备回答",true);
      break;
    case "cut": if (playing?.id===evt.id) cancelPlay();break;
    case "resume": resume(evt.busy,evt.inputId);break;
    case "audio": case "chunk": case "tail": answer(evt);break;
    case "listen":
      clock.times.push("决策等待 "+evt.ms+" ms");
      timing();
      $("decision").textContent=evt.info;
      show("idle","等你继续说");
      break;
    case "warning":
      $("notice").textContent=evt.message;
      break;
    case "error":
      $("notice").textContent=evt.message;
      show("error","本轮未完成");
      break;
  }
}
// 挂断后立即释放媒体。仅接收本通剩余评分与模型记录，下一通接通后旧消息不得混入。
function finishReview(ws) {
  if (draining?.ws!==ws) return;
  clearTimeout(draining.timer);
  draining=null;
  ws.close();
  studio?.end();
  window.turnScores?.disconnected();
}
function disconnect(keepScores=false) {
  const collect=keepScores===true && scoring && active && socket?.readyState===WebSocket.OPEN;
  if (!collect && !draining) {
    studio?.end();
    window.turnScores?.disconnected();
  }
  version++;
  inputs.clear();
  inputId=0;
  if (active) send("hangup");
  active=joining=ready=false;
  release();
  cancelPlay();
  if (collect) {
    const ws=socket;
    draining={ws,timer:setTimeout(()=>finishReview(ws),24000)};
    ws.onclose=()=>finishReview(ws);
    ws.onmessage=e=>{
      if (draining?.ws!==ws) return;
      const evt=JSON.parse(e.data);
      if (evt.type==="scoreEnd") return finishReview(ws);
      if (evt.type==="score" || evt.type==="llmTrace" || evt.type==="repairRejected") receive(evt);
    };
  } else socket?.close();
  scoring=false;
  socket=null;
}
function hangup() {
  disconnect(true);
  ready=true;
  show("idle","通话已结束");
  $("micLabel").textContent="再次接通";
}
function clearConversation(clearInput=true) {
  if (draining) finishReview(draining.ws);
  window.turnScores?.reset();
  window.replyReason?.reset();
  customerFinals.clear();
  previousAssistant=undefined;
  turn=0;
  typing?.clear($("history"));
  liveCaption("");
  $("history").replaceChildren();
  if (clearInput) $("message").value=$("notice").textContent="";
  $("timing").textContent="等待对话";
  $("decision").textContent="等待交流";
  $("intent").textContent="尚未确认";
  $("pending").textContent="暂无";
  if (studio) $("summary").textContent="";
}
function connect(auto=false) {
  disconnect();
  const ws=socket=new WebSocket("ws://"+location.host+(studio?"/studio/session":"/talk/"+$("mode").value));
  if (!studio || !auto) clearConversation();
  show("busy","正在连接");
  ws.onmessage=e=>{
    if (ws!==socket) return;
    const evt=JSON.parse(e.data);
    receive(evt);
    if (evt.type==="hello" && auto) void begin();
  };
  ws.onclose=()=>{
    if (ws!==socket) return;
    disconnect();
    ready=true;
    show("error","连接已断开，请重新接通");
  };
}
$("mic").onclick=()=>active?hangup():socket?begin():connect(true);
$("mute").onclick=()=>{
  if (!rec) return;
  muted=!muted;
  rec.stream.getAudioTracks().forEach(t=>t.enabled=!muted);
  if (speaking) endSpeech();
  rec.vad.reset();
  $("meter").value=0;
  show(stateForMic(),muted?"麦克风已静音":playing?"在说话":"正在聆听",!muted&&!!playing);
};
function stateForMic() {return playing?"playing":"idle";}
$("form").onsubmit=e=>{
  e.preventDefault();
  const text=$("message").value.trim();
  if (!text || $("send").disabled) return;
  // 工作台以服务端接收发言后的 cut 为准，避免保护期间或输入队列已满时误停。
  if (!studio || !playing?.id) cancelPlay();
  $("message").value="";
  inputs.set(++inputId,{at:performance.now(),label:"发送",times:[]});
  show("busy","正在发送");
  send("text",{text,inputId});
};
for (const b of $("suggestions").children) b.onclick=()=>{
  $("message").value=b.dataset.text;
  $("message").focus();
};
$("reset").onclick=$("mode").onchange=async()=>{
  if (studio && !await studio.reset(active || joining || !!$("history").children.length)) return;
  connect();
};
window.addEventListener("pagehide",()=>{
  if (draining) finishReview(draining.ws);
  disconnect();
});
if (studio) window.addEventListener("studio:scenario",()=>connect());
window.addEventListener("pageshow",e=>{if (e.persisted) connect();});
connect();
