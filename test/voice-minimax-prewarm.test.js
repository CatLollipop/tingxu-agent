"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {createSpeaker}=require("../src/media/minimax-speaker");
const {LabError}=require("../src/services/config");

function lab(t) {
  const sockets=[],billing=[],audio=[];
  class Socket extends EventEmitter {
    static OPEN=1;
    constructor() {
      super();
      sockets.push(this);
      this.sent=[];
      this.readyState=Socket.OPEN;
    }
    send(data) {this.sent.push(JSON.parse(data));}
    terminate(){this.readyState=3;}
    receive(event,data) {this.emit("message",Buffer.from(JSON.stringify({event,data})));}
    ready(){this.receive("connected_success");this.receive("task_started");}
    finish(){this.receive("task_continued",{audio:"1200".repeat(200)});this.receive("task_finished");}
  }
  const deps={minimax:{model:"mock",key:"测试",url:"wss://test.invalid"},
    speaker:{id:"voice",emotion:"自动",speed:50,volume:50,pitch:50,
      pronunciation:{default:[{word:"测试",pinyin:"ce4 shi4"}]}},
    meter:{record(...args){billing.push(args);}}};
  const speaker=createSpeaker(deps,Socket);
  t.after(speaker.close);
  function say(options={}) {
    return speaker.speak(options.text||"确认的答复。",options.signal||new AbortController().signal,
      (pcm,meta)=>audio.push({bytes:pcm.length,...meta}),options.style);
  }
  return {speaker,sockets,billing,audio,say};
}

test("客户开口只预热语音配置，未确认答复不提交正文；同一连接只能消费一次",async t=>{
  const {speaker,sockets,billing,audio,say}=lab(t);
  speaker.warm();
  speaker.warm();
  const [ws]=sockets;
  assert.equal(sockets.length,1);
  ws.ready();
  assert.deepEqual(ws.sent,[{event:"task_start",model:"mock",voice_setting:{voice_id:"voice",speed:1,vol:1,pitch:0},
    pronunciation_dict:{tone:["测试/(ce4)(shi4)"]},audio_setting:{sample_rate:24000,format:"pcm",channel:1}}]);
  assert.deepEqual([billing,audio],[[],[]]);
  const p=say();
  ws.ready();
  assert.deepEqual(ws.sent.slice(1),[{event:"task_continue",text:"确认的答复。"},{event:"task_finish"}]);
  ws.finish();
  await p;
  assert.deepEqual(audio,[{bytes:400,warm:true,readyMs:0}]);
  assert.deepEqual(billing,[["TTS",(6*2+24)*500]]);
  assert.equal(ws.readyState,3);
  const q=say({text:"另一个答复。"});
  ws.finish();
  sockets[1].ready();
  sockets[1].finish();
  await q;
  assert.equal(audio.length,2);
  assert.equal(audio.at(-1).warm,false);
  assert.equal(sockets[1].sent[1].text,"另一个答复。");
});

test("接手尚未完成的预热时仅等待剩余握手并上报等待时间",async t=>{
  const {speaker,sockets,billing,audio,say}=lab(t);
  let now=100;
  t.mock.method(performance,"now",()=>now);
  speaker.warm();
  const p=say();
  const [ws]=sockets;
  assert.deepEqual(ws.sent,[]);
  now+=87;
  ws.ready();
  ws.finish();
  await p;
  assert.equal(sockets.length,1);
  assert.equal(billing.length,1);
  assert.equal(audio[0].warm,true);
  assert.equal(audio[0].readyMs,87);
});

test("预热握手卡住、断开或失败，只在提交正文之前重连，合成仅计一次",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for (const why of ["timeout","error","close","task_failed","stale"]) {
    const {speaker,sockets,billing,say,audio}=lab(t);
    speaker.warm();
    const [ws]=sockets;
    if (why==="stale") {ws.ready();ws.readyState=3;}
    const p=say();
    if (why==="timeout") t.mock.timers.tick(250);
    else if (why==="error") ws.emit("error",Error("连接失败"));
    else if (why==="close") ws.emit("close");
    else if (why==="task_failed") ws.receive("task_failed");
    ws.ready();
    assert.equal(sockets.length,2,why);
    assert.equal(ws.readyState,3);
    assert.ok(!ws.sent.find(s=>s.event==="task_continue"));
    sockets[1].ready();
    sockets[1].finish();
    await p;
    assert.equal(audio[0].warm,false);
    assert.equal(billing.length,1);
  }
});

test("已提交正文后失败不得重试，不播放不完整音频",async t=>{
  for (const failure of ["error","no-data","invalid","send"]) {
    const {speaker,sockets,billing,audio,say}=lab(t);
    speaker.warm();
    const [ws]=sockets;
    ws.ready();
    if (failure==="send") ws.send=()=>{throw Error("投递未知");};
    const p=say();
    if (failure==="error")ws.emit("error",Error("无响应"));
    if (failure==="no-data")ws.receive("task_finished");
    if (failure==="invalid")ws.receive("task_continued",{audio:"bad!"});
    await assert.rejects(p,LabError);
    ws.finish();
    assert.equal(sockets.length,1);
    assert.equal(ws.readyState,3);
    assert.equal(audio.length,0);
    assert.equal(billing.length,1);
  }
});

test("音色或情绪不一致不能接手预热任务；预热闲置到期不保留连接、不计费",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {speaker,sockets,billing,say}=lab(t);
  speaker.warm();
  sockets[0].ready();
  t.mock.timers.tick(8000);
  assert.equal(sockets[0].readyState,3);
  speaker.warm();
  sockets[1].ready();
  assert.equal(billing.length,0);
  const p=say({style:{tone:"轻快"}});
  assert.equal(sockets[1].readyState,3);
  sockets[2].ready();
  assert.equal(sockets[2].sent[0].voice_setting.emotion,"happy");
  assert.equal(sockets[2].sent[0].voice_setting.speed,1.03);
  sockets[2].finish();
  await p;
  assert.equal(billing.length,1);
});

test("取消等待预热时不降级重连；挂断关闭预热与合成，残留消息不会传到其他通话",async t=>{
  const {speaker,sockets,say,audio,billing}=lab(t);
  const other=lab(t);
  speaker.warm();
  const ctrl=new AbortController();
  const p=say({signal:ctrl.signal});
  ctrl.abort();
  await assert.rejects(p,LabError);
  assert.equal(sockets.length,1);
  const q=say();
  sockets[1].ready();
  speaker.warm();
  other.speaker.warm();
  speaker.close();
  speaker.close();
  await assert.rejects(q,LabError);
  speaker.warm();
  assert.throws(say,LabError);
  assert.equal(sockets.length,3);
  for(const ws of sockets) {
    assert.equal(ws.readyState,3);
    ws.ready();ws.finish();
  }
  assert.equal(audio.length,0);
  assert.equal(billing.length,2);
  assert.equal(other.sockets.length,1);
  other.sockets[0].ready();
  const r=other.say();
  other.sockets[0].finish();
  await r;
  assert.equal(other.audio[0].warm,true);
});

test("握手或流式合成无回执会超时释放，预热失败不会长时间占用",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {speaker,sockets,say,billing,audio}=lab(t);
  speaker.warm();
  t.mock.timers.tick(6000);
  assert.equal(sockets[0].readyState,3);
  assert.equal(billing.length,0);
  const p=say();
  t.mock.timers.tick(15000);
  await assert.rejects(p,LabError);
  assert.equal(sockets[1].readyState,3);
  speaker.warm();
  sockets[2].ready();
  const q=say();
  t.mock.timers.tick(15000);
  await assert.rejects(q,LabError);
  sockets[2].finish();
  assert.equal(sockets[2].readyState,3);
  assert.equal(audio.length,0);
  assert.equal(sockets.length,3);
  assert.equal(billing.length,2);
});

test("正式断句后的两段合成只用同一连接，核对整句前首包不外发，计费只加一次固定额",async t=>{
  const {prepareSpeech}=require("../src/media/audio");
  const {setImmediate:flush}=require("node:timers/promises");
  const {speaker,sockets,billing}=lab(t);
  speaker.warm();
  const [ws]=sockets;
  ws.ready();
  const head="本周日正常开放。",suffix="请问您什么时候过来？",pcm=[];
  const task=prepareSpeech(speaker,head,true);
  await flush();
  assert.deepEqual(ws.sent.slice(1),[{event:"task_continue",text:head}]);
  ws.receive("task_continued",{audio:"2200".repeat(200)});
  task.complete("本周日暂停开放。");
  assert.equal(task.text,undefined);
  await assert.rejects(task.play(new AbortController().signal,()=>assert.fail()),/未核对/);
  task.complete(head+suffix);
  task.complete(head+"不重复提交。");
  await flush();
  assert.deepEqual(ws.sent.slice(2),[{event:"task_continue",text:suffix},{event:"task_finish"}]);
  assert.equal(billing.reduce((sum,row)=>sum+row[1],0),(head.length+suffix.length+12)*1000);
  ws.finish();
  await task.play(new AbortController().signal,buf=>pcm.push(buf[0]));
  assert.deepEqual(pcm,[0x22,0x12]);
  assert.equal(sockets.length,1);
});

test("首段已发后撤销或提前结束都不能重试或发送迟来的后段",async t=>{
  const {setImmediate:flush}=require("node:timers/promises");
  for (const cancel of [true,false]) {
    const {speaker,sockets,billing}=lab(t);
    speaker.warm();
    const [ws]=sockets;
    ws.ready();
    const ctrl=new AbortController();
    let complete;
    const rest=new Promise(resolve=>{complete=resolve;});
    const result=speaker.speak("开始办理前需确认。",ctrl.signal,()=>{},undefined,rest);
    if (cancel) ctrl.abort();
    else ws.finish();
    await assert.rejects(result,LabError);
    complete("另有一个问题。");
    await flush();
    assert.equal(billing.length,1);
    assert.equal(sockets.length,1);
    assert.equal(ws.sent.length,2);
  }
});

test("核对前合成已失败，丢弃已收的半句话并保留错误原因",async t=>{
  const {prepareSpeech}=require("../src/media/audio");
  const {setImmediate:flush}=require("node:timers/promises");
  const {speaker,sockets}=lab(t);
  speaker.warm();
  const [ws]=sockets;
  ws.ready();
  const head="您上次的订单还在。";
  const task=prepareSpeech(speaker,head,true);
  await flush();
  ws.receive("task_continued",{audio:"1200".repeat(200)});
  ws.receive("task_failed");
  await flush();
  task.complete(head+"需要查哪个部分？");
  const frames=[];
  await assert.rejects(task.play(new AbortController().signal,pcm=>frames.push(pcm)),LabError);
  assert.deepEqual(frames,[]);
  assert.equal(sockets.length,1);
});
