"use strict";

// 不做相似度匹配。保留数字分界、句内停顿、否定、疑问和感叹，避免把质疑改成确认。
function key(text) {
  if (typeof text!=="string" || text.length>240) return "";
  return text.trim().replace(/[！-～]/gu,c=>String.fromCharCode(c.charCodeAt(0)-0xfee0))
    .replace(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu,"")
    .replace(/(?<![.。])[。.]$/u,"").replace(/^请问一下(?=您|你|这|那|哪)/u,"请问");
}

// 一段语音最多试算一次。generate 只读通话快照，不能发音、登记意向或执行工具。
// 复用权只在收到正式终稿后交给调用方。即使命中，调用方仍需核对上下文是否已更新。
function createAnticipation({generate,onError=()=>console.warn("提前理解失败，改用正式终稿。"),
  stableMs=260,timeoutMs=4000,minLength=6}) {
  let candidate="",closed=false,started=false,timer,controller,ready,resolve;
  function cancel() {
    closed=true;
    clearTimeout(timer);
    controller?.abort();
    resolve?.(null);
  }
  function fail(error) {
    if (controller.signal.aborted) return;
    // 预备任务可能在终稿到来前失败，错误通知自身失败也不能留下未处理的拒绝。
    Promise.resolve().then(()=>onError(error)).catch(()=>console.warn("提前理解的异常通知失败。"));
    cancel();
  }
  function start(text) {
    started=true;
    controller=new AbortController();
    ready=new Promise(done=>{resolve=done;});
    // 模型服务未响应取消信号时，也不能让正式回复一直等下去。
    timer=setTimeout(()=>fail(new Error("提前理解超时。")),timeoutMs);
    Promise.resolve().then(()=>generate(text,controller.signal)).then(result=>{
      clearTimeout(timer);
      resolve(result);
    },fail);
  }
  function observe(text,sentenceEnd=false) {
    if (closed) return;
    const next=key(text);
    if (next===candidate && (!sentenceEnd || started)) return;
    if (started) return cancel();
    clearTimeout(timer);
    candidate=next;
    if ((next.match(/[\p{L}\p{N}]/gu)?.length||0)>=minLength) {
      // 云端已断句可省去稳定等待。整段仍可能续说，不提前交付或合成。
      if (sentenceEnd) start(text);
      else timer=setTimeout(()=>start(text),stableMs);
    }
  }
  function finish(text) {
    if (closed) return null;
    closed=true;
    if (started && key(text)===candidate) return ready;
    cancel();
    return null;
  }
  return {observe,finish,cancel};
}
module.exports={createAnticipation,anticipationKey:key};
