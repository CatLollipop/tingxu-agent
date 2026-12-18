"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {replay} = require("../tools/timed-guide.js");
const {openGuide} = require("../tools/guide.js");

const store = {id:"s1", city:"武汉", district:"武昌", name:"云梯店", address:"武昌区明月街七号"};
const question = "武汉门店在哪里？", cancel = "地址就算了，今天不找了";
const find = JSON.stringify({intent:"find", city:store.city, district:"", any:false});
const withdraw = JSON.stringify({intent:"cancel", city:"", district:"", any:false});
const wording = "可以去{name}，在{address}。";
const answer = wording.replace("{name}",store.name).replace("{address}",store.address);

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),"tingxu-media-race-"));
  t.after(() => fs.rmSync(folder,{recursive:true,force:true}));
  const file = path.join(folder,"stores.json");
  fs.writeFileSync(file, JSON.stringify([store]));
  return {folder,file,output:path.join(folder,"replayed")};
}

for (const playing of [false,true]) {
  test("只有新终稿时立即撤销旧音，不能等模型返回 · " + (playing ? "正在播" : "待播"), async t => {
    const {folder,file,output} = fixture(t);
    // 8k 单声道每毫秒 16 字节。低电平上行不触发本地 VAD，终稿落在整帧边界。
    const cutoff = 220, packetAt = playing ? 60 : 320;
    const voice = Buffer.alloc(360*16,0x41);
    const pending = {topic:"store", city:store.city, district:null, any:false, storeId:store.id};
    const events = [
      {action:"vendor",event:"final",when:20,text:question},
      {action:"llmRequest",id:1,when:20,purpose:"understand",data:{pending:null,previous:"",text:question}},
      {action:"llmResult",id:1,when:30,text:find},
      {action:"llmRequest",id:2,when:30,purpose:"wording",data:{mode:"share",city:store.city,district:null}},
      {action:"llmResult",id:2,when:40,text:wording},
      {action:"speech",id:1,when:40,speechId:1,kind:"answer",text:answer},
      {action:"packet",id:1,when:packetAt,size:voice.length},
      {action:"vendor",event:"flush",id:1,when:packetAt+1,bytes:voice.length},
      {action:"vendor",event:"final",when:cutoff,text:cancel},
      {action:"llmRequest",id:3,when:cutoff,purpose:"understand",data:{pending,previous:"",text:cancel}},
      {action:"llmResult",id:3,when:cutoff+260,text:withdraw}
    ].sort((a,b) => a.when-b.when);
    fs.writeFileSync(path.join(folder,"events.jsonl"),events.map(e=>JSON.stringify(e)).join("\n")+"\n");
    fs.writeFileSync(path.join(folder,"customer.pcm"),Buffer.alloc(700*16,1));
    fs.writeFileSync(path.join(folder,"tts1.pcm"),voice);

    const log = await replay(folder,file,output);
    const down = fs.readFileSync(path.join(output,"down.pcm"));
    assert.equal(log.some(e => e.action === "vadStart"), false);
    assert.equal(log.filter(e => e.action === "speech" && e.text === answer).length, 1);
    assert.equal(down.subarray(0,cutoff*16).includes(0x41), playing);
    assert.ok(down.subarray(cutoff*16).every(b => b === 0), "新终稿到达后仍写入被撤销的音频");
    assert.equal(log.filter(e => e.action === "play").length, playing ? 1 : 0);
    assert.equal(log.some(e => e.action === "done"), false);
    assert.deepEqual(log.findLast(e => e.action === "state").delivered, []);
  });
}

test("改口终稿已到、模型尚未返回，旧完播回执不能登记交付", async t => {
  const {file} = fixture(t);
  const events = [];
  let notify;
  const waiting = new Promise(resolve => {notify = resolve;});
  const receive = openGuide(file, e => {
    events.push(e);
    if (e.type !== "model") return;
    if (e.input.text === cancel) return notify(e.id);
    return receive({type:"result",id:e.id,text:e.purpose === "understand" ? find : wording});
  });
  await receive({type:"final",speechId:1,text:question});
  const {id} = events.find(e => e.type === "speak");
  await receive({type:"play",id});
  const pending = receive({type:"final",speechId:2,text:cancel});
  const requestId = await waiting;
  await receive({type:"done",id});
  await receive({type:"result",id:requestId,text:withdraw});
  await pending;
  const last = events.findLast(e => e.type === "state");
  assert.deepEqual(last.delivered, []);
  assert.deepEqual(last.pending, []);
  assert.equal(events.filter(e => e.type === "speak").length, 1);
});
