"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults}=require("../src/studio/settings");
const {renderOffer,scopeOf,noRepeat,claimsExternalWork}=require("../src/agent/wording");

const need="我想核对旧车能抵多少钱";
const phone="愿意让门店顾问给您打电话核对置换费用吗？";
const wechat="方便让门店顾问加您微信，只发置换说明吗？";
const offers=new Map([["顾问联系",phone],["微信资料",wechat]]);
const modelQuestion="方便让销售顾问给您回个电话吗？";
const draftOffer=(prefix,question=modelQuestion)=>({action:"reply",move:"offer",text:prefix+question,
  ask:question,basis:need,actionEvidence:["顾问联系","置换咨询",need]});
const action=(name="顾问联系")=>({action:name,basis:need,actionEvidence:[name,"置换咨询",need]});

test("岗位决策只替换末问，保留没有声明为已答的完整承接和协助说明",async()=>{
  const scenarios=loadScenarios(null),role=scenarios.find(row=>row.id==="custom");
  const prefix="明白，旧车抵多少要结合实际车况。门店顾问可以帮您核对置换费用。";
  const note="具体费用要按当地权益核对。";
  const brain=openStudio({scenarios,missionMode:"ledger",async generate(stage) {
    if (stage==="plan") return {...action(),certainty:"明确",help:"核对置换费用"};
    assert.equal(stage,"dialogue");
    return {action:"offer",text:prefix+modelQuestion,ask:modelQuestion,basis:need,
      items:[],marks:[],actionEvidence:["顾问联系","置换咨询",need],scope:"顾问联系"};
  }},{...role,scenarioId:role.id,behavior:defaults,materials:{...role.materials,references:
    "## 征询｜顾问联系\n"+phone+"\n## 行动依据｜顾问联系\n置换咨询：客户需要核对自己旧车的抵扣金额。"+
    "\n## 征询说明｜顾问联系\n置换咨询："+note}});
  brain.played(brain.opening,"done","opening");
  const reply=await brain.decide(need+"。");
  assert.equal(reply.text,prefix+phone);
  assert.equal(reply.decisionTrace.selected,"顾问联系");
  assert.deepEqual(brain.work().ledger.授权与拒绝,[]);
});

test("同一渠道保留正常电话说明，换渠道只保留连续安全的正文",()=>{
  const facts="旧车估价需要结合实际车况。";
  const transition="顾问电话里可以帮您说明估价的条件。";
  const source=draftOffer(facts+transition);
  const check=()=>undefined;
  const same=renderOffer(action(),offers,source,check);
  assert.equal(same.text,facts+transition+phone);
  const changed=renderOffer(action("微信资料"),offers,source,check);
  assert.equal(changed.text,facts+wechat);
  assert.equal(scopeOf(changed,offers),"微信资料");
});

test("已办理的说法不会跟着新末问播出，也不会核销被删的事项",()=>{
  const source={...draftOffer("旧车估价需要结合实际车况。我已经安排销售联系您。"),
    items:[["销售是否安排","答"]],answered:["1.1"]};
  const reply=renderOffer(action(),offers,source,()=>undefined);
  assert.equal(reply.text,"旧车估价需要结合实际车况。"+phone);
  assert.deepEqual(reply.items,[["销售是否安排","待"]]);
  assert.deepEqual(reply.answered,[]);
  const declined=noRepeat(source);
  assert.equal(declined.text,"旧车估价需要结合实际车况。");
  assert.deepEqual(declined.answered,[]);
});

test("组合后的正文校验失败时不播问题段，可沿用已经配置的征询说明",()=>{
  const proposal=draftOffer("旧车补贴有999999元。");
  const note="具体置换权益按本地活动核对。";
  const validated=[];
  const reply=renderOffer(action(),offers,proposal,plan=>{
    validated.push(plan.text);
    return plan.text.includes("999999")?"未核实数字":undefined;
  },note);
  assert.deepEqual(validated,["旧车补贴有999999元。"+phone,note+phone]);
  assert.equal(reply.text,note+phone);
});

test("原问句和经核验的承接完整符合岗位时，原样复用拟答",()=>{
  const source=draftOffer("明白，抵扣金额要根据实际车况来看。",phone);
  assert.equal(renderOffer(action(),offers,source,()=>undefined),source);
});

test("省略主语的跟进承诺仍须回执，能力说明和明确未安排不作承诺",()=>{
  for (const text of ["好的，会发给您。","好的，您等电话就行。","我已经安排顾问联系您。"])
    assert.equal(claimsExternalWork(text),true,text);
  for (const text of ["门店顾问可以电话帮您核实。","还没安排电话联系。","您也可以自行拨打电话核实。"])
    assert.equal(claimsExternalWork(text),false,text);
});
