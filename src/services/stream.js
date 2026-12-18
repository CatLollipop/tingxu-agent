"use strict";
const {decodeItems}=require("../shared/reply-items");
const {LabError}=require("./config");

// 允许在正文前传递分项和资料引用。必须先完整解析最外层的两个数组才能取后续正文，
// 不把数组里出现的引号、嵌套 text 或未完成的转义当作可合成内容。仅处理预备合成副本。
function preparedPrefix(content) {
  const head=/^(\s*\{\s*"action"\s*:\s*"(?:reply|clarify|verify|offer|confirm)"\s*,)\s*"items"\s*:/u.exec(content);
  if (!head) return content;
  const next=/,\s*"text"\s*:/u.exec(content);
  if (!next || next.index>4096) return "";
  try {
    const fields=JSON.parse(content.slice(0,next.index)+"}");
    const order=Object.keys(fields).join(",");
    const grounded=order==="action,items,sources,basis" && fields.action==="offer" &&
      typeof fields.basis==="string";
    if ((!grounded && order!=="action,items,sources") ||
        !Array.isArray(fields.items) || !Array.isArray(fields.sources) ||
        decodeItems(fields.items).some(t=>!Array.isArray(t) || t.length!==2 || typeof t[0]!=="string" || !["答","待"].includes(t[1])) ||
        fields.sources.some(t=>typeof t!=="string")) return "";
    return head[1]+content.slice(next.index+1);
  } catch {return "";}
}

// 只接收最外层开头、字段顺序已确定的完整短句。允许 JSON 字符串转义，不搜索内层字段。
// 这个通知只能用来准备本轮缓冲；必须等完整响应的解析、核实和终稿检查后才可播放。
function prefixText(content) {
  content=preparedPrefix(content);
  const match=/^(\s*\{\s*(?:"progress"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"action"\s*:\s*"(?:reply|clarify|verify|offer|confirm)"\s*,\s*"text"\s*:\s*"(?:[^"\\]|\\.)*"\s*)[,}]/u.exec(content);
  if (!match) return;
  let text;
  try {text=JSON.parse(match[1]+"}").text;}
  catch {return;}
  if (text.trim() && text.length<=160 && !/[\p{Cc}\p{Cs}<>]/u.test(text)) return text;
}

// 文本还在生成时，等出现自然分界且已有下文才送首段。含转义的正文等完整 JSON，
// 不从嵌套对象、进展、结束动作或不完整的 Unicode 转义中截取语音。
function firstClause(content) {
  content=preparedPrefix(content);
  const match=/^\s*\{\s*(?:"progress"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"action"\s*:\s*"(?:reply|clarify|verify|offer|confirm)"\s*,\s*"text"\s*:\s*"([^"\\\p{Cc}\p{Cs}<>]{1,160})$/u.exec(content);
  if (!match) return;
  return /^(.{6,}?[。！？；]|.{10,}?[，])(?=\S)/u.exec(match[1])?.[1];
}

// SSE 的 [DONE] 和 HTTP 正文结束可能分包。正常完成后允许连接异步读到结尾，
// 不把服务端迟到的传输尾包计入决策时间。超限只放弃这条连接，不再处理任何增量。
async function releaseStream(reader,cancel) {
  const timer=setTimeout(cancel,120);
  timer.unref?.();
  try {
    for (let i=0;i<4;i++) {
      const part=await reader.read();
      if (part.done) return;
      if (part.value.byteLength>2048) break;
    }
    cancel();
  } catch {
    // 最终事件已通过校验，尾包断连仅影响传输复用。
    cancel();
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

async function readStudioStream(body,signal,onReplyText,onVoice) {
  // 仅从最外层动作后接收一次短数组。去掉的只是预合成副本里的字段，完整决策原样校验。
  let voicePrefix;
  function forSpeech(value) {
    if (!onVoice) return value;
    if (!voicePrefix) {
      const match=/^(\s*\{\s*"action"\s*:\s*"(\w+)"\s*,)\s*"voice"\s*:\s*(\[\s*"[\p{Script=Han}]{1,6}"\s*,\s*"[\p{Script=Han}]{1,6}"\s*,\s*(?:[0-3]|"转问"|"交还"|"引导"|"致歉")\s*\])\s*,/u.exec(value);
      if (!match) return value;
      voicePrefix={action:match[1],length:match[0].length};
      onVoice(JSON.parse(match[3]),match[2]);
    }
    return voicePrefix.action+value.slice(voicePrefix.length);
  }
  const invalid=()=>new LabError("大模型未返回完整的流式决策。");
  if (!body) throw invalid();
  const reader=body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  let buffer="",previousCR=false,data=[],bytes=0,content="",notified=false,staged=false,stopped=false,done=false,valid=false,usage,metadata;
  function dispatch() {
    if (!data.length) return;
    signal?.throwIfAborted();
    const payload=data.join("\n");
    data=[];
    if (payload.trim()==="[DONE]") {done=true;return;}
    let frame;
    try {frame=JSON.parse(payload);}
    catch {throw invalid();}
    if (frame?.error || !Array.isArray(frame?.choices) || frame.choices.length>1) throw invalid();
    metadata??={id:frame.id,model:frame.model,created:frame.created};
    if (frame.usage!=null) usage=frame.usage;
    const item=frame.choices[0];
    if (!item) return;
    if (stopped || (item.index??0)!==0 || (item.finish_reason!=null && item.finish_reason!=="stop")) throw invalid();
    const delta=item.delta?.content??"";
    if (typeof delta!=="string") throw invalid();
    content+=delta;
    stopped=item.finish_reason==="stop";
    if (onReplyText && !notified && delta) {
      const speech=forSpeech(content);
      const text=prefixText(speech);
      if (text) {
        notified=true;
        onReplyText(text);
      } else if (!staged && delta && content.length<=1024) {
        const clause=firstClause(speech);
        if (clause) {
          staged=true;
          onReplyText(clause,true);
        }
      }
    }
  }
  signal?.addEventListener("abort",cancel,{once:true});
  try {
    // SSE 的换行和多字节汉字都可能横跨网络包。只在事件空行处提交完整数据。
    while (!done) {
      signal?.throwIfAborted();
      const chunk=await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes+=chunk.value.byteLength;
      if (bytes>2*1024*1024) throw invalid();
      for (const ch of decoder.decode(chunk.value,{stream:true})) {
        if (ch==="\n" && previousCR) {previousCR=false;continue;}
        previousCR=ch==="\r";
        if (!previousCR && ch!=="\n") {buffer+=ch;continue;}
        if (!buffer) dispatch();
        else if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /u,""));
        buffer="";
        if (done) break;
      }
    }
    signal?.throwIfAborted();
    if (!stopped || !done || !Number.isSafeInteger(usage?.total_tokens) || usage.total_tokens<0) throw invalid();
    valid=true;
    return {...metadata,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content}}],usage};
  } finally {
    signal?.removeEventListener("abort",cancel);
    if (valid) void releaseStream(reader,cancel);
    else {cancel();reader.releaseLock();}
  }
}
module.exports={readStudioStream};
