"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

function fixture(...replies) {
  const scenarios=loadScenarios(null),seen=[];
  const brain=openStudio({scenarios,async generate(_s,_p,input){
    seen.push(structuredClone(input));
    assert.ok(replies.length,"不应增加调用");
    return {progress:"本轮",pending:"待核实",...replies.shift()};
  }},{...scenarios.find(s=>s.id==="custom"),scenarioId:"custom",behavior:defaults,
    brief:{opening:"您好，这里可安排馆员送书。您还在考虑续借吗？",goal:"确认读者是否希望馆员协助",style:"简洁"}});
  brain.played(brain.opening,"done","opening");
  return {brain,seen};
}
test("客户在受保护开场时起声，晚到的终稿不能消费提前拟好的肯定或绑定许可",async()=>{
  const {brain,seen}=fixture({action:"end",marks:[["答允","安排馆员送书"]]},
    {action:"clarify",text:"您还打算续借吗？"});
  const draft=await brain.prepare("好的。");
  const r=await brain.decide("好的。",{draft,openingOverlap:true});
  assert.equal(r.ending,false);
  assert.equal(seen[1].开场单问,undefined);
  assert.equal(seen[1].本轮动作.允许用答允答拒,false);
  assert.match(seen[1].开场交接,/开场/);
  assert.equal(brain.progress().positions,undefined);
});
test("开场前半句提到的服务不是最后的意愿问题，答允不能借用介绍中的操作",async()=>{
  const {brain}=fixture({action:"reply",text:"需要续借哪一本？",marks:[["答允","安排馆员送书"]]});
  await brain.decide("可以。");
  assert.equal(brain.progress().positions[0].type,"答允");
});
test("拒绝按客户完整原句落账，不需模型另写范围。两次扩大拒绝均不入账，仍按要求结束",async()=>{
  const a=fixture({action:"end",marks:[["拒绝"]]});
  assert.ok((await a.brain.decide("近期不借阅了。")).ending);
  assert.equal(a.seen.length,1);
  assert.equal(a.brain.progress().positions[0].subject,"近期不借阅了。");
  const bad={action:"end",marks:[["拒绝","所有图书服务及将来联络"]]};
  const b=fixture(bad,bad);
  const r=await b.brain.decide("不续了。");
  assert.ok(r.ending && r.warning);
  assert.equal(r.text,defaults.closing);
  assert.equal(b.brain.progress().positions,undefined);
});
test("核实可达性并不授权。前半句提问再宣布办理的冒充征询不能通过",async()=>{
  const valid={action:"offer",text:"可以请馆员给您发送到期提醒吗？",ask:"可以请馆员给您发送到期提醒吗？"};
  for(const bad of [
    {action:"confirm",text:"是这个邮箱吗？稍后会发给您。"},
    {action:"offer",text:"邮箱还能用吗？我让馆员给您发。",ask:"邮箱还能用吗？"},
    {action:"end",marks:[["确认","邮箱能收信"],["授权","邮箱能收信"]]}
  ]){
    const {brain,seen}=fixture(bad,valid);
    const r=await brain.decide("邮箱能收信");
    assert.equal(r.text,valid.text);
    assert.ok(seen[1].重拟要求);
    assert.equal(brain.progress().positions,undefined);
  }
});
test("让话保护信号只来自实际的征询和核实动作，不把重叠肯定当授权",async()=>{
  for (const action of ["offer","confirm","clarify"]) {
    const q="可以由馆员给您讲解吗？";
    const {brain}=fixture({action,text:q,ask:q},{action:"clarify",text:"您想了解哪一点？"});
    const first=await brain.decide("我想借书。");
    assert.equal(!!first.needsAnswer,action!=="clarify");
    brain.played(q,"cut","reply");
    await brain.decide("好。",{overlap:true});
    assert.equal(brain.progress().positions,undefined);
  }
});
test("重复只触发断句复核，不修改客户原话，不把拒绝一项服务当成结束所有对话",async()=>{
  const {brain,seen}=fixture({action:"reply",text:"您想先看看哪一类书？",marks:[["拒绝","不要代办"]]});
  const words="不要代办，不要代办。我先自己挑。";
  const r=await brain.decide(words);
  assert.equal(seen[0].客户本句,words);
  assert.match(seen[0].核对,/转写有重复/);
  assert.equal(r.ending,false);
  assert.deepEqual(brain.progress().positions.map(m=>[m.type,m.subject,m.source]),[["拒绝","不要代办",words]]);
});
test("拒绝后仍提问，留出必要答复再结束，不追加许可",async()=>{
  const {brain}=fixture({action:"answerEnd",text:"我这里没有查到开放时间。",marks:[["拒绝","不续借了"]]});
  const r=await brain.decide("今天不续借了，你们周末还开门吗？");
  assert.equal(r.text,"我这里没有查到开放时间。"+defaults.closing);
  assert.ok(r.ending);
  assert.equal(brain.progress().positions.length,1);
  assert.equal(brain.progress().positions[0].type,"拒绝");
});
