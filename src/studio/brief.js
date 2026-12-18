"use strict";
const {LabError}=require("../services/config");

const fields={
  name:["角色名称",24],opening:["开场白",140],goal:["工作目标",300],style:["沟通风格",240],
  boundary:["工作边界",360],examples:["示范",500]
};

// 本机培养和对练共用同一份输入约定。只复制业务文本，避免把任意配置合入租户或模型对象。
const operatorCaps={name:24,opening:140,goal:1000,style:600,boundary:1500,examples:1800};
function studioBrief(input,{operator=false}={}) {
  if (!input || typeof input!=="object" || Array.isArray(input) ||
      Object.keys(input).some(key=>!Object.hasOwn(fields,key) || (!operator && key==="name"))) {
    throw new LabError("业务草稿格式有误，请检查后重试。");
  }
  const snapshot={};
  for (const [key,[label,legacyLimit]] of Object.entries(fields)) {
    // 老工作台没有独立称呼，保留原来的开场和教学请求。显式清空则提示运营填写。
    if (key==="name" && !Object.hasOwn(input,key)) continue;
    const limit=operator?operatorCaps[key]:legacyLimit;
    const value=Object.hasOwn(input,key)?input[key]:"";
    if (typeof value!=="string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}]|<[^>]*>/u.test(value))
      throw new LabError(label+"仅支持纯文本。");
    if (value.length>limit) throw new LabError(label+"不能超过 "+limit+" 字。");
    snapshot[key]=value.trim();
    if (key==="name" && !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ·-]*$/u.test(snapshot[key]))
      throw new LabError("请填写角色名称，以文字或数字开头，可包含空格、间隔点和连字符。");
    if (!snapshot[key] && (key==="opening" || key==="goal")) throw new LabError("请填写"+label+"。");
  }
  return Object.freeze(snapshot);
}

module.exports={studioBrief};
