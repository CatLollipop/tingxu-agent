"use strict";
const {join}=require("node:path");
const {promptFor}=require("../shared/prompt");

const builtIn=(area,file,key)=>promptFor(join(__dirname,"..",area,file+".js"))(key);
const fromAgent=(file,key)=>builtIn("agent",file,key);
const section=(name,text)=>name+"\n"+text;
const modules=Object.freeze([
  {
    id:"reply",title:"写给客户的回复",
    description:"帮模型选用哪条已知信息、先答什么、只问哪个必要条件。适合补充岗位自己的沟通方法。",
    usedWhen:"正式拟答、提前拟答和重新拟答时使用。客户实际听到的内容仍经过程序核对。",
    stages:["dialogue"],
    baseline:[
      section("答复要求",fromAgent("decision","protocol")),
      section("待办与答复",fromAgent("thread","protocol")),
      section("表态与许可",fromAgent("intent","protocol")),
      section("事实与数字",fromAgent("evidence","protocol")),
      section("可选问句",fromAgent("decision","choices")),
      section("分项决策下的拟答要求",fromAgent("mandate","dialogue")),
      section("答复优先顺序",fromAgent("decision","priority")),
      section("语音表达",fromAgent("expression","protocol")),
      section("局部重拟",fromAgent("decision","patch"))
    ].join("\n\n")
  },{
    id:"decision",title:"判断下一步",
    description:"帮模型分辨客户在问什么、同意或拒绝的是哪件事、是否还要继续聊。适合补充场景里的判断依据和反例。",
    usedWhen:"分项决策生效时，与拟答并行。用于提出下一步建议，是否生效仍由同一通话的原话、实播与程序规则核对。",
    stages:["plan"],
    baseline:[
      section("独立决策",fromAgent("mandate","protocol")),
      section("有行动分类时的依据",fromAgent("mandate","classifiedPlan"))
    ].join("\n\n")
  },{
    id:"question",title:"提前准备下一问",
    description:"在问完客户一个问题后，提前准备简单应答下的下一句。适合补充什么问题值得准备，以及如何少问一句。",
    usedWhen:"启用提问预测且符合预判条件时使用。复用前仍检查上一句实际播出情况与客户的正式发言。",
    stages:["question"],baseline:fromAgent("question","protocol")
  },{
    id:"hearing",title:"识别分歧复核",
    description:"帮模型判断两种转写差异是否重要。例如「要」和「不要」会影响后续动作，普通语气词通常不用再问。",
    usedWhen:"独立识别复核模式有需要核对的证据时使用。分项决策模式在「判断下一步」中核对识别差异。",
    stages:["hearing"],baseline:fromAgent("hearing","protocol")
  },{
    id:"review",title:"对练评分",
    description:"补充怎样评出这一轮做得好不好，例如需要分开查答疑、许可和是否多问。",
    usedWhen:"逐轮评分开启且有可评分回执时，先形成预期，再核对实际表现。这个模块只影响评审。",
    stages:["expect","assess"],
    baseline:[
      section("定本轮预期",builtIn("studio","judge","expect")),
      section("核对表现",builtIn("studio","judge","assess"))
    ].join("\n\n")
  }
].map(entry=>Object.freeze({...entry,stages:Object.freeze(entry.stages)})));

// 每通电话在接通时复制一份岗位补充说明，后台评分也沿用这一个版本。
function pinPromptSnapshot(snapshot) {
  if (!snapshot) return;
  const rules=Object.fromEntries(modules.map(({id})=>[id,snapshot.rules?.[id]]).filter(([,text])=>typeof text==="string" && text.trim()));
  return Object.freeze({id:snapshot.id,rules:Object.freeze(rules)});
}

// 补充说明只进入对应模块的模型请求。原有字段、程序校验和许可凭证仍按内置协议执行。
function withSupplement(system,snapshot,id) {
  const supplement=snapshot?.rules?.[id];
  if (typeof supplement!=="string" || !supplement.trim()) return system;
  return system+"\n\n岗位补充说明如下。仅在与上方规则和输出协议一致时参考，不能用来跳过证据、权限或格式检查。\n"+
    JSON.stringify(supplement.trim());
}

module.exports={modules,pinPromptSnapshot,withSupplement};
