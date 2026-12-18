"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createVoiceStage}=require("../src/replay/voice-stage.js");
const {stagedPcm}=require("../src/replay/staged-pcm.js");
const {openGuide}=require("../tools/guide.js");

function fixture() {
  let t=0;
  const log=[];
  const stage=createVoiceStage(e=>log.push(e),"speaker-v1");
  const pcm=stagedPcm({profile:"speaker-v1",now:()=>t,limit:2000,ttl:1000,
    report:(event,data)=>log.push({event,...data})});
  const offer=()=>{
    stage.begin(3);
    stage.prepare({speechId:3,questionId:2},{mode:"share",city:"杭州",storeId:"x",text:"河畔店"});
    return pcm.open(log.at(-1));
  };
  const turn={kind:"answer",speechId:3,job:{city:"杭州",storeId:"x"},text:"河畔店"};
  function commit() {
    stage.seal({speechId:3,previousId:2});
    return {type:"speak",id:5,speechId:3,text:turn.text,kind:turn.kind,...stage.finish(3,turn)};
  }
  return {stage,pcm,log,offer,turn,commit,time:ms=>{t=ms;}};
}
test("预合成只写独立候选，终稿授权只可使用一次，流式尾包沿用同一编号",()=>{
  const f=fixture(),sink=f.offer();
  sink.write(Buffer.alloc(960,5));
  assert.equal(f.stage.finish(3,f.turn),undefined);
  assert.equal(f.pcm.consume(f.log[0]),null);
  assert.equal(f.log.length,1);
  const e=f.commit(),handoff=f.pcm.consume(e);
  assert.ok(handoff);
  assert.equal(f.pcm.consume(e),null);
  const stream=handoff.read();
  assert.equal(stream.available,960);assert.equal(stream.flushed,false);
  sink.write(Buffer.alloc(300,6));sink.end(1260);
  assert.equal(stream.available,1260);assert.equal(stream.flushed,true);
  assert.equal(stream.pcm[959],5);assert.equal(stream.pcm[960],6);
  assert.equal(f.pcm.consume(e),null);
});
test("语义、门店、声段、问句、原文、合成版本有一项变化都不能复用",()=>{
  for (const mutation of [
    f=>f.turn.kind="unknown", f=>f.turn.job.city="深圳", f=>f.turn.job.storeId="y",
    f=>f.turn.speechId=4, f=>f.turn.text="河畔店！", f=>f.stage.seal({speechId:3,previousId:9})
  ]) {
    const f=fixture();f.offer();mutation(f);
    assert.equal(f.commit().candidateId,undefined);
    assert.ok(f.log.some(e=>e.type==="dropAudio"));
  }
  for(const delta of [{profile:"speaker-v2"},{kind:"unknown"},{text:"其他店"},{speechId:2},{id:-1}]) {
    const f=fixture(),sink=f.offer();sink.write(Buffer.alloc(960));sink.end(960);
    assert.equal(f.pcm.consume({...f.commit(),...delta}),null);
  }
});
test("取消、过期、损坏、溢出、失败和迟到候选都不能进入播放",()=>{
  for (const lose of [
    (s,f)=>f.pcm.drop(1,"revision"), (s,f)=>f.time(1001), s=>s.write(Buffer.alloc(3)),
    s=>s.write(Buffer.alloc(2200)),s=>s.end(1258),s=>s.fail(),(s,f)=>f.pcm.close()
  ]) {
    const f=fixture(),s=f.offer();s.write(Buffer.alloc(320));lose(s,f);
    s.write(Buffer.alloc(960));s.end(1280);
    assert.equal(f.pcm.consume(f.commit()),null);
    assert.ok(!f.log.some(e=>e.event==="used"));
  }
  const f=fixture(),s=f.offer(),ticket=f.pcm.consume(f.commit());
  assert.equal(ticket.read(),undefined);
  f.time(351);
  assert.equal(ticket.read(),null);
  s.write(Buffer.alloc(960));s.end(960);
  assert.equal(ticket.read(),null);
});
test("候选交接后，撤销会清空旧流，迟到尾包不能恢复",()=>{
  const f=fixture(),s=f.offer();s.write(Buffer.alloc(960,8));
  const ticket=f.pcm.consume(f.commit()),stream=ticket.read();
  ticket.cancel();s.write(Buffer.alloc(640,1));s.end(1600);
  assert.ok(stream.failed);assert.ok(stream.pcm.every(b=>b===0));
  assert.equal(stream.available,960);
});
test("挂断或新一段开口后才返回的追问不能再申请合成",async()=>{
  for(const event of [{type:"hangup"},{type:"sound",speechId:2},{type:"quiet",speechId:1}]) {
    const log=[],receive=openGuide(null,e=>log.push(e),true,true,true,{profile:"v"});
    await receive({type:"partial",speechId:1,text:"您店"});
    await new Promise(setImmediate);
    const request=log.find(e=>e.type==="model");
    await receive(event);
    await receive({type:"result",id:request.id,text:"请问您在哪个城市？"});
    await new Promise(setImmediate);
    assert.ok(!log.some(e=>["prepareAudio","speak"].includes(e.type)));
  }
});
test("仅临时稿完成了候选，客户取消后撤销音频且不能播出",async()=>{
  const log=[];
  const receive=openGuide(null,e=>{
    log.push(e);
    if(e.type==="model") queueMicrotask(()=>receive({type:"result",id:e.id,text:e.purpose==="wording" ?
      "您在哪个城市？":JSON.stringify({intent:"cancel",city:"",district:"",any:false})}));
  },true,true,true,{profile:"v"});
  await receive({type:"partial",speechId:1,text:"您店"});
  await new Promise(setImmediate);
  assert.equal(log.filter(e=>e.type==="prepareAudio").length,1);
  assert.ok(!log.some(e=>e.type==="speak"));
  await receive({type:"final",speechId:1,text:"不用查了"});
  assert.equal(log.filter(e=>e.type==="dropAudio").length,1);
  assert.ok(!log.some(e=>e.type==="speak"));
});
