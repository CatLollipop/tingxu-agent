"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {studioSession}=require("../src/session/studio-session");
const {observeOverlap}=require("../src/session/turn");

// 合成有声与静音，分帧方式同浏览器上行。不会启动外部模型。
function pcm(ms) {
  const buf=Buffer.alloc(ms*16);
  for (let i=0;i<ms*8;i++) buf.writeInt16LE(Math.round(1500*Math.sin(i*Math.PI/20)),2*i);
  return buf;
}

test("相同应声在不同声学、语义和播放位置的边界，缺乏证据不扩大续播",()=>{
  const short=pcm(280),long=pcm(1140);
  const twoParts=Buffer.concat([short,Buffer.alloc(360*16),short]);
  for (const [text,left,body,ms,resume,pitchTrend] of [
    ["嗯。",550,short,400,true],["嗯。",550,null,400,false],["嗯。",220,short,400,false],
    ["好。",550,short,400,false],["对。",550,short,400,false],["嗯？",1900,short,400,false],
    ["嗯。",1900,short,400,false,"上扬"],["嗯。",1900,long,1160,true,"平稳"],
    ["嗯。",1900,twoParts,1200,false],["哦。",1900,short,1200,true],
    ["嗯，能再说一遍吗？",1800,short,400,false],["不。",1700,short,280,false],
    ["等。",1700,short,280,false],["行。",1700,short,280,false],["嗯，对方",1700,short,280,false]
  ]) {
    const sample=observeOverlap(4,left);
    if (body) sample.push(body);
    assert.equal(!!sample.reason(text,{durationMs:ms,pitchTrend}),resume,text+" / "+left+" / "+ms);
  }
});

async function setup(t,decide) {
  const heard=[],turns=[],events=[];
  let final;
  const {receive,close}=studioSession({
    meter:{estimatedYuan:()=>0},
    openStudio:()=>({
      opening:"您好。",
      behavior:{protectOpening:true,protectClosing:true,silenceSec:5,waitSec:15,maxSec:120,reminders:["还在听吗？"]},
      played:(...args)=>heard.push(args),
      progress:()=>({intent:"待核对",pending:"等待回复"}),
      decide:async(text,options)=>{
        turns.push({text,overlap:options.overlap});
        return decide?.(text,options)||{text:"您需要我再介绍一下吗？"};
      }
    }),
    speak:async(text,signal,emit)=>emit(Buffer.alloc(480)),
    listen:()=>({result:new Promise(r=>{final=r;}),stop(){},write(){},cancel(){}})
  },e=>events.push(e));
  t.after(close);
  const last=type=>events.findLast(e=>e.type===type);
  const ack=type=>receive({type,id:last("audio").id});
  receive({type:"dial"});await flush();ack("play");ack("done");
  receive({type:"text",text:"介绍一下怎么退票。"});await flush();ack("play");
  function record(inputId,left=2000) {
    receive({type:"start",remainingMs:left,inputId});
    for(let i=0;i<24;i++) receive(pcm(40));
    receive({type:"stop",inputId,prosody:{durationMs:960,pitchTrend:"平稳"}});
    return final;
  }
  return {events,turns,heard,last,ack,record};
}

test("等正式识别再恢复原音频，附和不进入授权判断，其后纠正能立即收回原提问",async t=>{
  const x=await setup(t);
  const id=x.last("audio").id;
  const finish=x.record(1);
  await flush();
  assert.equal(x.last("backchannel"),undefined);
  assert.equal(x.last("cut"),undefined);
  finish("嗯。");await flush();
  assert.equal(x.last("backchannel").id,id);
  assert.equal(x.last("resume").inputId,1);
  assert.equal(x.last("resume").busy,false);
  assert.equal(x.turns.length,1);
  assert.equal(x.heard.length,1);
  x.record(2)("嗯，不是退票，我要改签。");await flush();
  assert.equal(x.last("cut").id,id);
  assert.equal(x.heard.at(-1)[1],"interrupted");
  assert.deepEqual(x.turns[1],{text:"嗯，不是退票，我要改签。",overlap:true});
});

test("正在询问操作许可时，短应声也交给决策层，终稿之前不切断或自行登记同意",async t=>{
  const x=await setup(t,()=>({text:"可以把退票链接发给您吗？",needsAnswer:true}));
  const id=x.last("audio").id;
  const finish=x.record(1);
  await flush();
  assert.equal(x.last("cut"),undefined);
  assert.equal(x.turns.length,1);
  finish("嗯。");
  await flush();
  assert.equal(x.last("cut").id,id);
  assert.equal(x.last("backchannel"),undefined);
  assert.deepEqual(x.turns[1],{text:"嗯。",overlap:true});
  assert.equal(x.heard.at(-1)[1],"interrupted");
});

test("陈述中的应声、上一轮回答的重复与新的单独表态有不同处理",()=>{
  const intro="办理时需要先向工作人员出示订单，工作人员会根据订单核对可变更的内容。您想什么时候办理？";
  function reason(text,previous,played,remaining=1200,pitchTrend="平稳") {
    const seg=observeOverlap(6,remaining,intro,previous,played);
    seg.push(pcm(520));
    return seg.reason(text,{durationMs:520,pitchTrend});
  }
  assert.equal(reason("嗯，是的。","想听听流程。",500),"陈述中附和");
  assert.equal(reason("嗯，是的。","想听听流程。",undefined),undefined);
  assert.equal(reason("嗯，是的。","想听听流程。",5000),undefined);
  assert.equal(reason("嗯，是的。","想听听流程。",500,1200,"上扬"),undefined);
  assert.equal(reason("嗯，是的，但是订单丢了。","想听听流程。",500),undefined);
  assert.equal(reason("好的好的。","好的。",500),"重复应声");
  assert.equal(reason("好的好的。","改签。",500),undefined);
  assert.equal(reason("嗯，好的。","嗯，好的。",4500,300),"沿用上轮应声");
  assert.equal(reason("可以。","我有订单。",5000),undefined);
});

test("未说完先让出话轮，客户在提醒到期前续说，等到续句的正式稿才答复",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const x=await setup(t,text=>text==="就是我想……"?{hold:"fragment"}:undefined);
  const last=x.last("audio");
  x.record(1)("就是我想……");await flush();
  assert.equal(x.last("cut").id,last.id);
  assert.ok(x.last("listen"));
  t.mock.timers.tick(2300);
  const finish=x.record(2);
  t.mock.timers.tick(1000);await flush();
  assert.equal(x.last("audio"),last);
  finish("改到周六。");await flush();
  assert.equal(x.last("audio").kind,"reply");
  assert.notEqual(x.last("audio").id,last.id);
  assert.deepEqual(x.turns.slice(1),[{text:"就是我想……",overlap:true},{text:"改到周六。",overlap:false}]);
});
