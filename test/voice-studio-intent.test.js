"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults}=require("../src/studio/settings");

const question={action:"reply",text:"可以让教务给您发试听时间吗？",ask:"教务发试听时间",
  progress:"有试听需求",pending:"是否允许发送"};
const choice={action:"reply",text:"您更喜欢用哪种方式接收？",ask:"",
  progress:"等客户选择方式",pending:"选择接收方式",marks:[["答允"]]};
const ending={action:"end",progress:"已确定",pending:"暂无"};
function call(...answers) {
  const scenarios=loadScenarios(null);
  const role=scenarios.find(r=>r.id==="custom");
  const requests=[];
  const brain=openStudio({scenarios,async generate(stage,_,input,signal,g,protocol) {
    requests.push({stage,input:structuredClone(input),protocol});
    assert.ok(answers.length,"模型请求次数超过预期");
    return answers.shift();
  }},{scenarioId:role.id,materials:role.materials,behavior:defaults,
    brief:{opening:"您好，我是青山学堂的课程专员。现在方便吗？",goal:"了解试听需求，征得发送试听时段的同意",style:"像耐心的班主任"}});
  return {brain,requests};
}
test("称谓来自开场，自称和语气分离，未播完的开场不作为客户已听见的问题",async()=>{
  const {brain,requests}=call({action:"reply",text:"我是替青山学堂了解试听需求的 AI。",progress:"身份追问",pending:"试听需求"});
  brain.played(brain.opening,"cut","opening");
  await brain.decide("你是谁？");
  const {input}=requests[0];
  assert.equal(input.工作指导.称谓依据.开场原稿,brain.opening);
  assert.equal(input.工作指导.沟通风格,"像耐心的班主任");
  assert.equal(input.开场单问,undefined);
  assert.equal(input.已播征询,undefined);
  assert.ok(!JSON.stringify(input.通话).includes("课程专员"));
});
test("同一句可以只回答听完的对应问题，选择一种未排斥其他方式，撤销保留证据链",async()=>{
  const {brain,requests}=call({...question,marks:[["答允"]]},choice,
    {action:"reply",text:"发到原来的邮箱吗？",progress:"周末试听",pending:"邮箱是否沿用",marks:[["偏好","邮件"]]},
    {...ending,marks:[["撤回","不发试听时间"],["拒绝","报名"]]});
  brain.played(brain.opening,"done","opening");
  const first=await brain.decide("可以。");
  assert.equal(brain.progress().positions[0].type,"答允");
  brain.played(first.text,"done","reply");
  const second=await brain.decide("可以。");
  assert.equal(requests[1].input.已播征询,question.ask);
  assert.deepEqual(brain.progress().positions[1],{turn:2,subject:question.ask,type:"授权",source:"可以。",question:question.text});
  brain.played(second.text,"done","reply");
  const third=await brain.decide("我上班的时候更习惯邮件。");
  assert.equal(requests[2].input.已播征询,undefined);
  const progress=brain.progress();
  assert.deepEqual(progress.positions.map(x=>x.type),["答允","授权","偏好"]);
  progress.positions[1].type="篡改";
  brain.played(third.text,"done","reply");
  const final=await brain.decide("我改主意了，不发试听时间了，也别替我报名。");
  assert.equal(final.ending,true);
  assert.equal(final.text,defaults.closing);
  assert.equal(requests[3].input.通话.length,7);
  assert.deepEqual(requests[3].input.历史表态.slice(-2),[[2,"授权",question.ask],[3,"偏好","邮件"]]);
  assert.deepEqual(brain.progress().positions.slice(-2).map(x=>x.type),["撤回","拒绝"]);
  assert.doesNotMatch(brain.progress().intent,/授权/);
});
test("只有实际播完的许可提问能获得短答授权，提醒、被打断、重叠或多问不沿用",async()=>{
  for (const scenario of ["打断","重叠","提醒","多问","换句"]) {
    const ask=scenario==="多问"?{...question,text:"现在有空吗？可以发试听时间吗？"}:question;
    const {brain,requests}=call(ask,choice,question);
    const first=await brain.decide("想试听。");
    brain.played(scenario==="换句"?"还在看课程吗？":first.text,scenario==="打断"?"cut":"done","reply");
    if(scenario==="提醒") brain.played("还能听到吗？","done","reminder");
    await brain.decide("可以。",{overlap:scenario==="重叠"});
    assert.equal(requests[1].input.已播征询,undefined,scenario);
    assert.ok(!brain.progress().positions?.some(x=>x.type==="授权"),scenario);
  }
});
test("只在正式终稿提交。客户中途改口，不能把临时稿的许可写入后续",async()=>{
  const {brain,requests}=call({...ending,marks:[["授权","请给我发试听安排"]]},
    {...ending,marks:[["拒绝","发试听安排"]]});
  const draft=await brain.prepare("请给我发试听安排。");
  assert.ok(draft);
  assert.equal(brain.progress().positions,undefined);
  await brain.decide("请给我发试听安排，算了先别发。",{draft});
  assert.equal(requests.length,2);
  assert.deepEqual(brain.progress().positions.map(x=>x.type),["拒绝"]);
});
test("确认客观条件不自动授权，虚构的授权摘录不落入状态",async()=>{
  for(const marks of [[["授权","请代办报名"]],[["授权","对的"]],[["答允"]],["授权"]]) {
    const {brain,requests}=call({...ending,marks},question);
    await brain.decide("对的。");
    assert.equal(requests.length,2);
    assert.ok(requests[1].input.重拟要求);
    assert.equal(brain.progress().positions,undefined);
  }
});
test("插话补充的是上一条客户诉求，把客户原话和未完播的提问分开传递",async()=>{
  const askVenue={action:"reply",text:"您想在哪个区域听课？",progress:"想看上课地点",pending:"区域"};
  const {brain,requests}=call(question,askVenue,question);
  const a=await brain.decide("想试听。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("你们的课在哪儿上？");
  brain.played(b.text,"cut","reply");
  await brain.decide("在市区就好。",{overlap:true});
  const q=requests[2].input;
  assert.deepEqual(q.交接要求.最近客户发言,["想试听。","你们的课在哪儿上？"]);
  assert.equal(q.客户本句,"在市区就好。");
  assert.equal(q.已播征询,undefined);
  assert.ok(!q.历史表态);
});
test("数值无依据时保留当前任务并要求重拟，连续两稿无依据也不播报",async()=>{
  const bad={...question,text:"上次课程需要收费987元。",marks:[["偏好","错误记录"]]};
  const clarify={...question,text:"您指的是哪期课程呢？",ask:"",pending:"核实期次"};
  for(const next of [clarify,bad]){
    const {brain,requests}=call(bad,next);
    const answer=await brain.decide("我记得上次不是这个价。");
    assert.equal(requests.length,2);
    assert.match(requests[1].input.重拟要求,/不再报数/);
    assert.doesNotMatch(answer.text,/987/);
    if(next===bad)assert.ok(answer.warning);
    else assert.equal(answer.text,clarify.text);
    assert.equal(brain.progress().positions,undefined);
  }
});
