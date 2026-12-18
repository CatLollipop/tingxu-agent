"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {openStudio}=require("../src/agent/decision");
const {studioSession}=require("../src/session/studio-session");
const {loadScenarios,defaults}=require("../src/studio/settings");
const {fixedSpeechCache}=require("../src/media/audio");

function lab(t,handler) {
  t.mock.timers.enable({apis:["setTimeout","Date"]});
  const scenarios=loadScenarios(null);
  const {brief,materials,id}=scenarios.at(-1);
  const calls=[],spoken=[],events=[],warms=[];
  const speaker={
    warm:()=>warms.push(true),close(){this.closed=true;},
    async speak(text,signal,chunk){spoken.push(text);chunk(Buffer.from([1,0]),{warm:true,readyMs:0});}
  };
  let seg;
  const services={scenarios,createSpeaker:()=>speaker,openStudio:dial=>openStudio(services,dial),
    meter:{estimatedYuan:()=>0},listen(partial){
      const result=new Promise(final=>{seg={partial,final};});
      return {result,stop(){},write(){},cancel(){}};
    },
    generate:async(stage,_,input,signal)=>{
      const call={stage,input:structuredClone(input),signal};calls.push(call);
      return handler?.(input,calls.length)||{action:"reply",text:"请继续。",info:"请继续",pending:"等客户补充",progress:"待核对"};
    }};
  const {receive,close}=studioSession(services,e=>events.push(e));
  t.after(close);
  const send=(type,values={})=>receive({type,inputId:1,...values});
  const last=type=>events.findLast(e=>e.type===type);
  const ack=type=>send(type,{id:last("audio").id});
  const done=()=>{ack("play");ack("done");};
  return {calls,spoken,warms,speaker,send,last,ack,done,close,
    tick:async ms=>{t.mock.timers.tick(ms);await flush();},
    dial:async(behavior=defaults)=>{send("dial",{scenarioId:id,brief,materials,behavior});await flush();done();},
    start:()=>{send("start",{previewAtPause:true});return seg;},
    pause:()=>send("pause",{prosody:{durationMs:550}}),
    finish:async text=>{send("stop");seg.final(text);await flush();}
  };
}

test("两个字也可以预判，终稿前不发合成正文，结束仅播放运营告别语",async t=>{
  const p=lab(t,()=>({action:"end",text:"重复旧约定并承诺下一步。",progress:"确认完毕"}));
  await p.dial({...defaults,closing:"谢谢您的时间，再会。"});
  const s=p.start();
  s.partial("可以。");
  p.pause();
  assert.equal(p.warms.length,1);
  await p.tick(59);assert.equal(p.calls.length,0);
  await p.tick(1);assert.equal(p.calls.length,1);
  assert.equal(p.spoken.length,1);
  assert.equal(p.last("state").intent,"尚未确认");
  await p.finish("可以。");
  assert.equal(p.calls.length,1);
  assert.equal(p.last("synth").prepared,true);
  assert.equal(p.last("audio").warm,true);
  assert.equal(p.last("audio").kind,"closing");
  assert.equal(p.last("audio").protected,true);
  assert.equal(p.spoken.at(-1),"谢谢您的时间，再会。");
  p.done();
  assert.equal(p.last("state").ended,true);
  assert.equal(p.speaker.closed,true);
});

test("停顿续说撤销肯定，第二次预判改用否定；不把口误写进进度",async t=>{
  const p=lab(t,({客户本句:s})=>({action:"end",progress:s}));
  await p.dial();
  const a=p.start();
  a.partial("同意。");
  p.pause();await p.tick(80);
  p.send("voiceResume");
  assert.equal(p.calls[0].signal.aborted,true);
  a.partial("同意，不对，我不愿意。");
  await p.tick(100);
  assert.equal(p.calls.length,1);
  p.pause();await p.tick(70);
  assert.equal(p.calls.length,2);
  assert.equal(p.spoken.length,1);
  await p.finish("同意，不对，我不愿意。");
  assert.equal(p.calls.length,2);
  assert.equal(p.last("synth").prepared,true);
  assert.equal(p.last("state").intent,"同意，不对，我不愿意。");
});

test("多次修订时仅允许两次试算，最后只提交正式转写",async t=>{
  const p=lab(t);
  await p.dial();
  const a=p.start();
  p.pause();
  for (const s of ["是的。","不是。","不是您说的那个。","是另一个。"]) {a.partial(s);await p.tick(100);}
  assert.equal(p.calls.length,2);
  assert.equal(p.calls.every(c=>c.signal.aborted),true);
  await p.finish("都不对。");
  assert.equal(p.calls.length,3);
  assert.equal(p.calls.at(-1).input.客户本句,"都不对。");
  assert.equal(p.last("synth").prepared,false);
});

test("打断后保留询问意图，不伪造完播，不把短答直接送入预判",async t=>{
  const p=lab(t,(_,n)=>n===1?{action:"reply",text:"需要保留当前的预约时段吗？",info:"确认是否保留时段",
    pending:"预约时段待确认",progress:"未确认"}:{action:"reply",text:"保留原时段吗？",info:"只问时段"});
  await p.dial();
  p.send("text",{text:"我有预约。"});await flush();p.ack("play");
  const a=p.start();
  a.partial("可以",true);p.pause();await p.tick(120);
  assert.equal(p.calls.length,1);
  await p.finish("可以。");
  const q=p.calls[1].input;
  assert.equal(q.与我方重叠,true);
  assert.match(q.通话.at(-1)[1],/确认是否保留时段/);
  assert.doesNotMatch(JSON.stringify(q),/需要保留当前的预约时段吗/);
  assert.equal(p.last("audio").text,"保留原时段吗？");
});

test("旧稿默认获得简短结束语，结束前客户另有问题仍可先答，不缓存动态回答",async t=>{
  const p=lab(t,()=>({action:"answerEnd",text:"今天休息。",progress:"已说明"}));
  const {closing,...previous}=defaults;
  await p.dial(previous);
  p.send("text",{text:"没别的事了，今天还上班吗？"});await flush();
  assert.equal(p.last("audio").text,"今天休息。"+closing);
  assert.equal(p.last("audio").kind,"closing");
  assert.equal(p.last("audio").cached,undefined);
});

test("固定语音只复用成功的原文，内容变化、合成中断、跨服务、淘汰后重新生成",async()=>{
  const cache=fixedSpeechCache(4),other=fixedSpeechCache();
  let calls=0;
  const speaker={async speak(text,signal,chunk){
    calls++;chunk(Buffer.from(text));
    if (text==="err")throw Error("中断");
  }};
  async function say(text,fn=cache) {
    let hit=false;
    await fn(speaker,text,new AbortController().signal,(pcm,meta)=>{
      assert.equal(pcm.toString(),text);
      hit=!!meta?.cached;
    });
    return hit;
  }
  assert.equal(await say("ab"),false);
  assert.equal(await say("ab"),true);
  assert.equal(await say("ab",other),false);
  for (let i=0;i<2;i++)await assert.rejects(say("err"),/中断/);
  assert.equal(await say("abc"),false);
  assert.equal(await say("ab"),false);
  assert.equal(calls,6);
  await assert.rejects(cache(speaker,"ab",AbortSignal.abort(),()=>assert.fail()),{name:"AbortError"});
});

test("停顿前的陈旧残句不消耗试算，新的云端断句立即准备，终稿修订时仍重新核实",async t=>{
  let now=0;
  t.mock.method(performance,"now",()=>now);
  const p=lab(t);
  await p.dial();
  const seg=p.start();
  seg.partial("希望您把预约改到");
  now+=150;
  p.pause();
  await p.tick(90);
  assert.equal(p.calls.length,0);
  seg.partial("希望您把预约改到周二",true);
  await p.tick(0);
  assert.equal(p.calls.length,1);
  assert.equal(p.spoken.length,1);
  await p.finish("希望您把预约改到周四。");
  assert.equal(p.calls[0].signal.aborted,true);
  assert.equal(p.calls[1].input.客户本句,"希望您把预约改到周四。");
  assert.equal(p.last("synth").prepared,false);
});

test("续说后没有新识别事件时，不重复试算上一次云端断句",async t=>{
  const p=lab(t);
  await p.dial();
  const seg=p.start();
  seg.partial("我可以去",true);
  p.pause();await p.tick(1);
  p.send("voiceResume");
  p.pause();await p.tick(120);
  assert.equal(p.calls.length,1);
  assert.equal(p.calls[0].signal.aborted,true);
  seg.partial("我可以去，不过只能周日。",true);
  await p.tick(0);
  assert.equal(p.calls.length,2);
  await p.finish("我可以去，不过只能周日。");
  assert.equal(p.calls.length,2);
  assert.equal(p.last("synth").prepared,true);
});

test("开场预取只做鉴权，首帧立即到达也不重复获取，短会话撤销不提交识别任务",async t=>{
  const {providers}=require("../src/services/providers");
  let calls=0,issue;
  const meter=[];
  t.mock.method(global,"fetch",async()=>{
    calls++;
    return new Promise(resolve=>{issue=()=>resolve(Response.json({Token:{Id:"fake",ExpireTime:Date.now()/1000+1200}}));});
  });
  const service=providers({aliyun:{extra:{accessKeyId:"test",accessKeySecret:"fake"}},minimax:{model:"test"},
    deepseek:{provider:"deepseek",model:"test",url:"https://model.invalid"}},{record:(...r)=>meter.push(r),estimatedYuan:()=>0});
  const scope=service.withTrace(()=>{});
  const events=[];
  const session=studioSession({...scope,createSpeaker:()=>({close(){},async speak(t,s,emit){emit(Buffer.alloc(400));}}),
    openStudio:()=>({behavior:defaults,opening:"您好",progress:()=>({})})},e=>events.push(e));
  t.after(session.close);
  assert.equal(calls,0);
  session.receive({type:"dial"});
  await flush();
  assert.equal(events.filter(e=>e.type==="audio").length,1);
  assert.equal(calls,1);
  const warm=service.withTrace(()=>{}).warmRecognition();
  const recording=scope.listen(()=>{});
  recording.cancel();
  await assert.rejects(recording.result,/识别中断/);
  assert.equal(calls,1);
  issue();
  await warm;
  assert.equal(await scope.warmRecognition(),undefined);
  assert.equal(calls,1);
  assert.deepEqual(meter,[]);
});

test("令牌过期前更新，预取失败可重试，各提供方实例间不共享令牌",async t=>{
  const {providers}=require("../src/services/providers");
  let calls=0,now=100000;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(global,"fetch",async()=>{
    calls++;
    return calls===1?new Response("",{status:503}):Response.json({Token:{Id:"secret",ExpireTime:now/1000+120}});
  });
  const create=()=>providers({aliyun:{extra:{accessKeyId:"unit",accessKeySecret:"fake"}},minimax:{model:"test"},
    deepseek:{model:"test",provider:"deepseek",url:"https://model.invalid"}},{record:()=>assert.fail()}).withTrace(()=>{});
  const svc=create();
  await assert.rejects(svc.warmRecognition(),/鉴权失败/);
  await Promise.all([svc.warmRecognition(),svc.warmRecognition()]);
  assert.equal(calls,2);
  await create().warmRecognition();
  assert.equal(calls,3);
  now+=31000;
  await svc.warmRecognition();
  assert.equal(calls,4);
});

test("首帧加入开场预取后临时失败只补救一次，撤销、拒绝和久等不重复鉴权",async t=>{
  const {providers}=require("../src/services/providers");
  let calls,release,fail,now=100000;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(global,"fetch",async()=>{
    calls++;
    const error=status=>new Response(new ReadableStream({cancel(){release++;}}),{status});
    if (calls===1) return new Promise(resolve=>{fail=status=>resolve(error(status));});
    return error(503);
  });
  for(const [status,cancel,delay,expected] of [[503,false,1,2],[503,true,1,1],[403,false,1,1],[503,false,1000,1]]) {
    calls=release=0;
    const service=providers({aliyun:{extra:{accessKeyId:"unit",accessKeySecret:"fake"}},minimax:{model:"test"},
      deepseek:{model:"test",provider:"deepseek",url:"https://model.invalid"}},{record:()=>assert.fail()}).withTrace(()=>{});
    const warm=assert.rejects(service.warmRecognition(),/鉴权失败/);
    const seg=service.listen(()=>{});
    seg.write(Buffer.alloc(320));
    seg.stop();
    if (cancel) seg.cancel();
    const result=assert.rejects(seg.result,cancel?/中断/:/鉴权失败/);
    assert.equal(calls,1);
    now+=delay;
    fail(status);
    await Promise.all([warm,result]);
    await flush();
    assert.equal(calls,expected);
    assert.equal(release,expected);
  }
});

test("停采后才到的云端断句交给正式稿，不再启动一次很快就失效的预判",async t=>{
  const p=lab(t);
  await p.dial();
  const s=p.start();
  p.pause();
  p.send("stop");
  s.partial("周末不方便。",true);
  await p.tick(100);
  assert.equal(p.calls.length,0);
  s.final("周末不方便，改周二。");
  await flush();
  assert.equal(p.calls.length,1);
  assert.equal(p.calls[0].input.客户本句,"周末不方便，改周二。");
  assert.equal(p.last("synth").prepared,false);
});

test("停采前排入但尚未执行的试算，在迟到同文断句或稳定计时到期时都不启动",async t=>{
  const p=lab(t);
  await p.dial();
  for(const late of [true,false]){
    const n=p.calls.length;
    const s=p.start();
    s.partial("需要报销。");
    p.pause();
    p.send("stop");
    if(late)s.partial("需要报销。",true);
    await p.tick(90);
    assert.equal(p.calls.length,n);
    s.final("不需要报销");
    await flush();
    assert.equal(p.calls.length,n+1);
    assert.equal(p.calls.at(-1).input.客户本句,"不需要报销");
    p.done();
  }
});

test("停顿中连续改写的半句不发请求，正式稿先到无需为预判额外等候",async t=>{
  const p=lab(t);
  await p.dial();
  const s=p.start();
  p.pause();
  for(const words of ["可以","可以退","可以退款","可以退款吗"]){
    s.partial(words);
    await p.tick(140);
    assert.equal(p.calls.length,0);
  }
  await p.finish("可以退款吗？");
  assert.deepEqual(p.calls.map(r=>r.input.客户本句),["可以退款吗？"]);
  assert.equal(p.last("synth").prepared,false);
  await p.tick(500);
  assert.equal(p.calls.length,1);
});

test("无标点的稳定稿到时也能提前准备，遇到提前断句则不必等满",async t=>{
  const p=lab(t);
  await p.dial();
  for(const early of [false,true]){
    const n=p.calls.length;
    const s=p.start();
    p.pause();
    s.partial("下周再说");
    await p.tick(early?100:399);
    assert.equal(p.calls.length,n);
    if(early)s.partial("下周再说。",true);
    await p.tick(1);
    assert.equal(p.calls.length,n+1);
    await p.finish("下周再说。");
    assert.equal(p.last("synth").prepared,true);
    assert.equal(p.calls.length,n+1);
    p.done();
  }
});
