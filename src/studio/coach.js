"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {LabError}=require("../services/config");
const {studioBrief}=require("./brief");

const system=prompt("protocol");

// 教学不接入本通会话。用户确认前只返回一条候选修改，不写草稿或修改正在运行的岗位。
async function coach(services,request,signal) {
  const brief=studioBrief(request?.brief,{operator:true});
  const instruction=request?.instruction;
  if (typeof instruction!=="string" || !instruction.trim() || instruction.length>360)
    throw new LabError("请用 1 到 360 个字说明希望听序改进的一件事。");
  signal?.throwIfAborted();
  const proposal=await services.generate("advisor","",{brief,instruction:instruction.trim()},signal,null,system,
    {operatorCoaching:true});
  signal?.throwIfAborted();
  const invalid=()=>new LabError("听序没有给出有效的单项修改，请换个说法再试。");
  if (!proposal || typeof proposal!=="object" || Array.isArray(proposal)) throw invalid();
  const {field,value,reason}=proposal;
  const keys=Object.keys(proposal);
  if (typeof reason!=="string" || !reason.trim() || reason.length>100 || /[\p{Cc}<>]/u.test(reason)) throw invalid();
  if (keys.length===1 && keys[0]==="reason") return {reason:reason.trim()};
  if (keys.length!==3 || typeof field!=="string" || !Object.hasOwn(brief,field)
      || typeof value!=="string" || !value.trim()) throw invalid();
  const next=studioBrief({...brief,[field]:value},{operator:true});
  if (next[field]===brief[field]) return {reason:"这项内容已经写在草稿里了。"};
  return {field,value:next[field],reason:reason.trim()};
}

module.exports={coach};
