"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");
const {studioBrief}=require("../src/studio/brief");
const {providers}=require("../src/services/providers");
const {LabError}=require("../src/services/config");

const draft={opening:"您好，您现在方便聊一会儿吗？",goal:"了解客户换车的原因",style:"简短、自然",
  boundary:"不主动推荐试驾",examples:"示范：客户说可以加微信，只发资料。"};
const plan={events:"回答",next:"答疑",reply:"平时您主要怎么用车呢？",product:0};

// 保留模型请求的完整装配路径。在网络边界替代响应，识别和语音只用模拟数据。
function setup(t,answer=plan) {
  const requests=[],previews=[];
  t.mock.method(globalThis,"fetch",async(_url,options)=>{
    requests.push(JSON.parse(options.body));
    return {ok:true,async json(){return {choices:[{finish_reason:"stop",message:{content:JSON.stringify(answer)}}]};}};
  });
  const services=providers({deepseek:{provider:"deepseek",model:"模拟模型",url:"https://test.invalid"},
    minimax:{model:"模拟语音"}},{record(){},estimatedYuan:()=>0});
  services.withPreview=(preview,run)=>{previews.push(preview);return run();};
  services.speak=async(_text,_signal,chunk)=>chunk(Buffer.from([1,0]));
  let audio;
  services.listen=partial=>{
    const result=new Promise(final=>{audio={partial,final};});
    return {result,stop(){},cancel(){}};
  };
  function open(mode="lead") {
    const events=[];
    const {receive,close}=session(mode,services,event=>events.push(event));
    t.after(close);
    const last=type=>events.findLast(e=>e.type===type);
    async function dial(brief) {
      receive(brief?{type:"dial",brief}:{type:"dial"});
      await flush();
      const {id,text}=last("audio");
      receive({type:"play",id});
      receive({type:"done",id});
      return text;
    }
    return {receive,dial,last};
  }
  return {open,requests,previews,audio:()=>audio};
}

test("只接收限定长度的纯文本草稿，非法输入不播报，修正后可在同一连接接通",async t=>{
  const p=setup(t).open();
  for (const [key,size] of Object.entries({opening:140,goal:300,style:240,boundary:360,examples:500})) {
    assert.equal(studioBrief({...draft,[key]:"文".repeat(size)})[key].length,size);
    assert.throws(()=>studioBrief({...draft,[key]:"文".repeat(size+1)}),LabError);
  }
  for (const brief of [null,[],"",{}, {...draft,goal:" "},{...draft,opening:" "},{...draft,style:1},
    {...draft,examples:"<b>口语</b>"},{...draft,goal:"a\u0000b"},{...draft,model:"other"}]) {
    const prior=p.last("briefError");
    p.receive({type:"dial",brief});
    assert.notEqual(p.last("briefError"),prior);
    assert.equal(p.last("audio"),undefined);
  }
  assert.equal(await p.dial({goal:draft.goal,opening:draft.opening}),draft.opening);
});

test("自定义开场按原文播出，预判及改口后的正式模型请求共享接通时的指导",async t=>{
  const run=setup(t),p=run.open();
  const current={...draft};
  assert.equal(await p.dial(current),draft.opening);
  current.goal="现在改成试驾";
  p.receive({type:"dial",brief:current});
  p.receive({type:"start",inputId:1});
  run.audio().partial("我一般是和家人出行",true);
  await flush();
  assert.equal(p.last("audio").text,draft.opening);
  p.receive({type:"stop",inputId:1});
  run.audio().final("不对，我平时自己开车。");
  await flush();
  assert.equal(p.last("error"),undefined);
  assert.deepEqual(run.previews,[true,false]);
  assert.equal(run.requests.length,2);
  for (const {model,messages} of run.requests) {
    assert.equal(model,"模拟模型");
    assert.ok(!messages[0].content.includes(draft.examples));
    const input=JSON.parse(messages[1].content);
    assert.deepEqual(input.工作指导,{工作目标:draft.goal,沟通风格:draft.style,工作边界:draft.boundary,示范:draft.examples});
    assert.deepEqual(input.通话,[["听序",draft.opening]]);
  }
  assert.equal(p.last("audio").text,plan.reply);
  assert.equal(p.last("synth").prepared,false);
});

test("自定义问候之后的短答不授予许可，另一连接和旧岗位不会继承草稿",async t=>{
  const run=setup(t,{...plan,wechat:"同意",target:"微信",quote:"可以",buy:"有意",buyQuote:"可以"});
  const p=run.open(),other=run.open(),visit=run.open("visit");
  await p.dial(draft);
  p.receive({type:"text",text:"可以。"});
  await flush();
  assert.equal(p.last("state").intent,"购车未知 · 顾问联系待确认");
  assert.equal(await other.dial(),other.last("hello").defaultOpening);
  other.receive({type:"text",text:"我想了解一下。"});
  await flush();
  assert.equal(JSON.parse(run.requests.at(-1).messages[1].content).工作指导,undefined);
  visit.receive({type:"dial",brief:draft});
  assert.ok(visit.last("briefError"));
  assert.equal(visit.last("audio"),undefined);
  await visit.dial();
  assert.notEqual(visit.last("audio").text,draft.opening);
});
