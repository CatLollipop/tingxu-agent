"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {openStudio}=require("../src/agent/decision");
const {missionMode}=require("../src/agent/mission");
const {providers}=require("../src/services/providers");
const {loadScenarios,defaults}=require("../src/studio/settings");

const first="我需要无障碍通道，家里有人用轮椅。";
const next="改了，我自己去。";
const request={action:"clarify",items:["待:无障碍出入口"],text:"您打算从哪个入口进来？",
  aim:["障碍","家里有人用轮椅","确认无障碍通道"],progress:"咨询通道",pending:"入口"};
const change={action:"reply",text:"明白，您自己来。",marks:[["纠正需求","陪同→自己去"]],withdrawn:["1.1"]};
const advice={condition:"仍需要帮助",next:"优先核实入口",marks:[["授权","虚假授权"]],answered:["1.1"]};

function setup(mode,plans=[request,change]) {
  const scenarios=loadScenarios(null);
  const role=scenarios.find(r=>r.id==="custom");
  const calls=[];
  let resolve;
  const background=new Promise(done=>{resolve=done;});
  const brain=openStudio({scenarios,missionMode:mode,async generate(stage,_,input,signal,grammar,system,options) {
    calls.push({stage,input:structuredClone(input),signal,system,options});
    // 不同轮次的请求必须独立，不能把旧响应作为新请求的返回值。
    if (stage==="strategy") return calls.filter(c=>c.stage==="strategy").length===1?background:{};
    assert.ok(plans.length,"不应增加快答调用");
    return plans.shift();
  }},{...role,scenarioId:role.id,brief:{...role.brief,goal:"为访客说明场馆路线"},
    materials:{...role.materials,knowledge:"仅快答可见的长资料"},behavior:defaults});
  brain.played(brain.opening,"done","opening");
  return {brain,calls,resolve,fast:()=>calls.filter(c=>c.stage==="dialogue"),deep:()=>calls.filter(c=>c.stage==="strategy")};
}

test("未配置时保留原快答，未知模式不静默切换。单模型只在正式提交后带入有依据的需求",async()=>{
  assert.equal(missionMode(),"baseline");
  assert.throws(()=>missionMode("other"),/未知/u);
  for(const mode of [undefined,"guided"]){
    const p=setup(mode),b=p.brain;
    const draft=await b.prepare(first);
    assert.equal(b.tasks().length,0);
    const r=await b.decide(first,{draft});
    b.played(r.text,"done","reply");
    await b.decide(next);
    assert.equal(p.calls.length,2);
    assert.equal(p.fast()[1].input.上次需求判断?.依据,mode?"家里有人用轮椅":undefined);
    assert.equal(p.fast()[1].system.includes("aim"),!!mode);
    assert.deepEqual(b.tasks().map(x=>x.status),["撤销"]);
  }
});

test("规划只读实际发言，不能产生授权或核销客户诉求。只在下一轮用已就绪的条件建议",async()=>{
  const p=setup("planned"),b=p.brain;
  const draft=await b.prepare(first);
  assert.equal(p.deep().length,0);
  const r=await b.decide(first,{draft});
  const [plan]=p.deep();
  assert.ok(plan.options.deepPlanning);
  assert.equal(plan.input.通话.at(-1)[1],first);
  assert.doesNotMatch(JSON.stringify(plan.input),/哪个入口|仅快答可见/u);
  b.played(r.text,"done","reply");
  p.resolve(advice);await flush();
  assert.equal(b.progress().positions,undefined);
  assert.equal(b.tasks()[0].status,"待答");
  await b.decide(next);
  assert.deepEqual(p.fast()[1].input.上轮条件建议,{来源轮:1,适用条件:advice.condition,可选方向:advice.next});
  assert.equal(p.fast()[1].input.已播征询,undefined);
  assert.equal(b.progress().positions[0].type,"纠正需求");
  b.cancelStrategy();
});

test("下一句不等慢规划，改口、打断、漏声、未播和挂断都隔离迟到结果",async()=>{
  for(const event of ["change","cut","miss","skip","close"]){
    const p=setup("planned",[request,change,{action:"end"}]),b=p.brain;
    const r=await b.decide(first);
    const [old]=p.deep();
    if (event==="change") await b.decide(next,{overlap:true});
    if (event==="cut") b.played(r.text,"interrupted","reply");
    if (event==="miss") b.missed();
    if (event==="skip") b.unplayed(r.text);
    if (event==="close") b.cancelStrategy();
    assert.equal(old.signal.aborted,true,event);
    p.resolve(advice);await flush();
    if (event!=="close") {
      await b.decide(event==="change"?"不用了。":next);
      assert.ok(p.fast().every(c=>!c.input.上轮条件建议));
    }
    b.cancelStrategy();
  }
});

test("不能把模型臆造的依据当事实。征询、收口、等待不追加深度请求",async()=>{
  for(const proposal of [
    {...request,items:[],aim:["障碍","不存在的引文","待定"]},
    {...request,action:"offer",ask:"需要联系您吗？",text:"需要联系您吗？"},
    {...request,action:"end"},{...request,action:"wait",waitQuote:"稍等"},{...request,action:"fragment"}
  ]){
    const p=setup("planned",[proposal,{action:"end"}]);
    await p.brain.decide("稍等，"+first);
    await p.brain.decide("不用再说了。");
    assert.equal(p.calls.length,2);
    assert.notEqual(p.fast()[1].input.上次需求判断?.依据,"不存在的引文");
  }
});

test("同一接入的规划请求开启思考，快答保持关闭，观察页不回传推理内容",async t=>{
  const events=[],bodies=[];
  t.mock.method(globalThis,"fetch",async(_,options)=>{
    bodies.push(JSON.parse(options.body));
    return {ok:true,status:200,async json(){return {choices:[{finish_reason:"stop",message:{reasoning_content:"不应显示",content:"{}"}}]};}};
  });
  const s=providers({deepseek:{provider:"deepseek",model:"同一模型",url:"https://test.invalid",key:"unused"},minimax:{}},{record(){}}).withTrace(e=>events.push(e));
  for(const stage of ["strategy","dialogue"]) await s.generate(stage,"",{},undefined,null,"test",{deepPlanning:true});
  assert.deepEqual(bodies.map(x=>[x.model,x.thinking.type]),[["同一模型","enabled"],["同一模型","disabled"]]);
  assert.doesNotMatch(JSON.stringify(events),/不应显示/u);
});
