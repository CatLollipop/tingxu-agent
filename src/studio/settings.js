"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const fs=require("node:fs");
const {join,basename}=require("node:path");
const {homedir}=require("node:os");
const {LabError}=require("../services/config");
const {studioBrief}=require("./brief");

const roles=[require("./roles/outbound"),require("./roles/callback"),require("./roles/custom")];
const defaults=Object.freeze({
  protectOpening:true,protectClosing:true,silenceSec:10,
  reminders:Object.freeze([prompt("reminder")]),
  closing:prompt("closing"),silenceEnd:prompt("silenceEnd"),waitSec:30,maxSec:300
});

function plain(value,limit,label) {
  if (typeof value!=="string" || value.length>limit || /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value))
    throw new LabError(label+"格式有误或超过 "+limit+" 字。");
  return value.trim();
}
function spoken(text) {
  const value=plain(text,120,"通话话术");
  if (!value || /<[^>]*>/u.test(value)) throw new LabError("通话话术需要填写纯文本。");
  return value;
}
function behaviorOf(input) {
  if (!input || typeof input.protectOpening!=="boolean" || typeof input.protectClosing!=="boolean" ||
      !Array.isArray(input.reminders) || input.reminders.length>3 ||
      Object.keys(input).some(k=>!Object.hasOwn(defaults,k)))
    throw new LabError("请检查开场与结束保护以及提醒次数。");
  for (const [key,min,max] of [["silenceSec",2,60],["waitSec",3,180],["maxSec",30,1800]]) {
    if (!Number.isInteger(input[key]) || input[key]<min || input[key]>max)
      throw new LabError("请检查等待时间及通话时长上限。");
  }
  // 已打开的旧页面只发送原有字段。显式清空话术仍需报错，不能覆盖用户设置。
  const closing=spoken(Object.hasOwn(input,"closing")?input.closing:defaults.closing);
  return Object.freeze({...input,closing,reminders:Object.freeze(input.reminders.map(spoken)),silenceEnd:spoken(input.silenceEnd)});
}

// 只有服务端预设能指定本机资料。原文和备选片段供运营翻阅，未选中的内容不进入决策上下文。
function loadScenarios(profile,dir=join(homedir(),".local","state","tingxu-agent")) {
  // 服务端固定可用岗位及显示顺序，浏览器输入不能指定文件路径。
  return roles.map(create=>{
    const {id,title,scenes,lessons,localSource,sourceTenant,sourceNote,prompt:rolePrompt}=create();
    const read=(key,allowEmpty=false)=>rolePrompt(key,{allowEmpty});
    const brief={name:read("name"),opening:read("opening"),goal:read("goal"),style:read("style",true),
      boundary:read("boundary",true),examples:read("examples",true)};
    const materials={revision:id+"-1",knowledge:read("knowledge",true),
      policy:read("policy",true),references:read("references",true)};
    const scenario={id,title,brief,materials,scenes,lessons};
    if (!localSource) return scenario;
    scenario.source={note:"没有找到本岗位的同租户资料，需自行补充业务资料。"};
    if (!sourceTenant || profile?.tenant!==sourceTenant || basename(localSource)!==localSource) return scenario;
    const path=join(dir,localSource);
    if (!fs.existsSync(path)) return scenario;
    const {tenant,name,updatedAt,original,excerpts,knowledge,revision}=JSON.parse(fs.readFileSync(path,"utf8"));
    if (tenant!==sourceTenant || !revision) return scenario;
    scenario.source={name,updatedAt,original,note:sourceNote,
      excerpts:(excerpts||[]).map(({title,text,ref})=>({title,text,ref}))};
    scenario.materials.knowledge=plain(knowledge,12000,"业务资料");
    scenario.materials.revision=revision;
    return scenario;
  });
}

function snapshotOf(scenarios,{scenarioId,brief,materials,behavior}) {
  const role=scenarios.find(s=>s.id===scenarioId);
  if (!role || materials?.revision!==role.materials.revision)
    throw new LabError("本机岗位或资料版本已变化，请保留修改并重新加载。");
  const {name=prompt("legacyName"),opening:template,goal,style,boundary,examples}=studioBrief(brief,{operator:true});
  // 只在接通时展开明确的变量，避免把客户名称或原有文案一起替换。
  const opening=template.replaceAll("{{角色名称}}",name);
  if (opening.length>140) throw new LabError("代入角色名称后，开场白不能超过 140 字。");
  return {name,opening,behavior:behaviorOf(behavior),guidance:Object.freeze({
    称谓依据:Object.freeze({角色名称:name,开场原稿:opening,说明:prompt("identity")}),
    工作目标:goal,工作边界:boundary,沟通风格:style,示范:examples,
    应答要求:plain(materials.policy,4000,"应答要求"),
    业务资料:plain(materials.knowledge,12000,"业务资料"),
    参考话术:plain(materials.references,6000,"参考话术")
  })};
}
module.exports={loadScenarios,snapshotOf,defaults};
