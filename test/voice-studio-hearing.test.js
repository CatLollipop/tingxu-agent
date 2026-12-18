"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {studioSession}=require("../src/session/studio-session");
const {hearingDifference,secondWaitMs}=require("../src/session/voice-input");
const {openSecondAsr}=require("../src/services/second-asr");
const {defaults,loadScenarios}=require("../src/studio/settings");
const {openStudio}=require("../src/agent/decision");

function studio(t,decode) {
  const events=[],packets=[],decisions=[];
  let finish;
  const brain={opening:"要继续借阅吗？",behavior:defaults,played(){},progress(){return {};},
    async decide(text,input){decisions.push({text,...input,review:await input.hearing});return {text:"收到了。"};}};
  const session=studioSession({
    openStudio:()=>brain,meter:{estimatedYuan:()=>0},secondAsr:{decode},
    listen(){
      return {result:new Promise(resolve=>{finish=resolve;}),stop(){},cancel(){},write(v){packets.push(Buffer.from(v));}};
    },
    async speak(text,signal,emit){emit(Buffer.alloc(8));}
  },event=>events.push(event));
  t.after(session.close);
  function send(type,args){session.receive({inputId:1,type,...args});}
  return {decisions,events,packets,finish:v=>finish(v),send,
    async start(){
      send("dial",{});
      await flush();
      const {id}=events.find(e=>e.type==="audio");
      send("play",{id});send("done",{id});send("start");
      const part=Buffer.from([1,2,3,4]);
      session.receive(part);part.fill(5);session.receive(part);
      send("stop");
      await flush();
    }};
}

test("复听可早到，未取得正式终稿不能出声，同一帧只归本段且不能把复听写成客户原话",async t=>{
  let pcm;
  const x=studio(t,async data=>{pcm=data;return {status:"ok",text:"不续借"};});
  await x.start();
  assert.deepEqual(pcm,Buffer.concat(x.packets));
  assert.equal(pcm.length,8);
  assert.equal(x.decisions.length,0);
  x.finish("续借。");await flush();
  assert.equal(x.decisions.length,1);
  assert.equal(x.decisions[0].text,"续借。");
  assert.deepEqual(x.decisions[0].review.differences,[{正式片段:"续借。",复听片段:"不续借"}]);
  assert.equal(x.events.find(e=>e.type==="customer").text,"续借。");
});

test("复听不能替补空白终稿，挂断时也不能继续提交",async t=>{
  for (const hang of [false,true]) {
    const x=studio(t,()=>({status:"ok",text:"同意续借"}));
    await x.start();
    if (hang) x.send("hangup");
    x.finish(hang?"可以。":"");await flush();
    assert.deepEqual(x.decisions,[]);
  }
});

test("复听迟到或进程异常仅提示一次，正式决策不回写、不重放",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let done;
  for (const mode of ["late","offline"]) {
    const x=studio(t,()=>{if(mode==="offline")throw Error();return new Promise(resolve=>{done=resolve;});});
    await x.start();
    x.finish("要。");await flush();
    if (mode==="late") {
      assert.equal(x.decisions.length,0);
      t.mock.timers.tick(secondWaitMs+1);await flush();
      done({status:"ok",text:"不要"});await flush();
    }
    assert.deepEqual(x.events.filter(e=>e.type==="warning").map(e=>e.reason),[mode]);
    assert.equal(x.decisions.length,1);
    assert.deepEqual(x.decisions[0].revisions,[]);
  }
});

test("忽略标点排版，保留数字边界、单位、否定、补充条件，拒绝空白和控制字符",()=>{
  assert.equal(hearingDifference("寄存，三天。","寄存三天"),undefined);
  assert.equal(hearingDifference("好","<好>"),undefined);
  assert.equal(hearingDifference("好"," "),undefined);
  for(const [a,b]of [["1.5天","15天"],["11 22","1122"],["2天","2周"],["寄存","不寄存"],["可以","可以，限周末"]])
    assert.deepEqual(hearingDifference(a,b),{正式片段:a,复听片段:b});
});

test("复听服务缺少依赖时明确启动失败，不在后台遗留子进程",async()=>{
  const child=openSecondAsr({model:__dirname,python:__filename+".missing"});
  await assert.rejects(child.ready,/复听进程未就绪/u);
  assert.equal((await child.decode(Buffer.alloc(2))).status,"offline");
  child.close();
});

function decision(...results) {
  const plans={};
  const inputs=[],scenarios=loadScenarios(null);
  const role=scenarios.find(s=>s.id==="custom");
  const brain=openStudio({scenarios,async generate(stage,system,data){
    if (stage==="hearing") return plans.review;
    inputs.push(structuredClone(data));
    assert.ok(results.length);
    return {progress:"核实需求",pending:"客户答复",...results.shift()};
  }},{...role,scenarioId:role.id,brief:{opening:"想了解哪门课？",goal:"按客户意愿协助选课"},behavior:defaults});
  brain.played(brain.opening,"done","opening");
  return {brain,inputs,listen(text,second,action,answer){
    plans.review={action,quote:text,text:answer};
    return {hearing:Promise.resolve({available:true,differences:[hearingDifference(text,second)]})};
  }};
}
test("两种听法都支持同一帮助，保留征询和未完事项，不因漏报标签重复生成",async()=>{
  const ask="方便请老师联系您，一起核对班次和学费吗？";
  const {brain,inputs,listen}=decision({action:"reply",text:"您在哪个校区呢？",items:["待:学费","待:班次"]},
    {action:"offer",text:ask,ask,basis:"我想报晚班",items:[],sources:[]});
  brain.played((await brain.decide("晚班时间和学费呢？")).text,"done","reply");
  const text="我想报晚班，北区。";
  const out=await brain.decide(text,listen(text,"嗯我想报晚班北区","keep"));
  assert.equal(out.text,ask);assert.equal(inputs.length,2);
  assert.equal(out.needsAnswer,true);
  assert.equal(brain.progress().positions,undefined);
  assert.deepEqual(brain.tasks().map(x=>x.status),["待答","待答"]);
});

test("否定冲突撤销旧预测，不用复听授权或撤掉待办，疑义只核实一次",async()=>{
  const line="请老师联系我。";
  const {brain,inputs,listen}=decision({action:"reply",text:"请问具体是哪一类？",items:["待:时间"]},
    {action:"end",marks:[["授权","请老师联系我"]],withdrawn:["1.1"]});
  brain.played((await brain.decide("上课时间呢？")).text,"done","reply");
  const draft=await brain.prepare(line);
  const r=await brain.decide(line,{draft,...listen(line,"别请老师联系我","verify","您希望怎么处理这件事呢？")});
  assert.equal(r.prepared,false);assert.equal(r.ending,false);
  assert.equal(inputs.length,2);
  assert.equal(brain.progress().positions,undefined);
  assert.equal(brain.tasks()[0].status,"待答");
});

test("明确停止不能捆绑邀约，另有追问可简答后结束",async()=>{
  const line="不用联系了，学费能退吗？";
  const {brain,listen}=decision({action:"offer",basis:"学费",text:"让老师联系您详聊吗？"});
  const r=await brain.decide(line,listen(line,"不要联系学费能退吗","status","已经办好了，工作人员稍后联系您。"));
  assert.equal(r.ending,true);
  assert.equal(r.text,"我这里没法核实这件事是否已经办好。"+defaults.closing);
  assert.equal(brain.progress().positions,undefined);
});

test("拒绝后独立答疑不恢复旧意向，另提明确要求后可就新事征询",async()=>{
  const ask="请老师联系您核对转班条件好吗？";
  const {brain,inputs}=decision({action:"reply",text:"您想了解哪些课程？"},
    {action:"end"},{action:"reply",text:"这里暂时没有公开课的安排。"},
    {action:"offer",text:"需要老师联系您报名吗？",basis:"我要报名"},
    {action:"reply",text:"先不继续了。"},
    {action:"offer",text:ask,ask,basis:"转班"});
  for(const s of ["我要报名。","先不办了。","公开课呢？","嗯。","我想转班。"]){
    const r=await brain.decide(s);
    brain.played(r.text,r.ending?"interrupted":"done",r.ending?"closing":"reply");
  }
  assert.equal(inputs[3].历史收口边界,2);
  assert.match(inputs[4].重拟要求,/征询缺乏客户原话/);
  assert.equal(inputs.length,6);
});

test("只拒绝一个时间但仍在协商，复听只阻止误挂，不能改写正确的征询",async()=>{
  const line="上午有事，换到下午行吗？";
  const ask="需要老师联系您核对余位吗？";
  for (const action of ["end","offer"]) {
    const {brain,listen}=decision({action,text:ask,ask,basis:"换到下午"});
    const out=await brain.decide(line,listen(line,"上午有试换下午","active","您说的是哪天的下午呢？"));
    assert.equal(out.ending,false);
    assert.equal(out.text,action==="end"?"那您希望接下来怎么安排呢？":ask);
    assert.equal(brain.progress().positions,undefined);
  }
});

test("正式稿未出现的依据或不受支持的数字不能从复听进入播报或许可",async()=>{
  for(const review of [{action:"stop",quote:"没兴趣"},{action:"verify",quote:"愿意",text:"下午3点行吗？"}]){
    const scenarios=loadScenarios(null),role=scenarios.find(s=>s.id==="custom");
    const brain=openStudio({scenarios,async generate(stage){
      if(stage==="hearing")return review;
      return {action:"end",marks:[["授权","我愿意提交"]]};
    }},{...role,scenarioId:role.id,brief:{opening:"想了解什么？",goal:"按需帮助"},behavior:defaults});
    const r=await brain.decide("我愿意提交",{hearing:Promise.resolve({available:true,differences:[{正式片段:"我愿意提交",复听片段:"不提交"}]})});
    if (review.action==="stop") {
      assert.ok(r.warning);
      assert.equal(r.text,defaults.closing);
    } else {
      assert.equal(r.hearing,"verify");
      assert.doesNotMatch(r.text,/下午|3/);
    }
    assert.equal(brain.progress().positions,undefined);
  }
});

test("普通叙述同义不加核查请求，没有主路终稿不启动复核",async()=>{
  const {inspectHearing}=require("../src/agent/hearing");
  const services={generate:()=>assert.fail("不应启动复核")};
  assert.equal(await inspectHearing(services,{通话:[],客户本句:"想了解课程"},Promise.resolve({available:true})),undefined);
  assert.equal(await inspectHearing(services,{通话:[]},Promise.resolve({available:false})),undefined);
});

test("原答在复听前即可准备，但客户续说撤销后，迟到的复听和授权都不提交",async()=>{
  const scenarios=loadScenarios(null),role=scenarios.find(s=>s.id==="custom");
  const stages=[];
  const controller=new AbortController();
  const brain=openStudio({scenarios,async generate(stage){
    stages.push(stage);
    if(stage==="hearing")return {action:"keep"};
    return {action:"end",marks:[["授权","我同意续借"]]};
  }},{...role,scenarioId:role.id,brief:{opening:"要继续借阅吗？",goal:"按需帮助"},behavior:defaults});
  let resolve;
  const hearing=new Promise(done=>{resolve=done;});
  const decision=brain.decide("我同意续借",{hearing,signal:controller.signal});
  await flush();
  assert.deepEqual(stages,["dialogue"]);
  assert.equal(brain.progress().positions,undefined);
  controller.abort();
  resolve({available:true,differences:[{正式片段:"我同意续借",复听片段:"不同意续借"}]});
  await assert.rejects(decision,{name:"AbortError"});
  assert.deepEqual(stages,["dialogue"]);
  assert.equal(brain.progress().positions,undefined);
});

test("复听阻止继续推进时，不能提交旧提议、预测授权或把旧答计成已播",async()=>{
  const {brain,listen}=decision({action:"reply",text:"我再帮您确认一下。",items:["待:手续费"]},
    {action:"offer",basis:"需要帮忙",text:"方便让老师联系您吗？",ask:"方便让老师联系您吗？",answered:["1.1"],marks:[["授权","需要帮忙"]]});
  brain.played((await brain.decide("手续费呢？")).text,"done","reply");
  const s="需要帮忙。";
  const out=await brain.decide(s,listen(s,"不需要帮忙","stop"));
  assert.equal(out.text,defaults.closing);
  assert.equal(out.ending,true);
  assert.equal(out.needsAnswer,undefined);
  assert.equal(brain.progress().positions,undefined);
  brain.played(out.text,"done","closing");
  assert.equal(brain.tasks()[0].status,"待答");
});

test("复听只选动作，附带的擅自联络承诺和任意正文不能混入结束语",async()=>{
  for (const [action,prefix] of [["stop",""],["apology","抱歉，打扰您了。"],["status","我这里没法核实这件事是否已经办好。"]]) {
    const {brain,listen}=decision({action:"reply",text:"您还需要核对什么吗？"});
    const line="先到这儿吧。";
    const r=await brain.decide(line,listen(line,"先到这",action,"好的，已经办理，稍后会有人联系您。"));
    assert.equal(r.text,prefix+defaults.closing);
    assert.equal(r.ending,true);assert.equal(brain.progress().positions,undefined);
  }
});

test("辅助核对失败时原有交流可继续，不能登记授权、提出邀约或结清事项",()=>{
  const {applyHearing}=require("../src/agent/hearing");
  const original={action:"reply",text:"您刚才想了解的是哪个课程？",answered:["1.1"],withdrawn:["1.2"]};
  for (const patch of [{},{move:"offer"},{ask:"提交申请"},{needsReview:true},{marks:[["授权","请代办"]]}]) {
    const r=applyHearing({...original,...patch},{action:"error"},"再见。");
    assert.ok(r.warning);
    assert.equal(r.text===original.text,!Object.keys(patch).length);
    for(const k of ["marks","ask","answered","withdrawn"])assert.equal(r[k],undefined);
  }
});
