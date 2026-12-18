"use strict";

const prompt=require("../shared/prompt").promptFor(__filename);
const {LabError}=require("../services/config");
const system=prompt("protocol");
const unsafe=/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

function boundedText(value,limit) {
  return typeof value==="string" && value.length<=limit && !!value.trim() && !unsafe.test(value);
}

function sourceId(id) {
  return Number.isSafeInteger(id) || boundedText(id,120) && !/[\r\n\t]/u.test(id) && id===id.trim();
}

async function explainReply(services,request,signal) {
  const {reply,candidates,sources}=request??{};
  if (!boundedText(reply,320) || !Array.isArray(candidates) || candidates.length>8 ||
      !Array.isArray(sources) || sources.length>24)
    throw new LabError("请提供一条回复和对应的提示词记录。");
  if (candidates.some(item=>!boundedText(item?.label,100) || !boundedText(item?.text,900)) ||
      sources.some(item=>!sourceId(item?.id) || !boundedText(item?.label,100) || !boundedText(item?.text,4200)))
    throw new LabError("本轮提示词片段格式有误或超出长度。");
  const input={reply,candidates:candidates.map(({label,text})=>({label,text})),
    sources:sources.map(({id,label,text})=>({id,label,text}))};
  const byId=new Map(input.sources.map(({id,text})=>[id,text]));
  if (byId.size!==input.sources.length) throw new LabError("本轮提示词片段编号有重复。");
  const serialized=JSON.stringify(input);
  // 模型适配器把这份 JSON 再作为消息正文编码，换行和反斜杠会带来额外字节。
  if (Buffer.byteLength(serialized)>26000 || Buffer.byteLength(JSON.stringify(serialized))>28000)
    throw new LabError("本轮排查资料过长。");
  signal?.throwIfAborted();
  if (!byId.size) return {matches:[],summary:"本轮没有可供分析的实际模型提示词记录。"};

  // 只做人工点选后的推测性对照，不把模型给出的归因写回岗位或通话。
  const result=await services.generate("advisor","",input,signal,null,system,{operatorCoaching:true});
  signal?.throwIfAborted();
  if (!Array.isArray(result?.matches))
    throw Object.assign(new LabError("没有收到可核对的分析结果，请重试。"),{statusCode:502});
  const matches=[],seen=new Set();
  for (const item of result.matches) {
    const {id,quote,reason}=item??{};
    if (!byId.has(id) || seen.has(id) || !boundedText(quote,120) || !boundedText(reason,100) ||
        !byId.get(id).includes(quote.trim())) continue;
    seen.add(id);
    matches.push({id,quote:quote.trim(),reason:reason.trim()});
    if (matches.length===3) break;
  }
  // 摘录能证明该文字出现在请求中，不能证明某条提示独立造成了某句回复。
  const summary=matches.length?
    "找到 "+matches.length+" 条可核对的提示词线索。措辞相符只能说明可能有关。":
    "没有找到能在本轮实际提示词中核对的线索。";
  return {matches,summary};
}

module.exports={explainReply};
