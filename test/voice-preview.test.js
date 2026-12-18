"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");

// 只替代外部识别、生成与合成。通过会话入口按正常顺序送入语音帧、转写与播放回执。
async function connect(t,answer) {
  const events=[],calls=[],clips=[];
  let record;
  const services={
    profile:{tenant:"测试汽车",name:"对练",max:300,wait:10,opening:"您好，您在看车吗？",
      products:[],salesPolicy:"按需介绍",catalogText:""},
    meter:{estimatedYuan:()=>0},
    listen(partial) {
      let final;
      const result=new Promise(resolve=>{final=resolve;});
      record={partial,result,final,write(){},stop(){},cancel(){record.cancelled=true;}};
      return record;
    },
    async generate(stage,system,input,signal) {
      calls.push({input,signal});
      const reply=await answer(calls.length);
      return {product:0,invite:"",move:"交流",events:"回答",cue:"了解需求",tone:"温和",reply};
    },
    async speak(text,signal,chunk,style) {
      clips.push({text,signal,style});
      chunk(Buffer.from([1,0]));
    }
  };
  const {receive,close}=session("visit",services,event=>events.push(event));
  t.after(close);
  const all=type=>events.filter(e=>e.type===type);
  const last=type=>all(type).at(-1);
  const ack=type=>receive({type,id:last("audio").id});
  function start(inputId,previewAtPause=false) {
    receive({type:"start",inputId,previewAtPause});
    receive(Buffer.alloc(640));
    return record;
  }
  async function finish(text,prosody) {
    receive({type:"stop",prosody});
    record.final(text);
    await flush();
    assert.equal(last("error"),undefined);
    assert.equal(last("warning"),undefined);
  }
  receive({type:"dial"});
  await flush();
  ack("play");
  ack("done");
  return {receive,calls,clips,events,ack,start,finish,last,all};
}

test("预判只读，终稿后才提交客户发言并合成一次，沿用正式停顿调整语速",async t=>{
  const p=await connect(t,n=>n===1?"您说的出行习惯我了解了。":"那您自己开的时候在意什么呢？");
  const rec=p.start(11),text="平时主要带家人出行";
  rec.partial(text);
  rec.partial(text);
  await new Promise(done=>setTimeout(done,310));
  assert.equal(p.calls.length,1);
  assert.equal(p.calls[0].input.客户本句,text);
  assert.equal(p.last("customer"),undefined);
  assert.equal(p.clips.length,1);
  assert.equal(p.all("synth").length,1);
  await p.finish(text+"。",{durationMs:1550,pauseMs:440});
  assert.equal(p.calls.length,1);
  assert.equal(p.last("synth").prepared,true);
  assert.equal(p.clips.length,2);
  assert.equal(p.clips.at(-1).style.slow,true);
  assert.equal(p.last("audio").text,"您说的出行习惯我了解了。");
  assert.equal(p.last("customer").text,text+"。");
  assert.equal(p.last("customer").inputId,11);
  assert.equal(p.last("resume").inputId,11);
  p.ack("play");
  p.ack("done");
  p.start(12);
  await p.finish("我自己偶尔也开。");
  assert.deepEqual(p.calls[1].input.通话.filter(([who])=>who==="客户"),[["客户",text+"。"]]);
});

test("否定改口撤销预判，只有正式回答获得合成，声音线索过滤后交给模型",async t=>{
  const p=await connect(t,n=>n===1?"家人一起出行。":"了解，平常主要您自己开。");
  p.start(21).partial("我平时带家人一起出门");
  await new Promise(done=>setTimeout(done,310));
  assert.equal(p.calls.length,1);
  const final="我平时不带家人一起出门，主要自己开。";
  await p.finish(final,{durationMs:2400,pauseMs:201.7,energyDb:-34.1,pitchTrend:"上扬",意愿:"同意"});
  assert.equal(p.calls.length,2);
  assert.equal(p.calls[0].signal.aborted,true);
  assert.equal(p.calls[1].input.客户本句,final);
  assert.deepEqual(p.calls[1].input.本句声音,{durationMs:2400,pauseMs:202,energyDb:-34,pitchTrend:"上扬"});
  assert.equal(p.last("synth").prepared,false);
  assert.equal(p.clips.length,2);
  assert.equal(p.last("audio").text,"了解，平常主要您自己开。");
  assert.equal(p.last("resume").inputId,21);
});

test("陈述时听到短附和继续原播放，真正追问则停止，不能把未播完的话当作已交付",async t=>{
  const p=await connect(t,n=>n===1?"家里人常坐车，上下车方不方便也要考虑。":"好的，先说您在意的地方。");
  p.start(31);
  await p.finish("我常常要接送父母。");
  p.ack("play");
  const before=p.last("audio").id;
  p.start(32);
  await p.finish("嗯。",{durationMs:280});
  assert.equal(p.last("resume").busy,false);
  assert.equal(p.last("resume").inputId,32);
  assert.equal(p.last("cut"),undefined);
  assert.equal(p.calls.length,1);
  assert.equal(p.clips[1].signal.aborted,false);
  p.start(33);
  await p.finish("不，我想知道别的。",{durationMs:900});
  assert.equal(p.last("cut").id,before);
  assert.equal(p.clips[1].signal.aborted,true);
  assert.equal(p.calls.length,2);
  assert.ok(!JSON.stringify(p.calls[1].input.通话).includes(p.clips[1].text));
});

test("挂断撤销在途预测和识别，迟到请求不能再交付",async t=>{
  let resolve;
  const p=await connect(t,()=>new Promise(done=>{resolve=done;}));
  const rec=p.start(41);
  rec.partial("我主要是在郊区开车");
  await new Promise(done=>setTimeout(done,310));
  assert.equal(p.calls.length,1);
  p.receive({type:"hangup"});
  assert.equal(rec.cancelled,true);
  assert.equal(p.calls[0].signal.aborted,true);
  const count=p.events.length;
  resolve("过期答复。");
  rec.final("我主要是在郊区开车。");
  await flush();
  assert.equal(p.clips.length,1);
  assert.equal(p.events.length,count);
});

test("网页停录后收到云端断句可以先准备，整段正式终稿前不能合成或记账为已答",async t=>{
  const p=await connect(t,()=>"好的，您是全家一起用车。");
  const rec=p.start(51,true);
  rec.partial("主要是我们一家人");
  await flush();
  assert.equal(p.calls.length,0);
  p.receive({type:"pause",inputId:51,prosody:{durationMs:1900}});
  p.receive({type:"stop",inputId:51,prosody:{durationMs:1900}});
  rec.partial("主要是我们一家人用车。",true);
  await flush();
  assert.equal(p.calls.length,1);
  assert.equal(p.last("customer"),undefined);
  assert.equal(p.clips.length,1);
  rec.final("主要是我们一家人用车。");
  await flush();
  assert.equal(p.last("synth").prepared,true);
  assert.equal(p.clips.length,2);
});
