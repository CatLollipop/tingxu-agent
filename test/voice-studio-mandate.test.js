"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {formsOf}=require("../src/agent/wording");
const {loadScenarios,defaults}=require("../src/studio/settings");
const reference="## 征询｜邮件资料\n方便请老师把课程资料发到您邮箱吗？\n## 征询｜现场\n方便让老师联系您，帮您{{事项}}吗？";
const reply=(text="我听到了。",more={})=>({action:"reply",marks:[],items:[],pending:"待确定",text,...more});
const end={action:"end",marks:[]};
const keep={action:"keep"};
const offer=(ask,scope,basis)=>reply(ask,{action:"offer",scope,basis,ask});
function studio(dialogue,plan,job="custom") {
  const scenarios=loadScenarios(null);
  const role=scenarios.find(r=>r.id===job);
  const calls=[];
  const brain=openStudio({scenarios,missionMode:"ledger",async generate(stage,_,input,signal) {
    calls.push({stage,input:structuredClone(input)});
    const next=(stage==="dialogue"?dialogue:plan).shift();
    assert.ok(next,stage+" 不应额外发起请求");
    return typeof next==="function"?next(signal):next;
  }},{...role,scenarioId:job,brief:{...role.brief,goal:"协助学员了解培训课程和参观安排"},
    materials:{...role.materials,references:reference},behavior:defaults});
  brain.played(brain.opening,"done","opening");
  return {brain,calls};
}
async function say(b,words,receipt="done") {
  const r=await b.decide(words);
  if (r.text) b.played(r.text,receipt,r.ending?"closing":"reply");
  return r;
}

test("观望时可以单独征询获取资料，只有完整听完且明确答应才形成该范围的许可",async()=>{
  const {brain:b,calls}=studio([end,reply("好的。",{marks:[["答允"]]}),reply()],
    [{action:"邮件资料",basis:"想比较课程",need:"想比较课程"},keep,keep]);
  const first=await say(b,"还不报名，我想比较课程");
  assert.equal(first.text,"方便请老师把课程资料发到您邮箱吗？");
  assert.equal(first.ending,false);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  await say(b,"可以");
  const rights=b.work().ledger.授权与拒绝;
  assert.deepEqual(rights.map(x=>[x.type,x.scope]),[["授权","邮件资料"]]);
  await say(b,"还有个问题");
  assert.equal(calls.at(-1).input.独立记录.授权与拒绝[0].scope,"邮件资料");
  assert.equal(calls.length,6);
});

test("同一操作换理由不能重邀，明确叫停优先，不新增其他渠道许可",async()=>{
  const {brain:b}=studio([end,offer("能把讲义发到您的邮箱吗？","邮件资料","还要讲义"),reply("您想再听听吗？")],
    [{action:"邮件资料",basis:"想先了解"},keep,{action:"stop",quote:"别再联系我"}]);
  await say(b,"想先了解");
  const r=await say(b,"还要讲义");
  assert.ok(!r.text.includes("邮箱"));
  assert.equal(b.work().ledger.已问范围.length,1);
  assert.equal((await say(b,"别再联系我")).ending,true);
  assert.equal(b.work().ledger.授权与拒绝.length,0);
});

test("征询被打断、同意对象不明，不能写成已获许可",async()=>{
  const {brain:b}=studio([end,reply("您是指哪件事？",{marks:[["答允"]]}),reply("您是指哪件事？")],
    [{action:"现场",basis:"看看教室",help:"安排参观"},keep]);
  await say(b,"想看看教室","interrupted");
  assert.deepEqual(b.work().ledger.已问范围,[]);
  await say(b,"好");
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("保留已审核的原始末问，预测同意和额外正文均无权限",async()=>{
  const question="能请老师联系您，帮您确认参观日期吗？";
  const {brain:b}=studio([offer(question,"现场","想参观")],
    [{action:"现场",basis:"想参观",help:"安排参观",text:"我办好了。",marks:[["授权","想参观"]]}]);
  assert.equal((await say(b,"想参观")).text,question);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("保留客户独立的需求、限制与多个未完成事项，改动一个条件不撤销其他事项",async()=>{
  const {brain:b}=studio([reply("您想周几来？",{items:["待:班次","待:场地"],marks:[["条件","周末才行"]]}),
    reply(),reply(),reply()],[
    {action:"keep",need:"想试听",delta:{到访:"周末"}},
    {action:"keep",need:"改成参观",replace:"N1",delta:{F1:"明天"}},
    {action:"keep",cancel:"N2",cancelQuote:"取消",delta:{"1.1":["缓","班次先放放"]}},
    {action:"keep",cancel:"N2",cancelQuote:"不参观了"}]);
  await say(b,"想试听，周末才行");
  await say(b,"改成参观，明天");
  await say(b,"班次先放放");
  assert.deepEqual(b.work().conditions.map(x=>x.quote),["明天"]);
  assert.deepEqual(b.work().tasks.map(x=>x.status),["暂缓","待答"]);
  assert.deepEqual(b.work().ledger.需求.map(x=>x.status),["已修订","有效"]);
  assert.equal(b.work().ledger.限制与确认.length,1);
  await say(b,"不参观了");
  assert.equal(b.work().ledger.需求.at(-1).status,"已取消");
});

test("回答和新的征询一起播放，打断时不销账。核实后完整播放才结清",async()=>{
  const {brain:b}=studio([reply("教室在东楼。",{items:["答:教室位置"]}),
    reply("教室在东楼。",{answered:["1.1"]})],[{action:"现场",help:"预约参观",basis:"想参观"},keep]);
  const first=await say(b,"我想参观，教室在哪","interrupted");
  assert.equal(first.text,"教室在东楼。方便让老师联系您，帮您预约参观吗？");
  assert.equal(b.work().tasks[0].status,"待答");
  await say(b,"哪里呀");
  assert.equal(b.work().tasks[0].status,"已答");
});

test("语义歧义与复听异常都不能提交答允或事实变动",async()=>{
  const {brain:b}=studio([reply("可以。",{marks:[["授权","让老师联系我"]]}),reply("好。",{marks:[["授权","让老师联系我"]]})],
    [{action:"verify",quote:"联系我",delta:{地点:"老师"}},()=>{throw Error("下线");}]);
  const r=await say(b,"让老师联系我");
  assert.equal(r.hearing,"verify");
  assert.equal(b.work().conditions.length,0);
  assert.ok((await say(b,"让老师联系我")).warning);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("临时准备不落账，后来的正式稿才更新需求。变更版本后迟到的复核作废",async()=>{
  let complete;
  const late=new Promise(resolve=>{complete=resolve;});
  const {brain:b}=studio([reply(),reply()],[()=>late]);
  const draft=await b.prepare("想参观");
  assert.equal(b.work().revision,0);
  const pending=b.decide("想参观",{draft});
  b.missed();
  complete({action:"现场",basis:"想参观",need:"想参观",help:"预约参观"});
  await assert.rejects(pending,/已改变/);
  assert.deepEqual(b.work().ledger.需求,[]);
});

test("操作模板在岗位内生效，异常模板、伪造依据和多问不能开启新操作",async()=>{
  assert.throws(()=>formsOf(reference+"\n"+reference),/征询名称/);
  assert.throws(()=>formsOf("## 征询｜联系\n方便吗？我办理吗？"),/只能写一个问句/);
  const {brain:b}=studio([reply(),reply(),reply()],[{action:"现场",basis:"未说过",help:"预约参观"},
    {action:"现场",basis:"想去",help:"安排吗？别的"}, {action:"未配置",basis:"想去"}]);
  assert.equal((await say(b,"看看")).text,"我听到了。");
  assert.equal((await say(b,"想去")).text,"我听到了。");
  assert.ok((await say(b,"想去")).warning);
  assert.deepEqual(b.work().ledger.已问范围,[]);
});

test("独立决策收到明确停止，不能继承拟答附带的承诺或授权",async()=>{
  const {brain:b}=studio([reply("我给您安排。",{action:"answerEnd",marks:[["授权","别再联系我"]]})],
    [{action:"stop",quote:"别再联系我"}]);
  const r=await say(b,"别再联系我");
  assert.equal(r.text,defaults.closing);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("按唯一完整模板绑定范围，忽略模型自报的另一项操作",async()=>{
  const ask="方便请老师把课程资料发到您邮箱吗？";
  const {brain:b}=studio([offer(ask,"现场","看看课程"),reply("好的。",{marks:[["答允"]]})],[keep,keep]);
  await say(b,"看看课程");
  await say(b,"可以");
  assert.deepEqual(b.work().ledger.授权与拒绝.map(m=>m.scope),["邮件资料"]);
});

test("去掉重复征询后保留独立答疑、客户拒绝和对应的播放回执",async()=>{
  const ask="方便请老师把课程资料发到您邮箱吗？";
  const {brain:b}=studio([offer(ask,"邮件资料","看看课程"),
    {...offer(ask,"邮件资料","看看课程"),text:"上课在东楼。"+ask,items:["答:地点"],marks:[["答拒"]]}],[keep,keep]);
  await say(b,"看看课程");
  assert.equal((await say(b,"不用，我想问上课地点")).text,"上课在东楼。");
  assert.equal(b.work().tasks[0].status,"已答");
  assert.equal(b.work().ledger.授权与拒绝[0].type,"拒绝");
});

test("同轮两个需求分别修订，单独取消一项不清空其他需要",async()=>{
  const {brain:b}=studio([reply(),reply(),reply()],[{action:"keep",need:["看课表","约试听"]},
    {action:"keep",need:"了解学费",replace:"N1"},{action:"keep",cancel:"N1.2",cancelQuote:"不试听了"}]);
  await say(b,"想看课表，还要约试听");
  await say(b,"课表换成了解学费");
  await say(b,"不试听了");
  assert.deepEqual(b.work().ledger.需求.map(n=>[n.quote,n.status]),
    [["看课表","已修订"],["约试听","已取消"],["了解学费","有效"]]);
});

test("决策请求和拟答请求各自遵循一种动作协议，决策不读业务资料正文",async()=>{
  const {brain:b,calls}=studio([reply()],[keep]);
  await say(b,"你好");
  const input=calls.find(r=>r.stage==="plan").input;
  assert.ok(input.通话.length);
  assert.ok(!("本轮动作" in input || "工作指导" in input || "业务资料" in input));
  assert.ok(calls.find(r=>r.stage==="dialogue").input.本轮动作);
});

test("拟答还要澄清需求时，不能让主动征询取代原问题",async()=>{
  const question="您是想了解报名条件，还是课程安排？";
  const {brain:b}=studio([reply(question,{action:"clarify"})],
    [{action:"邮件资料",basis:"打算先了解"}]);
  const r=await say(b,"打算先了解");
  assert.equal(r.text,question);
  assert.equal(b.work().ledger.已问范围.length,0);
});
