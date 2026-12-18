"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {inspect,update,decisionRules,updateDecisionRules}=require("../src/client/studio/reference-edit");
const {formsOf,criteriaOf,offerNotesOf}=require("../src/agent/wording");
const {configuredContactScopes}=require("../src/agent/contact-scope");
const {loadScenarios}=require("../src/studio/settings");

function resolve(text) {
  const forms=formsOf(text),criteria=criteriaOf(text,forms);
  return {forms,criteria,notes:offerNotesOf(text,criteria),scopes:configuredContactScopes(text,forms)};
}
function input(text,name,fields={}) {
  const action=inspect(text).actions.get(name);
  return {...action,from:name,permission:action.permissions,...fields};
}

test("空白卡片可同时写入征询、多个适用情况、说明和许可",()=>{
  const answer=update("",{name:"店员电话",question:"您愿意让门店顾问给您打个电话吗？",
    conditions:[{name:"看样品",text:"客户明确请门店确认样品。"},
      {name:"查进度",text:"客户明确请门店核实时间。"}],
    explanations:[{name:"查进度",text:"实际时间需要门店再次核对。"}],permission:"顾问电话"});
  const {forms,criteria,notes,scopes}=resolve(answer.text);
  assert.equal(forms.get("店员电话"),"您愿意让门店顾问给您打个电话吗？");
  assert.deepEqual([...criteria.get("店员电话").keys()],["看样品","查进度"]);
  assert.equal(notes.get("店员电话").get("查进度"),"实际时间需要门店再次核对。");
  assert.equal(scopes.get("顾问电话"),"店员电话");
  assert.equal(answer.text.slice(answer.start,answer.end),"## 征询｜店员电话");
  assert.equal(update(answer.text,input(answer.text,"店员电话")).text,answer.text);
});

test("购车演示动作改名更新结构与决策引用，其他动作及示范逐字保留",()=>{
  const scenario=loadScenarios(null).find(item=>item.id==="outbound");
  const original=scenario.materials.references.replaceAll("\n","\r\n")+"\r\n\r\n## 普通示范\r\n客户说“我希望让顾问联系我”。";
  const modified=update(original,input(original,"顾问联系",{name:"销售回电"}));
  assert.deepEqual(modified.unresolved,[]);
  assert.equal(modified.changes.length,5);
  const result=resolve(modified.text),before=resolve(original);
  assert.equal(result.forms.get("销售回电"),before.forms.get("顾问联系"));
  assert.deepEqual(result.criteria.get("销售回电"),before.criteria.get("顾问联系"));
  assert.deepEqual(result.notes.get("销售回电"),before.notes.get("顾问联系"));
  assert.equal(result.scopes.get("顾问电话"),"销售回电");
  assert.equal(result.scopes.get("门店微信"),"微信资料");
  assert.match(modified.text,/选择销售回电，提供 actionEvidence/u);
  assert.ok(modified.text.endsWith("## 普通示范\r\n客户说“我希望让顾问联系我”。"));
  assert.doesNotMatch(modified.text,/(?<!\r)\n/u);
});

test("相似动作保持原名称，模糊规则可在卡片上逐行确认和改写",()=>{
  const original=[
    "## 决策提示","客户说“选择联系”时，选择联系，保留「联系客户」选项。",
    '可返回 {"action":"联系","scope":"联系客户","actionEvidence":["联系","核实","客户原话"]}。',"联系前继续核实客户原话。",
    "## 征询｜联系","方便安排人联系您吗？","## 征询｜联系客户","方便请店员跟您确认吗？"
  ].join("\n");
  const first=update(original,input(original,"联系",{name:"联系门店"}));
  assert.match(first.text,/客户说“选择联系”时，选择联系门店，保留「联系客户」选项。/u);
  assert.match(first.text,/"action":"联系门店","scope":"联系客户"/u);
  assert.match(first.text,/"actionEvidence":\["联系门店","核实","客户原话"\]/u);
  assert.deepEqual(first.unresolved.map(entry=>entry.line),[2,4]);
  const edited=update(original,input(original,"联系",{name:"联系门店",resolutions:{
    2:"客户说“选择联系”时，选择联系门店，保留「联系客户」选项。",
    4:"选择联系门店前核实客户原话。"
  }}));
  assert.deepEqual(edited.unresolved,[]);
  assert.match(edited.text,/选择联系门店前核实客户原话/u);
  assert.throws(()=>update(original,input(original,"联系",{name:"联系客户"})),/已在草稿中使用/u);
});

test("从卡片移除许可与规则不会遗留空标题或移走别卡许可",()=>{
  const original=[
    "## 征询｜联系","方便安排人联系您吗？","## 行动依据｜联系","落地价：客户需要核对自己的价格。",
    "## 征询说明｜联系","落地价：个人价格需要门店核算。","## 联系许可范围","顾问电话：联系"
  ].join("\n");
  const after=update(original,input(original,"联系",{conditions:[],explanations:[],permission:[]}));
  assert.equal(after.text.trim(),"## 征询｜联系\n方便安排人联系您吗？");
  assert.doesNotThrow(()=>resolve(after.text));
  assert.throws(()=>update(original,{name:"新行动",question:"愿意让门店顾问给您打电话吗？",permission:"顾问电话"}),/已经关联「联系」/u);

  const switchOne=update(original,input(original,"联系",{permission:"门店微信"}));
  assert.deepEqual([...resolve(switchOne.text).scopes],[["门店微信","联系"]]);
});

test("补写缺少的征询并完善空行动依据，对别的配置无修改",()=>{
  const original="## 行动依据｜联系\n\n## 核对答复｜来意\n这次是满意度回访。";
  const after=update(original,input(original,"联系",{question:"方便安排人联系您吗？",
    conditions:[{name:"维修",text:"客户明确要门店联系。"}]}));
  assert.match(after.text,/## 征询｜联系\n方便安排人联系您吗？\n\n## 行动依据｜联系\n维修：客户明确要门店联系。\n\n/u);
  assert.ok(after.text.endsWith("## 核对答复｜来意\n这次是满意度回访。"));
  assert.doesNotThrow(()=>resolve(after.text));
});

test("卡片可从空白设置、改写和删除决策顺序，其他稿件原文不变",()=>{
  assert.deepEqual(decisionRules(""),{text:"",editable:true});
  assert.equal(updateDecisionRules("",""),"");
  const original="## 示范\r\n客户只想了解资料。\r\n\r\n## 决策提示\r\n优先选择回电。\r\n\r\n## 征询｜回电\r\n方便让顾问给您回电吗？";
  const rules="客户希望收资料时先选择微信。\n客户愿意接回电时采用回电。";
  const updated=updateDecisionRules(original,rules);
  assert.equal(updated,original.replace("优先选择回电。",rules.replace("\n","\r\n")));
  assert.deepEqual(decisionRules(updated),{text:rules.replace("\n","\r\n"),editable:true});
  assert.equal(updateDecisionRules(updated,""),"## 示范\r\n客户只想了解资料。\r\n\r\n\r\n## 征询｜回电\r\n方便让顾问给您回电吗？");
});

test("决策编辑器拒绝覆盖重名段或伪造其他结构，并沿用总字数限制",()=>{
  const duplicate="## 决策提示\n规则甲。\n## 决策提示\n规则乙。";
  assert.deepEqual(decisionRules(duplicate),{text:"规则甲。",editable:false});
  assert.throws(()=>updateDecisionRules(duplicate,"规则丙。"),/多段/u);
  assert.throws(()=>updateDecisionRules("","直接答。\n ## 征询｜其他"),/只填写判断条件/u);
  assert.throws(()=>updateDecisionRules("","正常规则。",12),/最多可写/u);
});
