"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {openStudio}=require("../src/agent/decision");
const {studioSession}=require("../src/session/studio-session");
const {loadScenarios,defaults}=require("../src/studio/settings");
const {openingPlans}=require("../src/agent/question");
const {studioTrace}=require("../src/services/trace");

const option={answers:["在看","还在看"],text:"您主要在看哪些书？",progress:"仍在阅读",pending:"在看的书",info:"询问书名"};
const regular={action:"reply",text:"您方便具体说一下吗？",info:"进一步了解",pending:"客户补充",progress:"尚未说明"};
const question="上回借的书您还在看吗？";
function setup(t,{options=[option],fn,cache,goal,planningMode,questionFn,traced=false}={}) {
  const scenarios=loadScenarios(null);
  const {id,materials}=scenarios.find(s=>s.id==="custom");
  const dial={scenarioId:id,materials,brief:{opening:question,goal:goal||"了解阅读进度"},behavior:defaults};
  const events=[],requests=[],speech=[];
  let recorder;
  const observer=traced?studioTrace(event=>events.push(event)):null;
  const svc={
    withPromptRequests:observer?.withPromptRequests,withPreview:observer?.withPreview,
    scenarios,questionPlans:true,planningMode,openingPlans:cache,meter:{estimatedYuan:()=>0},
    openStudio:data=>openStudio(svc,data),
    listen(partial){
      const result=new Promise(resolve=>{recorder={partial,resolve};});
      return {stop(){},write(){},cancel(){},result};
    },
    async generate(stage,_,input,signal,g,p,hooks){
      requests.push({stage,input:structuredClone(input),signal,deep:!!hooks?.deepPlanning});
      const finish=observer?.start({stage,method:"POST",url:"https://model.invalid/v1",
        body:JSON.stringify({messages:[{role:"system",content:p},{role:"user",content:JSON.stringify(input)}]})});
      const result=await (stage==="question"?(questionFn?questionFn():{options}):fn?fn(input,hooks):regular);
      finish?.("done",{response:result});
      return result;
    },
    async speak(text,signal,emit){
      speech.push({text,signal});
      emit(Buffer.from([1,0]));emit(Buffer.from([2,0]));
    }
  };
  const session=studioSession(svc,e=>events.push(e));
  t.after(session.close);
  const last=type=>events.findLast(e=>e.type===type);
  const send=(type,fields)=>session.receive({type,inputId:1,...fields});
  const ack=type=>send(type,{id:last("audio").id});
  return {events,requests,speech,send,last,ack,
    async dial(done=true){
      send("dial",dial);
      await flush();assert.equal(requests.length,0);
      ack("play");await flush();
      if (done) ack("done");
    },
    start(remainingMs){send("start",{previewAtPause:true,remainingMs});return recorder;},
    async finish(text){
      send("stop",{prosody:{durationMs:320}});
      recorder.resolve(text);await flush();
    }
  };
}

test("排查按本轮实际采用的请求关联，固定开场、命中的规划、被放弃的临时稿分别记证据",async t=>{
  const cache=openingPlans();
  const x=setup(t,{traced:true,cache,planningMode:"exact"});
  await x.dial();
  const opening=x.last("audio");
  assert.deepEqual(opening.reason,{requestIds:[],origin:"configured",source:{label:"开场白",text:opening.text,field:"opening"}});
  x.send("text",{text:"在看。"});await flush();
  assert.equal(x.last("audio").text,option.text);
  assert.deepEqual(x.last("audio").reason.requestIds,[1]);
  assert.equal(x.last("audio").reason.origin,"question");

  const y=setup(t,{traced:true,cache,planningMode:"exact"});
  await y.dial();
  y.send("text",{text:"在看。"});await flush();
  assert.equal(y.last("audio").reason.cached,true);
  assert.deepEqual(y.last("audio").reason.requestIds,[]);
  assert.equal(y.events.filter(event=>event.type==="llmTrace").length,0);

  const z=setup(t,{traced:true,planningMode:"semantic"});
  await z.dial();
  z.start().partial("在看那一本",true);
  z.send("pause",{prosody:{durationMs:400}});
  await flush();
  await z.finish("我打算明天还书。");
  assert.equal(z.last("audio").reason.origin,"model");
  const starts=z.events.filter(event=>event.type==="llmTrace" && event.phase==="start");
  assert.deepEqual(starts.map(({id,stage,preview})=>[id,stage,preview]),[[1,"question",true],[2,"dialogue",true],[3,"dialogue",false]]);
  assert.deepEqual(z.last("audio").reason.requestIds,[3]);
});

test("四组规划按模式隔离开场缓存，语义换说法只取问句，实际进展由快答给出",async t=>{
  const cache=openingPlans();
  for (const mode of ["exact","deep","semantic","both"]) {
    const deep=mode==="deep" || mode==="both",semantic=mode==="semantic" || mode==="both";
    const x=setup(t,{cache,planningMode:mode,fn:input=>{
      assert.equal(!!input.可选问句,semantic);
      if (!semantic) return regular;
      assert.deepEqual(input.可选问句,[{编号:1,假设短答:option.answers,下一问:option.text}]);
      return {action:"reuse",choice:1,progress:"客户目前仍在读书",pending:"多余的描述",info:"未采纳"};
    }});
    await x.dial();
    assert.equal(x.requests[0].deep,deep);
    x.start().partial("还在读",true);
    x.send("pause",{prosody:{durationMs:320}});
    await flush();
    assert.equal(x.last("state").intent,"尚未确认");
    assert.equal(x.speech.length,1);
    await x.finish("还在读。");
    assert.equal(x.requests.length,2);
    assert.equal(x.requests[1].deep,false);
    assert.equal(x.last("synth").planReady,true);
    assert.equal(x.last("synth").semantic,semantic);
    assert.equal(x.last("audio").text,semantic?option.text:regular.text);
    if (semantic) {
      assert.equal(x.last("state").intent,"客户目前仍在读书");
      assert.equal(x.last("state").pending,option.pending);
    }
  }
});

test("深度规划持续未返回时，终稿立即走快答，迟到的规划不污染下一通",async t=>{
  const pending=Promise.withResolvers(),cache=openingPlans();
  const x=setup(t,{cache,planningMode:"both",questionFn:()=>pending.promise});
  await x.dial();
  x.start();await x.finish("在看。");
  assert.ok(x.requests[0].signal.aborted);
  assert.equal(x.last("synth").planReady,false);
  assert.equal(x.last("audio").text,regular.text);
  pending.resolve({options:[option]});await flush();
  const y=setup(t,{cache,planningMode:"both"});await y.dial();
  assert.equal(y.requests.length,1);
  assert.equal(x.speech.length,2);
});

test("临时稿语义选择遇到续说、改口、插话和疑问，放弃旧问句并保留完整终稿",async t=>{
  for (const [text,continued,overlap] of [["还在读，先别联系了。"],["还在读？"],["还在读。",true],["还在读。",false,true]]) {
    const x=setup(t,{planningMode:"both",fn:input=>input.可选问句?
      {action:"reuse",choice:1,progress:"尚在阅读"}:regular});
    await x.dial(!overlap);
    x.start().partial("还在读",true);x.send("pause",{prosody:{durationMs:420}});
    await flush();
    if (continued) x.send("voiceResume");
    await x.finish(text);
    if (overlap) {x.ack("done");await flush();}
    assert.equal(x.last("synth").planned,false);
    assert.equal(x.last("audio").text,regular.text);
    assert.equal(x.requests.at(-1).input.客户本句,text);
    assert.equal(x.requests.at(-1).input.可选问句,undefined);
  }
});

test("口头停顿后单句由模型核实，附和、冲突、额外条件和重拟不再提供候选",async t=>{
  for (const [text,offered,options] of [["嗯，在看。",true],["嗯。",false],["还在读，限今天。",false],
    ["还在读。",false,[option,{...option,text:"另外一本读完了吗？"}]]]) {
    const x=setup(t,{planningMode:"semantic",options,fn:input=>input.可选问句?
      {action:"reuse",choice:7,progress:"无效编号"}:regular});
    await x.dial();x.send("text",{text});await flush();
    assert.equal(!!x.requests[1].input.可选问句,offered);
    assert.equal(x.requests[1].input.客户本句,text);
    assert.equal(x.requests.at(-1).input.可选问句,undefined);
    assert.equal(x.requests.length,offered?3:2);
    assert.equal(x.last("audio").text,regular.text);
  }
});

test("语义组即使逐字命中也核实当前语义，不能把假设摘要直接登记为事实",async t=>{
  const assumption={...option,answers:["在看"],progress:"同意参加读书会"};
  for (const planningMode of ["both","semantic"]) {
    const x=setup(t,{planningMode,options:[assumption],fn:input=>{
      assert.ok(input.可选问句);
      assert.doesNotMatch(JSON.stringify(input),/同意参加读书会/);
      return {...regular,progress:"仍在阅读，活动意愿未知"};
    }});
    await x.dial();x.send("text",{text:"在看。"});await flush();
    assert.equal(x.last("synth").planned,false);
    assert.equal(x.last("state").intent,"仍在阅读，活动意愿未知");
    assert.equal(x.last("audio").text,regular.text);
  }
});

test("空规划未就绪，临时稿无效候选在同一正式稿上不重试",async t=>{
  for (const options of [[],[option]]) {
    const x=setup(t,{planningMode:"semantic",options,fn:input=>input.可选问句?
      {action:"reuse",choice:0,progress:"无效"}:regular});
    await x.dial();
    x.start().partial("还在读",true);x.send("pause",{prosody:{durationMs:300}});
    await flush();await x.finish("还在读。");
    assert.equal(x.last("synth").planReady,!!options.length);
    assert.equal(x.last("audio").text,regular.text);
    assert.deepEqual(x.requests.filter(r=>r.stage==="dialogue").map(r=>!!r.input.可选问句),
      options.length?[true,false]:[false]);
  }
});

test("收到提问播放回执即计划，短答等完播和正式终稿，不再生成决策或重复合成",async t=>{
  const x=setup(t);
  await x.dial(false);
  assert.deepEqual(x.requests.map(r=>r.stage),["question"]);
  assert.equal(x.requests[0].input.正在提问,question);
  assert.equal(x.requests[0].input.客户本句,undefined);
  x.ack("play");x.ack("done");
  x.start().partial("在看",true);
  x.send("pause",{prosody:{durationMs:300}});
  await flush();
  assert.equal(x.speech.length,1);
  assert.equal(x.last("state").intent,"尚未确认");
  await x.finish("在看。");
  assert.equal(x.last("synth").planned,true);
  assert.equal(x.last("audio").text,option.text);
  assert.equal(x.speech.length,2);
  assert.equal(x.requests.length,1);
});

test("跨通只复用同稿空历史开场准备，改目标即重算，其他发言不跨通",async t=>{
  const cache=openingPlans();
  const first=setup(t,{cache});await first.dial();
  first.send("text",{text:"私人内容"});await flush();
  const second=setup(t,{cache});await second.dial();
  second.send("text",{text:"在看。"});await flush();
  assert.equal(second.requests.length,0);
  assert.equal(second.last("audio").text,option.text);
  const third=setup(t,{cache,goal:"确认还书计划"});await third.dial();
  assert.equal(third.requests.length,1);
  assert.doesNotMatch(JSON.stringify(third.requests[0].input),/私人内容/);
});

test("否定、补充、疑问、附和、问句未播完和同一短答有冲突均不能套用预测",async t=>{
  for (const [text,overlap,options] of [
    ["不在看。"],["在看，想换一本。"],["在看？"],["嗯。",false,[{...option,answers:["嗯"]}]],
    ["在看。",true],["在看。",false,[option,{...option,text:"已经归还吗？"}]],
    ["在看。",false,[{...option,text:"费用是99元，对吗？"}]]
  ]) {
    const x=setup(t,{options});await x.dial(!overlap);
    x.start();await x.finish(text);
    if (overlap) {x.ack("done");await flush();}
    assert.equal(x.last("audio").text,regular.text);
    assert.equal(x.requests.at(-1).input.客户本句,text);
    assert.equal(x.last("synth").planned,false);
  }
});

test("已拿到流式文本时不合成临时稿，正式终稿后才合成，完整校验前不发送任何音频",async t=>{
  const finish=Promise.withResolvers();
  const x=setup(t,{fn:async(input,hooks)=>{
    hooks.onReplyText(regular.text);
    return finish.promise;
  }});
  await x.dial();
  x.start().partial("我想问其他事",true);x.send("pause",{prosody:{durationMs:400}});
  await flush();
  assert.equal(x.requests.length,2);
  assert.equal(x.speech.length,1);
  await x.finish("我想问其他事。");
  assert.equal(x.speech.length,2);
  assert.equal(x.last("audio").text,question);
  finish.resolve(regular);await flush();
  assert.equal(x.last("audio").text,regular.text);
  assert.equal(x.last("audio").staged,true);
  assert.equal(x.speech.length,2);
});

test("提前合成后客户又开口，撤销旧任务和迟到的音频，合并正式终稿重答",async t=>{
  const finish=Promise.withResolvers();
  const x=setup(t,{fn:async(input,hooks)=>{
    if (input.客户本句==="想看看") {hooks.onReplyText(regular.text);return finish.promise;}
    return {action:"end",progress:"客户改变主意"};
  }});
  await x.dial();x.send("text",{text:"想看看"});await flush();
  assert.equal(x.speech.length,2);
  x.start();await x.finish("等一下，不需要了。");
  finish.resolve(regular);await flush();
  assert.equal(x.speech[1].signal.aborted,true);
  assert.equal(x.requests.at(-1).input.客户本句,"想看看，等一下，不需要了。");
  assert.deepEqual(x.events.filter(e=>e.type==="audio").map(e=>e.text),[question,defaults.closing]);
});

test("无依据的提前音频在重拟后丢弃，不向浏览器发送或写入历史",async t=>{
  const bad="一定能借满79天。";
  const x=setup(t,{fn:async(input,hooks)=>{
    if (input.重拟要求) return regular;
    hooks.onReplyText(bad);
    return {...regular,text:bad};
  }});
  await x.dial();x.send("text",{text:"能借多久"});await flush();
  assert.equal(x.speech[1].signal.aborted,true);
  assert.equal(x.last("audio").text,regular.text);
  assert.ok(!x.events.some(e=>e.text===bad));
  x.ack("play");x.ack("done");
  x.send("text",{text:"我想知道规定"});await flush();
  assert.doesNotMatch(JSON.stringify(x.requests.at(-1).input.通话),/79天/);
});

test("播报中段的短附和暂停后续播，句尾、否认、长句和疑问保留打断",async t=>{
  for (const [text,left,cut] of [["嗯。",1500,false],["对。",950,false],["对。",260,true],["不对。",1500,true],["嗯？",1800,true],["好，别说了。",1300,true]]) {
    const x=setup(t);await x.dial();x.send("text",{text:"我想借书"});await flush();x.ack("play");
    x.start(left);await x.finish(text);
    assert.equal(!!x.last("cut"),cut);
    assert.equal(!!x.last("backchannel"),!cut);
    if (!cut) {
      assert.equal(x.requests.length,2);
      x.ack("done");
      assert.equal(x.last("state").intent,regular.progress);
    }
  }
});

test("确认完却无待办的陈述只复核一次，保留客户限制，不自动把无待办等同于挂断",async t=>{
  for (const result of [{action:"end",progress:"仅限周末"}, {...regular,text:"这项服务周末开放。",pending:"暂无"}]) {
    const x=setup(t,{fn:async(input,hooks)=>{
      if (input.客户本句==="先问我") return regular;
      if (input.重拟要求) return result;
      hooks.onReplyText("我知道了。");
      return {...regular,text:"我知道了。",pending:"暂无"};
    }});
    await x.dial();
    x.send("text",{text:"先问我"});await flush();x.ack("play");x.ack("done");
    x.send("text",{text:"限周末"});await flush();
    assert.equal(x.requests.filter(r=>r.input.重拟要求).length,1);
    assert.equal(x.last("audio").text,result.text||defaults.closing);
    assert.equal(x.last("state").intent,result.progress);
    assert.ok(!x.events.some(e=>e.text==="我知道了。"));
  }
});

test("跨轮的岗位要求放在可复用的前缀，通话和本句独立按顺序追加",async t=>{
  const x=setup(t);
  await x.dial();
  x.send("text",{text:"我想问一个问题"});await flush();x.ack("play");x.ack("done");
  x.send("text",{text:"续借怎么算"});await flush();
  const [a,b]=x.requests.filter(e=>e.stage==="dialogue").map(r=>JSON.stringify(r.input));
  const beforeHistory=s=>s.substring(0,s.indexOf('"通话":'));
  assert.ok(beforeHistory(a).includes('"本轮提醒"'));
  assert.equal(beforeHistory(a),beforeHistory(b));
  assert.ok(!beforeHistory(b).includes("我想问一个问题"));
  assert.ok(b.indexOf("我想问一个问题")<b.indexOf("续借怎么算"));
});

test("正在听的残句与云端断句分开传输，不把通道信息写入客户原话",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const sent=[];
  const x=setup(t,{planningMode:"semantic",fn:(input,hooks)=>{
    sent.push([input.客户本句,hooks.interim]);
    return regular;
  }});
  await x.dial();
  const r=x.start();
  x.send("pause",{prosody:{durationMs:650}});
  r.partial("书还没");
  t.mock.timers.tick(400);await flush();
  r.partial("书还没到期。",true);
  await flush();
  await x.finish("书还没到期。");
  assert.deepEqual(sent,[["书还没",true],["书还没到期。",false]]);
  assert.equal(x.last("synth").prepared,true);
  assert.equal(x.requests.filter(r=>r.stage==="dialogue").every(q=>!("interim" in q.input)),true);
});

test("同段临时稿与断句在肯否上相反，正式稿到达后核实，不能复用开场预测或上报许可",async t=>{
  const x=setup(t,{planningMode:"exact",fn:()=>({
    action:"verify",text:"您现在还需要继续借阅吗？",marks:[["答允"]],ask:"继续借阅"
  })});
  await x.dial();
  const r=x.start();
  r.partial("不在看");
  r.partial("在看。",true);
  x.send("pause",{prosody:{durationMs:540}});
  await flush();
  assert.equal(x.speech.length,1);
  await x.finish("在看。");
  assert.equal(x.last("synth").planned,false);
  assert.equal(x.last("audio").text,"您现在还需要继续借阅吗？");
  assert.equal(x.last("state").positions,undefined);
  const input=x.requests.at(-1).input;
  assert.deepEqual(input.识别修订,[{临时片段:"不在看",正式片段:"在看。"}]);
  assert.equal(input.可选问句,undefined);
  assert.equal(input.客户本句,"在看。");
  assert.ok(!JSON.stringify(input.通话).includes("不在看"));
});

test("正常续写、标点调整可命中预测，续说丢弃旧临时稿与候选，缺终稿绝不提交",async t=>{
  for (const [partial,resume] of [["还在",false],["还，在看！",false],["已经还了",true]]) {
    const x=setup(t,{planningMode:"exact"});
    await x.dial();
    const r=x.start();
    r.partial(partial);
    if (resume) x.send("voiceResume");
    r.partial("还在看。",true);
    await x.finish("还在看。");
    assert.equal(x.last("synth").planned,!resume);
    assert.equal(x.last("audio").text,resume?regular.text:option.text);
    assert.equal(x.requests.at(-1).input.识别修订,undefined);
  }
  const x=setup(t);
  await x.dial();
  x.start().partial("同意继续借阅");
  await x.finish("");
  assert.equal(x.requests.filter(e=>e.stage==="dialogue").length,0);
  assert.equal(x.speech.length,1);
});
