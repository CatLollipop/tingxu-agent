"use strict";
const WebSocket=require("ws");
const {LabError}=require("../services/config");

function startMessage({minimax,speaker},style={}) {
  const {speed,volume,pitch,emotion}=speaker;
  const tone=(speaker.pronunciation?.default||[]).filter(t=>t.word && t.pinyin)
    .map(t=>t.word+"/"+t.pinyin.split(" ").map(x=>"("+x+")").join(""));
  // 只在租户选择自动时微调，不以单次音量、音高推断客户态度。
  const automatic=emotion==="自动";
  const base=speed<=50?0.5+speed/100:speed/50;
  const factor=automatic?({认真:0.96,温和:0.95,轻快:1.03,利落:1.02}[style.tone]||1)*(style.slow?0.97:1):1;
  const voice={voice_id:speaker.id,speed:Math.max(0.5,Math.min(2,Number((base*factor).toFixed(2)))) ,
    vol:Math.round(100*10**((volume-50)/50))/100,pitch:Math.round((pitch-50)*12/50),
    ...(emotion==="平静" || automatic && ["温和","认真"].includes(style.tone)?{emotion:"calm"}:
      automatic && style.tone==="轻快"?{emotion:"happy"}:
      automatic && style.tone==="利落"?{emotion:"neutral"}:{})};
  return JSON.stringify({event:"task_start",model:minimax.model,voice_setting:voice,
    ...(tone.length?{pronunciation_dict:{tone}}:{}),audio_setting:{sample_rate:24000,format:"pcm",channel:1}});
}

// 只在供应商请求副本替换一个中文标点，不往通话、授权摘录、数字校验里写合成指令。
// 两侧都必须有可读正文，不能在金额、编号、句首、句末或连续标点中间插入停顿。
function speechText(text,style) {
  if (!style?.pause || /[<>]/u.test(text)) return text;
  let boundary;
  if (style.pause==="分句") {
    // 两个独立的陈述之间才可留白，逗号、数字串、多个分界及问句都不在这里切开。
    if (!/^[^。；?？!！]+[。；][^。；?？!！]+。?$/u.test(text)) return text;
    boundary=text.search(/[。；]/u);
  } else if (style.pause==="转问") {
    // 只有先陈述、再问一个问题才留白。句内标点、问句中的条件和许可范围一起读完。
    if (!/^[^？?！!]+[？?]$/u.test(text)) return text;
    boundary=Math.max(text.lastIndexOf("。"),text.lastIndexOf("；"));
    if (boundary<0) return text;
  } else {
    // 兼容已有的序号选位，不能把任意模型字符串当作合成参数。
    if (!Number.isInteger(style.pause) || style.pause<1 || style.pause>3) return text;
    boundary=Array.from(text.matchAll(/[，。；]/gu))[style.pause-1]?.index;
  }
  if (!boundary) return text;
  const left=text.slice(0,boundary),right=text.slice(boundary+1);
  if (!/\p{L}$/u.test(left) || !/^\p{L}/u.test(right) || !/\p{L}.*\p{L}/u.test(right)) return text;
  // 分界两边都得能单独说出来。语气词、称呼、短尾问保留标点自然衔接，不把停顿挪到别处。
  const before=left.split(/[，。；！？、]/u).at(-1);
  const after=right.split(/[，。；！？、]/u,1)[0];
  const minLength=typeof style.pause==="string"?5:3;
  if (before.length<minLength || after.length<minLength) return text;
  // 句号处本身有收束感，保留较短的留白。犹豫或顾虑时只在句中略微放慢。
  const delay=style.pause==="分句"?"0.16":
    text[boundary]==="，" && ["顾虑","犹豫"].includes(style.state)?"0.20":"0.12";
  return left+"<#"+delay+"#>"+right;
}

// 每通只预热一条未发送文本的连接，任何合成均为一次性任务。音色、情绪、语速及字典
// 共同决定能否接手预热连接；只有实际播报才提交文本，旧任务永远不会收到下一句。
function createSpeaker(deps,Socket=WebSocket) {
  const {minimax,meter}=deps;
  const channels=new Set();
  let spare,closed=false;
  const unavailable=()=>new LabError("MiniMax 未返回完整语音，本轮不记完播。");

  function open(start,warm) {
    const ws=new Socket(minimax.url,{headers:{Authorization:"Bearer "+minimax.key},handshakeTimeout:6000});
    let connected=false,started=false,ready=false,sent=false,finished=false,bytes=0,task,timer,timing;
    // 先握手，拿到本句语气才发 task_start。一个连接只能绑定一套声音参数。
    const channel={bind,deliver,close:()=>end(unavailable())};
    function bind(value) {
      if (!channels.has(channel) || (start && start!==value)) return false;
      start=value;
      if (connected && !started && start) {
        started=true;
        try {ws.send(start);}
        catch {channel.close();return false;}
      }
      return true;
    }
    channels.add(channel);
    function timeout(ms) {
      clearTimeout(timer);
      timer=setTimeout(channel.close,ms);
      timer.unref?.();
    }
    function end(error) {
      if (!channels.delete(channel)) return;
      if (spare===channel) spare=null;
      clearTimeout(timer);
      ws.terminate();
      if (!task) return;
      task.signal.removeEventListener("abort",channel.close);
      if (!error) return task.resolve();
      // 已尝试发出文本的任务即使断线也不能重试，以免重复播放或重复扣费。
      if (warm && !sent && !closed && !task.signal.aborted) return cold(start,task);
      task.reject(error);
    }
    function submit(alreadyReady) {
      if (ws.readyState!==Socket.OPEN || task.signal.aborted) return channel.close();
      sent=true;
      timing={warm,readyMs:alreadyReady?0:Math.round(performance.now()-task.at)};
      timeout(15000-timing.readyMs);
      try {
        ws.send(JSON.stringify({event:"task_continue",text:task.text}));
        // 一条连接只处理一次回答。后段沿用原任务，不能重新发送首段或提前结束。
        if (task.suffix) task.suffix.then(finishText).catch(channel.close);
        else finishText("");
      } catch {channel.close();}
    }
    function finishText(suffix) {
      if (!channels.has(channel) || task.signal.aborted) return;
      try {
        if (suffix) {
          if (typeof suffix!=="string" || suffix.length+task.text.length>240) return channel.close();
          meter.record("TTS_PART",suffix.length*1000);
          ws.send(JSON.stringify({event:"task_continue",text:suffix}));
        }
        finished=true;
        ws.send(JSON.stringify({event:"task_finish"}));
      } catch (error) {end(error instanceof LabError?error:unavailable());}
    }
    function deliver(input) {
      task=input;
      task.signal.addEventListener("abort",channel.close,{once:true});
      if (ready) submit(true);
      else timeout(warm?250:15000);
    }
    timeout(6000);
    ws.on("error",channel.close).on("close",channel.close).on("message",buf=>{
      if (!channels.has(channel)) return;
      try {
        const msg=JSON.parse(buf);
        if (msg.base_resp?.status_code) return end(new LabError("MiniMax 合成失败，状态码 "+Number(msg.base_resp.status_code)+"。"));
        switch (msg.event) {
          case "connected_success":
            connected=true;
            bind(start);
            break;
          case "task_started":
            if (ready || !started) return;
            ready=true;
            if (task) submit(false);
            else timeout(8000);
            break;
          case "task_continued": {
            const hex=msg.data?.audio;
            if (!hex) break;
            if (!sent || !/^[\da-f]+$/i.test(hex) || hex.length%4 || (bytes+=hex.length/2)>24000*2*70) return channel.close();
            task.onChunk(Buffer.from(hex,"hex"),timing);
            break;
          }
          case "task_finished": if (finished && bytes>320) end(); else channel.close(); break;
          case "task_failed": channel.close(); break;
        }
      } catch {channel.close();}
    });
    return channel;
  }
  function cold(start,task) {
    try {open(start,false).deliver(task);}
    catch {task.reject(unavailable());}
  }
  function connect() {
    if (closed || spare) return;
    try {spare=open(undefined,true);}
    catch {console.warn("语音连接预热失败，收到语气后重新连接。");}
  }
  function warm(style) {
    if (closed) return;
    const start=startMessage(deps,style);
    if (spare?.bind(start)) return;
    spare?.close();
    try {spare=open(start,true);}
    catch {console.warn("语音合成预热未能建连，将在获得答复后重新连接。");}
  }
  function speak(text,signal,onChunk,style,suffix) {
    if (closed || signal.aborted || !text || text.length>240) throw new LabError("合成请求已撤销或回复过长。");
    const at=performance.now(),start=startMessage(deps,style);
    // 续写片段的边界不完整。固定情绪遵守租户设定，保留原语速和标点。
    if (!suffix && deps.speaker.emotion==="自动") text=speechText(text,style);
    // 保留原估算口径，纯预热不记账，回退也不二次记账。
    meter.record("TTS",(text.length*2+24)*500);
    return new Promise((resolve,reject)=>{
      const task={at,text,signal,onChunk,resolve,reject,suffix};
      const candidate=spare;
      spare=null;
      if (candidate?.bind(start)) return candidate.deliver(task);
      candidate?.close();
      cold(start,task);
    });
  }
  function close() {
    closed=true;
    for (const channel of channels) channel.close();
  }
  return {connect,warm,speak,close,supportsContinuation:true};
}
module.exports={createSpeaker};
