"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {LabError}=require("../services/config");

const system=prompt("protocol");
const turnLimit=240;
const ruleLimit=360;
const sceneLimit=32;
const textKey=text=>text.normalize("NFKC").replace(/\s+/gu,"").replace(/[。！？!?；;，,、]+$/u,"");

function turnText(value,field,required=false) {
  const message="请核对"+field+"，填写 "+(required?"1":"0")+" 到 "+turnLimit+" 字的纯文本。";
  if (!required && value==null) return undefined;
  if (typeof value!=="string" || value.length>turnLimit || /[\p{Cs}\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f<>]/u.test(value))
    throw new LabError(message);
  const text=value.trim();
  if (!text && required) throw new LabError(message);
  return text||undefined;
}

// 下次怎么说由运营亲自示范。模型只概括场景与应答规则，写入岗位由页面确认。
async function deriveReplyRule(services,request,signal) {
  const original=turnText(request?.original,"原实播话术",true);
  const reply=turnText(request?.reply,"下次接法示范",true);
  const customer=turnText(request?.customer,"客户原话");
  const previousAssistant=turnText(request?.previousAssistant,"上一句实播");
  if (!textKey(reply) || textKey(original)===textKey(reply))
    throw new LabError("请写出下次具体怎么说，标点或排版调整无需提炼通用规则。");
  signal?.throwIfAborted();
  const result=await services.generate("correction","",{customer,previousAssistant,original,reply},signal,null,system,
    {replyRevision:true});
  signal?.throwIfAborted();
  const unsupported=()=>new LabError("未能提炼可复用的规则。请具体说明适用条件，或在规则框里手动填写。");
  if (!result || typeof result!=="object" || Array.isArray(result)) throw unsupported();
  const keys=Object.keys(result);
  if (keys.length===1 && keys[0]==="reason" && typeof result.reason==="string" && result.reason.trim() &&
      result.reason.length<=120 && !/[\p{C}<>]/u.test(result.reason)) throw new LabError(result.reason.trim());
  if (keys.length!==2 || !Object.hasOwn(result,"scene") || !Object.hasOwn(result,"rule")) throw unsupported();
  const scene=cleanProposal(result.scene,sceneLimit),rule=cleanProposal(result.rule,ruleLimit);
  if (!scene || !rule) throw unsupported();
  const utterances=[customer,previousAssistant,original,reply].filter(Boolean).map(textKey);
  if ([scene,rule].map(textKey).some(key=>!key || utterances.some(line=>key===line || line.length>=12 && key.includes(line))))
    throw unsupported();
  return {scene,rule};
}

function cleanProposal(value,limit) {
  if (typeof value==="string" && value.length<=limit && !/[\p{C}<>]/u.test(value) && !/^\s*#/u.test(value))
    return value.trim();
}

module.exports={deriveReplyRule};
