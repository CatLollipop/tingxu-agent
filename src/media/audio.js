"use strict";

// 仅缓存运营预先写好的原文。服务实例固定模型和发音设置，不保存客户语音、模型答复或半段音频。
// 缓存按实例隔离，改字即失效；进程退出后清空。限制总大小，避免长开场反复占用内存。
function fixedSpeechCache(maxBytes=4*1024*1024) {
  const clips=new Map();
  let bytes=0;
  return async function say(speaker,text,signal,emit,style) {
    signal.throwIfAborted();
    // 收口可能同文异调。只按实际影响声音的参数隔离，不缓存客户状态。
    const key=JSON.stringify([text,style?.tone,!!style?.slow]);
    const hit=clips.get(key);
    if (hit) {
      clips.delete(key);
      clips.set(key,hit);
      for (const frame of hit.frames) {
        signal.throwIfAborted();
        emit(frame,{cached:true});
      }
      return;
    }
    let length=0;
    const frames=[];
    await speaker.speak(text,signal,(pcm,timing)=>{
      length+=pcm.length;
      if (length<=maxBytes) frames.push(Buffer.from(pcm));
      emit(pcm,timing);
    },style);
    if (!length || length>maxBytes || signal.aborted || clips.has(key)) return;
    while (bytes+length>maxBytes) {
      const oldest=clips.keys().next().value;
      bytes-=clips.get(oldest).length;
      clips.delete(oldest);
    }
    clips.set(key,{frames,length});
    bytes+=length;
  };
}
module.exports={fixedSpeechCache};

// 在正式终稿之后并行做语音合成和决策尾部核对。只有最终确认选用了同一段原文时
// 才交付缓冲；核对未通过、继续说话或挂断时，未选用的帧全部丢弃。
function prepareSpeech(speaker,text,more=false,style) {
  // 只有完整原文逐字包含已送出的前缀时才续写。截断或改写的首段永远无法单独交付。
  let stream,cancelled=false,bytes=0,finish,full=more?undefined:text;
  const suffix=more?new Promise(resolve=>{finish=resolve;}):undefined;
  function complete(value) {
    if (cancelled || full!==undefined || !value.startsWith(text)) return;
    full=value;
    finish(value.slice(text.length));
  }
  const controller=new AbortController(),frames=[];
  const push=(pcm,timing)=>{
    if (cancelled) return;
    if (stream) return stream(pcm,timing);
    bytes+=pcm.length;
    if (bytes>24000*2*70) throw new Error("合成缓冲超出上限。");
    frames.push([pcm,timing]);
  };
  const result=Promise.resolve().then(()=>{
    controller.signal.throwIfAborted();
    return speaker.speak(text,controller.signal,push,style,suffix);
  }).then(()=>null,error=>{
    // 交付前如果已知任务失败，不可再把收到的半句当成成功的开头。
    frames.length=0;
    return {error};
  });
  function cancel() {
    cancelled=true;
    frames.length=0;
    controller.abort();
    finish?.("");
  }
  async function play(signal,emit) {
    signal.throwIfAborted();
    if (full===undefined || cancelled) throw new Error("不能播出未核对的语音片段。");
    signal.addEventListener("abort",cancel,{once:true});
    try {
      stream=(pcm,timing)=>emit(pcm,{...timing,staged:true});
      for (const frame of frames) stream(...frame);
      frames.length=0;
      const failure=await result;
      if (failure) throw failure.error;
    } finally {signal.removeEventListener("abort",cancel);}
  }
  // 同文异调也不能复用旧缓冲。例如重拟后的核实句可以同文，但不应沿用原停顿。
  function matches(other) {
    return style?.tone===other?.tone && style?.pause===other?.pause &&
      style?.state===other?.state && style?.slow===other?.slow;
  }
  return {get text(){return full;},matches,complete,play,cancel};
}
module.exports.prepareSpeech=prepareSpeech;
