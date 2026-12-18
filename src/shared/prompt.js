"use strict";
const {readFileSync}=require("node:fs");
const {isAbsolute,relative,resolve,sep}=require("node:path");
const {parseDocument}=require("yaml");

const root=resolve(__dirname,"../..");
const cache=new Map();

// 模块用自身的 __filename 绑定同目录同名 YAML。不能用通话参数、岗位编号或请求路径选择文件。
// 按完整路径缓存，旧版对练和工作台的同名模块互不影响。
function promptFor(owner) {
  if (typeof owner!=="string" || !isAbsolute(owner) || resolve(owner)!==owner ||
      !/^(?:src|tools)\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.js$/.test(relative(root,owner).split(sep).join("/")))
    throw new Error("提示词模块路径无效");
  const file=owner.slice(0,-3)+".yaml";
  if (!cache.has(file)) cache.set(file,readModule(file));
  const values=cache.get(file);
  return (key,{allowEmpty=false}={})=>{
    const value=values.get(key);
    if (value===undefined || (!allowEmpty && !value.trim()))
      throw new Error("提示词缺失或为空，请检查 "+relative(root,file)+" 的 "+key);
    return value;
  };
}

function readModule(file) {
  const doc=parseDocument(readFileSync(file,"utf8"),{uniqueKeys:true,strict:true});
  const issue=doc.errors[0]||doc.warnings[0];
  if (issue) throw new Error(file+" 解析失败，"+issue.message);
  const values=doc.toJS({mapAsMap:true,maxAliasCount:0});
  if (!(values instanceof Map) || values.size===0) throw new Error(file+" 需要一个非空的提示词映射");
  for (const [key,value] of values) {
    if (typeof key!=="string" || !key.trim() || typeof value!=="string")
      throw new Error(file+" 的 "+String(key)+" 需要文本键和文本值");
  }
  return values;
}
module.exports={promptFor};
