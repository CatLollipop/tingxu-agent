"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {indexEvidence,checkEvidence}=require("../src/agent/evidence");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

const index=indexEvidence("## 北线K8\n票价 150元\n里程 360公里");

test("只把本轮明确命中的对照候选交给拟答，候选不进入事实资料或业务决策",async()=>{
  const scenarios=loadScenarios(null);
  const role=scenarios.find(item=>item.id==="custom");
  const calls=[];
  const brain=openStudio({scenarios,missionMode:"ledger",generate:async(stage,_system,input)=>{
    calls.push({stage,input});
    if (stage==="plan") return {action:"keep"};
    return {action:"reply",text:"可以了解一下这类车型。",items:[],marks:[],sources:[],pending:"暂无"};
  }},{scenarioId:role.id,brief:role.brief,behavior:defaults,materials:{...role.materials,
    knowledge:"## 云舟\n参考价：混动26.42万起\n对照车型：竞品 A5\n## 海星\n定位：跨界\n对照车型：竞品 A5T"}});
  await brain.decide("最近在看竞品的A5。");
  const picked=calls.find(call=>call.stage==="dialogue").input;
  assert.deepEqual(picked.本品牌车型对照候选,[{客户提及:"竞品 A5",自有车型:["云舟"]}]);
  assert.doesNotMatch(picked.工作指导.业务资料,/A5|对照车型/u);
  assert.ok(!Object.hasOwn(calls.find(call=>call.stage==="plan").input,"本品牌车型对照候选"));
  await brain.decide("只想问你们的配置。");
  assert.ok(!Object.hasOwn(calls.findLast(call=>call.stage==="dialogue").input,"本品牌车型对照候选"));
  assert.equal(brain.progress().positions,undefined);
});
function verify(customer,text,history=[],plan={}) {
  return checkEvidence({text,...plan},{客户本句:customer,通话:history,工作指导:{应答要求:""}},index);
}

test("客户亲口给出的代号只在引用位置免核数，不污染目录或其他通话",()=>{
  const names=index.names.slice();
  assert.equal(verify("我想了解Ｚ９。","您刚说的 Z9，您想了解哪方面？"),undefined);
  assert.equal(verify("是的。","您是指 Q-18 吗？",[["客户","先问问 q-18。"]]),undefined);
  assert.equal(verify("对比一下 AB 17 和 CD9。","您更关注 AB17 还是 CD9？"),undefined);
  assert.equal(verify("我问的是 M16。","您提到的是 M16。"),undefined);
  assert.equal(verify("问一下飞行器H31。","您想了解 H31 的哪方面？"),undefined);
  assert.deepEqual(index.names,names);
  for (const who of ["我方","我方（被打断）","未听清"])
    assert.ok(verify("是。","您说的是 Z9 吗？",[[who,"Z9"]]));
  assert.ok(verify("没说过。","您说的是 Z9 吗？"));
  assert.ok(verify("我说的是 Z9。","您说的是 Z9 吗？",[],{customerQuote:"Z90"}));
  assert.ok(verify("我说的是 Z9。","您说的是 Z9 吗？",[],{sources:["虚构资料"]}));
});

test("代号匹配保留边界，不截断后缀、不拆数字、不把货币和单位当名称",()=>{
  for (const [customer,code] of [
    ["AZ9","Z9"],["Z9","AZ9"],["Z9Pro","Z9"],["Z9 Pro","Z9"],["Z90","Z9"],["Z9.2","Z9"],
    ["Z9-2","Z9"],["Z9","Z90"],["Z9","Z9.2"],["Z9万元","Z9"],["A 3 公里","A3"],
    ["报价 RMB 120","RMB120"],["USD99","USD99"],["12","12"],["99元","99元"]
  ]) assert.ok(verify(customer,"您说的是"+code+"吗？"),customer+" → "+code);
  assert.ok(verify("9。","您说的是 Z9 吗？",[["客户","Z"]]));
  assert.ok(checkEvidence({text:"您说的是前缀AZ9吗？"},
    {客户本句:"Z9",通话:[],工作指导:{应答要求:""}},indexEvidence("## 前缀A")));
});

test("客户代号不能用来声称产品事实，数字和资料仍按对象逐项核对",()=>{
  const customer="Z9，大概150元，360公里？";
  for (const text of [
    "Z9有现货。","Z9是旗舰款，您想试试吗？","您提到的是 Z9万元。","Z9块钱吗？",
    "Z9，150元可以吗？","您提到的 Z9，享受9折吗？","您提到的 Z9，续航360公里吗？",
    "Z9，补贴150元可以吗？","Z9，明早9点送到可以吗？","您说的 Z9，能用9年吗？",
    "Z9，您想了解吗？Z9现在有现货。","您提到的 Z9，限9人吗？"
  ]) assert.ok(verify(customer,text,[],{sources:["北线K8"],customerQuote:"Z9"}),text);
  assert.equal(verify(customer,"您说的是 Z9 吗？北线K8的票价是150元。",[],{sources:["北线K8"]}),undefined);
});

test("客户说过的品牌全称可用于中性回指，不能带出竞品事实或换掉品牌",()=>{
  const customer="最近在看海松的E7。";
  assert.equal(verify(customer,"您刚才提到的是海松的E7。"),undefined);
  assert.equal(verify("嗯，最近在看海松的E7。","您在看海松E7。"),undefined);
  assert.equal(verify("最近在看海松E7。","您提到的是海松的E7。"),undefined);
  assert.equal(verify(customer,"海松E7，您眼光不错。"),undefined);
  assert.equal(verify(customer,"海松E7啊，眼光不错。"),undefined);
  assert.ok(verify(customer,"您在看青屿E7。"));
  assert.ok(verify(customer,"青屿E7，眼光不错。"));
  assert.equal(verify("我不考虑海松的E7。","您刚才提到的是海松的E7。"),undefined);
  assert.ok(verify("我不考虑海松的E7。","您在看海松的E7。"));
  assert.ok(verify(customer,"您刚才提到的是青屿的E7。"));
  assert.ok(verify("要看小海松的E7。","您刚才提到的是海松的E7。"));
  assert.ok(verify(customer,"海松的E7是纯电旗舰。"));
  assert.ok(verify(customer,"您刚才提到的是海松的E7，续航500公里。"));
  assert.ok(verify(customer,"您刚才提到的是海松的E70。"));
});

test("单个快答即可追问代号，未知产品报价仍重拟一次",async()=>{
  const scenarios=loadScenarios(null);
  const role=scenarios.find(s=>s.id==="custom");
  const calls=[];
  const brain=openStudio({scenarios,async generate(stage,prompt,input) {
    calls.push(input);
    const text=["您想了解 R11 的哪方面？","R11的票价是150元。","我还不能确认票价。"][calls.length-1];
    return {action:"reply",text,progress:"咨询所选路线",pending:"确认票价",sources:[]};
  }},{scenarioId:role.id,materials:{...role.materials,knowledge:"仅提供路线咨询。"},behavior:defaults,
    brief:{opening:"您好，想了解哪条路线？",goal:"介绍出行路线",style:"简洁"}});
  const r=await brain.decide("想看看R11。");
  assert.equal(calls.length,1);
  assert.equal(r.text,"您想了解 R11 的哪方面？");
  brain.played(r.text,"done","reply");
  const response=await brain.decide("票价是多少？");
  assert.equal(calls.length,3);
  assert.match(calls[2].重拟要求,/数字/u);
  assert.equal(response.text,"我还不能确认票价。");
});

test("客户口述字母后逐位读数可以还原，不能截取数量、单位、后缀或改变代号",()=>{
  assert.equal(verify("我想问一下 TF 零三。","您说的是 TF03 吗？"),undefined);
  assert.equal(verify("我想了解N四。","好的，您想了解 N4。您最关心什么？"),undefined);
  for (const customer of ["价格是USD四","票面写着TF四十元","TF四点五","TF四百","TF四元","TF四折","TF四A","TF四五"]) {
    assert.ok(verify(customer,"您问的是 TF4 吗？"),customer);
  }
  assert.ok(verify("我在看 TF四","TF4的优惠是4万元吗？"));
  assert.ok(verify("问一下TF四。","TF4有名额。"));
});

test("咨询对象可用于说明资料不足，不把代号当成定价、折扣、时长或其他对象",()=>{
  const customer="我想看看 WX32。";
  assert.equal(verify(customer,"WX32的票价我这边查不到。"),undefined);
  assert.equal(verify(customer,"WX32哪方面最吸引您？"),undefined);
  for (const text of ["WX32的票价是32元。","WX32打8折吗？","WX32使用期为32年。","WX320哪方面吸引您？"])
    assert.ok(verify(customer,text),text);
});

test("询问年份不是承诺年数，不能因此漏校验紧邻的金额或期限",()=>{
  assert.equal(verify("问下培训班。","您是哪一年入学的？"),undefined);
  assert.ok(verify("问下培训班。","您是哪一年入学的？课程有效期一年。"));
  assert.ok(verify("问下培训班。","您是哪一年入学的？可以减免500元。"));
});
