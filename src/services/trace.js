"use strict";
const {AsyncLocalStorage}=require("node:async_hooks");

// 只传递预判标志，不用全局变量保存通话、请求或发送通道。
const preview=new AsyncLocalStorage();

function studioTrace(publish,key) {
  let sequence=0;
  // 收集实际发送的编号。并行决策、后台评分和其他通话各有独立上下文。
  const requests=new AsyncLocalStorage();
  // 请求头不进观察通道。复制数据再发出，防止观察者改动真实调用或模型解析结果。
  function redact(name,value) {
    // 只展示最终结果和推理用量。异常、取消时也不能把中间推理发到浏览器。
    if (name==="reasoning_content") return undefined;
    if (/^(authorization|(?:api|access)[_-]?key|(?:access[_-]?)?token|secret|password|cookie)$/i.test(name)) return "***";
    if (typeof value!=="string") return value;
    const text=key?value.replaceAll(key,"***"):value;
    return text.replace(/\bBearer +[\w+./=-]+/gi,"Bearer ***");
  }
  function emit(event) {
    try {
      publish(JSON.parse(JSON.stringify(event,redact)));
    } catch {
      // 不因观察页断开而改变原来的请求生命周期，也不把异常里的上下文输出到日志。
      console.warn("无法发送本次对练的模型调用记录。");
    }
  }
  function start({stage,method,url,body,retry}) {
    const id=++sequence;
    if (["dialogue","hearing","plan","question"].includes(stage)) requests.getStore()?.push(id);
    const endpoint=new URL(url);
    emit({type:"llmTrace",id,phase:"start",at:Date.now(),stage,method,url:endpoint.origin+endpoint.pathname,
      preview:preview.getStore()===true,retry,body:JSON.parse(body)});
    const t=performance.now();
    return (phase,fields)=>emit({type:"llmTrace",id,phase,at:Date.now(),ms:Math.round(performance.now()-t),...fields});
  }
  return {start,withPreview:(value,run)=>preview.run(value,run),
    withPromptRequests:(ids,run)=>requests.run(ids,run)};
}

module.exports={studioTrace};
