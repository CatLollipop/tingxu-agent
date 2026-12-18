"use strict";
const prompt=require("../src/shared/prompt").promptFor(__filename);

// 只用于缺少任务编号的历史通话。模型返回可复核的原话，不改动运行时的交付状态。
const instruction=prompt("review");
const grammar = [
  'root ::= "无" | match (";" match){0,3}',
  'match ::= [1-9] [0-9]{0,4} "=" [^;；=\\r\\n]{2,38}'
].join("\n");

async function reviewConversation(conversation,generate) {
  return conversation.auditReplies(async data=>{
    const raw=await generate("review",instruction,data,grammar);
    if (typeof raw!=="string") throw TypeError("核对结果必须是文本");
    if (raw.trim()==="无") return [];
    const rows=raw.trim().split(";");
    if (rows.length>4) throw Error("核对项目超出范围");
    return rows.map(row=>{
      const match=/^([1-9][0-9]{0,4})=([^;；=\r\n]{2,38})$/.exec(row);
      if (!match) throw Error("无效的核对结果");
      return {id:Number(match[1]),quote:match[2]};
    });
  });
}
module.exports={reviewConversation};
