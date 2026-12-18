"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {indexEvidence,checkEvidence}=require("../src/agent/evidence");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");
const knowledge="## 航线X5\n包船参考价：12.5-18.7万\n## 沿江7\n单人票：96元";
const index=indexEvidence(knowledge);
function verify(text,sources=[]) {
  return checkEvidence({text,sources},{客户本句:"我记得八十多万？",通话:[["客户","听说99元。"]],工作指导:{应答要求:""}},index);
}
test("数字名称不用重拟，不可用相似名称、标题数字、客户猜测或别章佐证报价",()=>{
  assert.equal(verify("您指的是航线Ｘ５还是沿江7？"),undefined);
  assert.equal(verify("航线X5包船参考价12.5万起。",["航线X5"]),undefined);
  assert.equal(verify("航线X5包船参考价12.5-18.7万。",["航线X5"]),undefined);
  for (const text of ["沿江70","航线X5.8","航线X5元","票价5元","限5人","航线X5票价96元",
    "99元。","八十多万起。","12.5元。","18万。"]) assert.ok(verify(text,["航线X5"]),text);
  assert.ok(verify("包船参考价12.5万起。"));
});
function setup(...responses) {
  const inputs=[];
  const scenarios=loadScenarios(null);
  const role=scenarios.find(s=>s.id==="custom");
  const brain=openStudio({scenarios,async generate(_stage,_prompt,input) {
    inputs.push(structuredClone(input));
    assert.ok(responses.length,"重复调用");
    return {action:"reply",text:"您想了解什么？",progress:"行程待确认",pending:"出发时间",...responses.shift()};
  }},{scenarioId:role.id,materials:{...role.materials,knowledge},behavior:defaults,
    brief:{opening:"您好，方便让专员发一份航线介绍吗？",goal:"按需求提供航线资料",style:"简洁"}});
  return {brain,inputs};
}
test("单项或多项纠正都要校验证据，保留客户改动、指出的错误和仍有效的限制",async()=>{
  const {brain,inputs}=setup({marks:["偏好","邮件"]},
    {marks:[["纠正事实","码头位置存疑"],["纠正需求","周三改周六"]],text:"您指的是航线X5？"},
    {marks:[["拒绝","电话"],["授权","请用邮件给我发航线图"]],action:"end"});
  const a=await brain.decide("我通常看邮件。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("你说的码头不在那儿吧。对了，我改周六，不周三了。");
  brain.played(b.text,"done","reply");
  const c=await brain.decide("别打电话，请用邮件给我发航线图。");
  assert.ok(c.ending);
  assert.equal(inputs.length,3);
  assert.deepEqual(inputs[2].历史表态,[[1,"偏好","邮件"],[2,"纠正事实","码头位置存疑"],[2,"纠正需求","周三改周六"]]);
  assert.deepEqual(brain.progress().positions.slice(-2).map(r=>r.type),["拒绝","授权"]);
});
test("悬空发言继续保留原话和未完成的事，不用模型误猜的摘要替代真实条件",async()=>{
  const {brain,inputs}=setup({progress:"周六出行",pending:"同行人数"},
    {action:"fragment",progress:"已同意办理",pending:"暂无"},{text:"想了解哪条航线？"});
  const a=await brain.decide("周六。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("还有那个，怎么说呢。");
  assert.equal(b.hold,"fragment");
  await brain.decide("我家孩子也去。");
  assert.deepEqual(inputs[2].上轮进展,{intent:"周六出行",pending:"同行人数"});
  assert.deepEqual(inputs[2].通话.at(-1),["客户","还有那个，怎么说呢。"]);
});
test("重叠答复不沿用开场许可，不能从否定语句里截取允许的片段",async()=>{
  const {brain,inputs}=setup({marks:[["答允","专员发一份航线介绍"]]}, {},
    {marks:["授权","让专员发介绍"]},{action:"end",marks:[["拒绝","发介绍"]]});
  brain.played(brain.opening,"done","opening");
  await brain.decide("嗯。",{overlap:true});
  assert.equal(inputs[0].开场单问,undefined);
  await brain.decide("先别让专员发介绍。");
  assert.equal(inputs.length,4);
  assert.deepEqual(brain.progress().positions.map(r=>r.type),["拒绝"]);
});
test("提问摘要多写了未播出的渠道和号码，客户短答不绑定缺乏依据的许可",async()=>{
  const {brain,inputs}=setup({text:"可以让专员联系您吗？",ask:"允许专员用本号电话联系"},
    {marks:[["答允"]],text:"您更习惯哪种方式？"});
  const q=await brain.decide("我打算包船。");
  brain.played(q.text,"done","reply");
  await brain.decide("可以。");
  assert.equal(inputs[1].已播征询,undefined);
  assert.equal(brain.progress().positions[0].type,"答允");
  assert.equal(brain.progress().positions[0].subject,q.text);
});
test("偏好、客观不便和拒绝可以分别记录，不将临时条件永远固化",async()=>{
  const {brain,inputs}=setup({marks:[["条件","周三出差"],["偏好","周末"]]},
    {marks:[["纠正需求","周末改下周一"]]}, {marks:[["拒绝","接送"]]});
  await brain.decide("周三出差，一般周末好些。");
  await brain.decide("改下周一出发。");
  await brain.decide("不用接送。");
  assert.deepEqual(inputs[2].历史表态,[[1,"条件","周三出差"],[1,"偏好","周末"],[2,"纠正需求","周末改下周一"]]);
  assert.deepEqual(brain.progress().positions.map(x=>x.type),["条件","偏好","纠正需求","拒绝"]);
});
test("不能只取前半句授权丢掉后半句改口",async()=>{
  const {brain,inputs}=setup({marks:[["授权","让专员发介绍"]],action:"end"},
    {marks:[["撤回","发送介绍"]],action:"end"});
  await brain.decide("让专员发介绍，算了不用发了。");
  assert.equal(inputs.length,2);
  assert.deepEqual(brain.progress().positions.map(r=>r.type),["撤回"]);
});
test("后续分句已逐项记录原话时，一次保留有限授权与限制，缺一句仍拦截",async()=>{
  for (const exact of [true,false]) {
    const marks=[["授权","安排寄出样书"],["拒绝","别发广告"],["条件",exact?"限周末收件":"周末"]];
    const {brain,inputs}=setup({marks,action:"end"},{action:"reply",text:"可以再确认一下时间吗？"});
    await brain.decide("安排寄出样书，别发广告，限周末收件。");
    assert.equal(inputs.length,exact?1:2);
    assert.deepEqual(brain.progress().positions?.map(r=>r.type),exact?["授权","拒绝","条件"]:undefined);
  }
});
test("正式半句后补完仍能关联已播征询，出现提醒或前半段重叠就不自动绑定",async()=>{
  for(const mode of ["完整","重叠","提醒"]){
    const {brain,inputs}=setup({text:"愿意让专员发班次表吗？",ask:"专员发班次表"},
      {action:"fragment"}, {action:"end",marks:[["答允"]]}, {text:"需要我再说一遍吗？"});
    const q=await brain.decide("我想知道时间。");
    brain.played(q.text,"done","reply");
    await brain.decide("我想一下那个……",{overlap:mode==="重叠"});
    if (mode==="提醒") brain.played("能听到吗？","done","reminder");
    await brain.decide("可以。");
    if(mode==="完整") {
      const [p]=brain.progress().positions;
      assert.equal(p.type,"授权");
      assert.equal(p.source,"我想一下那个……，可以。");
      assert.equal(p.question,q.text);
      assert.equal(inputs[2].续说.前段数,1);
    } else {
      assert.equal(inputs[2].已播征询,undefined);
      assert.equal(brain.progress().positions,undefined);
    }
  }
});
test("只附和、选择偏好或未听到的范围不能自动登记为授权",async()=>{
  for(const [text,ask,reply] of [
    ["可以让值班员联系您吗？","值班员联系您","嗯。"],
    ["您更习惯电话还是微信？","加微信","都行。"],
    ["您希望顾问不要打电话吗？","顾问打电话","是。"]
  ]){
    const {brain}=setup({text,ask},{action:"end",marks:["答允"]},{text:"刚才您说什么？"});
    const a=await brain.decide("请接着说。");
    brain.played(a.text,"done","reply");
    await brain.decide(reply);
    assert.ok(!brain.progress().positions?.some(p=>p.type==="授权"));
  }
});
test("独立记录的后续限制允许省略连接字，授权片段仍须从边界摘录",async()=>{
  const {brain}=setup({action:"end",marks:[["授权","可以发活动资料"],["拒绝","不要替我报名"]]});
  await brain.decide("可以发活动资料，但不要替我报名。");
  assert.deepEqual(brain.progress().positions.map(p=>p.type),["授权","拒绝"]);
});
test("客户请求帮忙而未授权某种手段，允许征求意愿，拒绝范围继续保留",async()=>{
  const q={text:"可以让工作人员发邮件给您吗？",ask:"工作人员发邮件给您",pending:"是否允许邮件",
    marks:[["拒绝","短信"],["授权","想先看班次表"]]};
  const {brain,inputs}=setup(q,{action:"end",marks:[["答允"]]});
  const a=await brain.decide("别发短信，我是想先看班次表。");
  assert.equal(a.text,q.text);
  assert.equal(inputs.length,1);
  assert.deepEqual(brain.progress().positions.map(x=>x.type),["拒绝"]);
  brain.played(a.text,"done","reply");
  await brain.decide("可以的。");
  assert.equal(brain.progress().positions.at(-1).subject,q.ask);
  assert.equal(brain.progress().positions.at(-1).type,"授权");
});
test("许可摘录不可靠时不能放行结束、虚构事项或遗失后面的撤回",async()=>{
  const q={text:"可以让教务发邮件吗？",ask:"教务发邮件",pending:"确认许可",marks:[["授权","想要排期"]]};
  for (const [first,sentence] of [[{...q,action:"end"},"我想要排期"],[q,"明天有空吗？"],[q,"我想要排期，先别发。"]]){
    const {brain,inputs}=setup(first,{action:"end"});
    await brain.decide(sentence);
    assert.equal(inputs.length,2);
    assert.equal(brain.progress().positions,undefined);
  }
});
test("无前问的短答跟着反问，不凭单独两字确立拒绝，旧态度不再挂到新片段",async()=>{
  const {brain}=setup({text:"我可以再讲一遍。",marks:[["拒绝","不行"]]},
    {action:"end",marks:[["拒绝","不参加活动"]]},{action:"end",marks:[["拒绝","不参加活动"]]});
  await brain.decide("不行。你问的是什么？");
  assert.equal(brain.progress().positions,undefined);
  await brain.decide("这次不参加活动。");
  await brain.decide("那个声儿。");
  assert.deepEqual(brain.progress().positions.map(r=>r.turn),[2]);
});
test("同一轮尚在征询操作许可，原话引得再完整也不代表客户已允许该操作",async()=>{
  const q={text:"可以让馆员发邮件确认领取方式吗？",ask:"馆员发邮件确认领取方式",pending:"是否允许联系"};
  for (const quote of ["想要一份电子书单","我就是想要一份电子书单"]){
    const {brain,inputs}=setup({...q,marks:[["授权",quote],["拒绝","来电"]]},{action:"end",marks:[["答允"]]});
    const a=await brain.decide("不要来电，我就是想要一份电子书单。");
    assert.equal(a.text,q.text);
    assert.equal(inputs.length,1);
    assert.ok(!brain.progress().positions.some(m=>m.type==="授权"));
    assert.ok(brain.progress().positions.some(m=>m.type==="拒绝"));
    brain.played(a.text,"done","reply");
    await brain.decide("可以的。");
    assert.equal(brain.progress().positions.at(-1).subject,q.ask);
  }
});
