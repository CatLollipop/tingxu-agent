"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {tmpdir}=require("node:os");
const {join}=require("node:path");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");
const {usageMeter,LabError}=require("../src/services/config");
const {materials:[card]}=require("./fixtures/mission-model.json");

function plan(events="回答",move="交流",reply="您最近看车最在意哪方面呢？") {
  return {events,move,cue:"客户刚才的表述",reply};
}
const invite=()=>plan("提问:优惠#1","邀约");
function deferred() {
  let finish,fail;
  const result=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  return {result,finish,fail};
}

// 只替换三个外部服务，话轮、资料、岗位权限及播放回执均由真实内核处理。
function setup(t,mode="visit",answers=[invite()],profile=null) {
  const events=[],inputs=[],synthesis=[],records=[];
  const services={
    profile,models:["测试识别","测试理解","测试合成"],meter:{estimatedYuan:()=>5},
    listen(partial) {
      const rec={...deferred(),partial,frames:[],write:chunk=>rec.frames.push(chunk),
        stop(){rec.stopped=true;},cancel(){rec.cancelled=true;}};
      records.push(rec);
      return rec;
    },
    async generate(stage,system,input) {
      inputs.push({stage,input});
      return answers.shift();
    },
    async speak(text,signal,onChunk) {
      synthesis.push(text);
      onChunk(Buffer.from([1,0,2,0]));
    }
  };
  const {receive,close}=session(mode,services,e=>events.push(e));
  t.after(close);
  const last=type=>events.findLast(e=>e.type===type);
  const all=type=>events.filter(e=>e.type===type);
  const say=async text=>{
    receive({type:"text",text});
    await flush();
    assert.equal(last("error"),undefined);
  };
  const ack=(type,id=last("audio").id)=>receive({type,id});
  const play=()=>{ack("play");ack("done");};
  const record=()=>{
    receive({type:"start"});
    receive(Buffer.from([2,0,1,0]));
    return records.at(-1);
  };
  const stop=()=>receive({type:"stop"});
  return {receive,close,last,all,say,ack,play,record,stop,events,inputs,synthesis,records,services};
}

async function connect(t,mode,answers,profile) {
  const p=setup(t,mode,answers,profile);
  p.receive({type:"dial"});
  await flush();
  assert.equal(p.last("tail").id,p.last("audio").id);
  p.play();
  return p;
}

test("接通才主动开场，重复接通不重复播放，也不伪造客户提问",async t=>{
  const p=setup(t);
  p.receive({type:"text",text:"尚未连接"});
  p.receive({type:"start"});
  assert.equal(p.records.length,0);
  assert.equal(p.synthesis.length,0);
  p.receive({type:"dial"});
  p.receive({type:"dial"});
  await flush();
  const opening=p.last("audio");
  assert.match(opening.text,/听序/);
  assert.deepEqual(p.synthesis,[opening.text]);
  assert.equal(p.inputs.length,0);
  assert.equal(p.last("customer"),undefined);
  p.play();
  await p.say(card.question);
  assert.deepEqual(p.inputs[0].input.通话,[["听序",opening.text]]);
  assert.deepEqual(p.inputs[0].input.之前客户,[]);
  assert.equal(p.inputs[0].input.刚才邀请的服务,undefined);
});

test("临时转写只展示，停止录音后等待正式终稿，只用改口后的话决策和合成一次",async t=>{
  const p=await connect(t);
  const rec=p.record();
  rec.partial("我愿意到店");
  p.stop();
  await flush();
  assert.deepEqual(rec.frames,[Buffer.from([2,0,1,0])]);
  assert.equal(rec.stopped,true);
  assert.equal(p.last("partial").value,"我愿意到店");
  assert.equal(p.last("customer"),undefined);
  assert.equal(p.inputs.length,0);
  assert.equal(p.synthesis.length,1);
  rec.finish(card.question);
  await flush();
  assert.equal(p.last("customer").text,card.question);
  assert.deepEqual(p.inputs.map(i=>[i.stage,i.input.客户本句]),[["unified",card.question]]);
  const audio=p.last("audio");
  assert.deepEqual(p.synthesis.slice(1),[audio.text]);
  assert.ok(audio.text.startsWith(card.answer));
  assert.equal(audio.pcm,Buffer.from([1,0,2,0]).toString("base64"));
});

test("同题不同岗位，知识答复相同，只有获准岗位才发出对应邀约",async t=>{
  const only=await connect(t,"answer"),drive=await connect(t,"drive");
  await only.say(card.question);
  await drive.say(card.question);
  assert.equal(only.last("audio").text,card.answer);
  assert.equal(only.inputs[0].input.本轮允许邀请,false);
  assert.match(drive.last("audio").text,/试驾/);
  assert.ok(drive.last("audio").text.startsWith(card.answer));
  for (const p of [only,drive]) {p.ack("play");p.ack("done");}
  assert.equal(only.last("state").intent,"尚未确认");
  assert.equal(drive.last("state").intent,"已邀请试驾，待确认");
  assert.throws(()=>session("other",{},()=>{}),LabError);
});

test("普通接话连续两轮都有声音，先前听到的问话和客户答复一同进入上下文",async t=>{
  const lines=["您平时用车主要跑哪儿呀？","接送家人时，您更在意空间还是舒适度？"];
  const p=await connect(t,"visit",lines.map(line=>plan("回答","交流",line)));
  const opening=p.last("audio").text;
  await p.say("现在方便，您说吧。");
  p.play();
  await p.say("主要接送家人。");
  p.play();
  assert.deepEqual(p.all("audio").slice(1).map(a=>a.text),lines);
  assert.equal(p.all("tail").length,3);
  assert.deepEqual(p.inputs[1].input.通话,[["听序",opening],["客户","现在方便，您说吧。"],["听序",lines[0]]]);
  assert.equal(p.last("state").intent,"尚未确认");
});

test("同意继续聊不能算同意到店，模型误判也不确认意向",async t=>{
  const p=await connect(t,"visit",[plan("接受:到店")]);
  await p.say("可以，您继续说吧。");
  assert.equal(p.inputs[0].input.刚才邀请的服务,undefined);
  assert.equal(p.last("state").intent,"尚未确认");
  assert.equal(p.last("state").pending,"暂无");
  assert.doesNotMatch(p.last("audio").text,/预约/);
});

test("客户没提问也能择机邀请，同一句表达也能选择先聊；同一资料答复可暂缓邀约",async t=>{
  const text="这周末我想亲自看看车里的空间。";
  const now=await connect(t,"visit",[plan("回答","邀约")]);
  const later=await connect(t,"visit",[plan(),plan("提问:优惠#1","交流")]);
  await now.say(text);
  await later.say(text);
  assert.match(now.last("audio").text,/到店/);
  now.play();
  assert.equal(now.last("state").intent,"已邀请到店，待确认");
  assert.doesNotMatch(later.last("audio").text,/到店/);
  later.play();
  await later.say(card.question);
  assert.equal(later.last("audio").text,card.answer);
  assert.equal(later.last("state").intent,"尚未确认");
});

test("客户拒绝时模型仍提议邀约也无效，回答岗位不能借自由文案绕过权限",async t=>{
  const p=await connect(t,"visit",[plan("拒绝:到店","邀约")]);
  await p.say("我不想去店里。");
  assert.doesNotMatch(p.last("audio").text,/愿意到店/);
  p.play();
  assert.equal(p.last("state").intent,"停止推介");
  const q=await connect(t,"answer",[plan("回答","邀约","您想来试驾吗？")]);
  await q.say("刚开始选车。");
  assert.equal(q.all("audio").length,2);
  assert.doesNotMatch(q.last("audio").text,/到店|试驾/);
  q.play();
  assert.equal(q.last("state").intent,"尚未确认");
});

test("无效录音或空终稿恢复原播放，临时同意不打断、不写入、不擅自另开回复",async t=>{
  const p=await connect(t);
  await p.say(card.question);
  const invitation=p.last("audio");
  p.ack("play");
  for (const error of [false,true]) {
    const before=p.all("resume").length;
    const rec=p.record();
    rec.partial("我愿意去");
    p.stop();
    if (error) rec.fail(Error("识别服务中断"));
    else rec.finish("   ");
    await flush();
    assert.equal(p.all("resume").length,before+1);
    assert.equal(p.last("resume").busy,false);
    assert.equal(p.last("cut"),undefined);
    assert.equal(p.all("customer").length,1);
    assert.equal(p.inputs.length,1);
    assert.equal(p.last("audio"),invitation);
  }
  assert.ok(p.last("warning"));
  p.ack("done");
  assert.equal(p.last("state").intent,"已邀请到店，待确认");
});

test("模型仍在处理时客户继续讲，追加的正式终稿保留，过时答复不合成",async t=>{
  const slow=deferred();
  const p=await connect(t,"visit",[slow.result,plan("提问:库存")]);
  await p.say(card.question);
  assert.equal(p.inputs.length,1);
  const extra=p.record();
  extra.partial("还想问");
  p.stop();
  extra.finish("还有现车吗？");
  await flush();
  assert.deepEqual(p.all("customer").map(c=>c.text),[card.question,"还有现车吗？"]);
  assert.equal(p.inputs.length,1);
  slow.finish(invite());
  await flush();
  assert.deepEqual(p.inputs.map(i=>i.input.客户本句),[card.question,"还有现车吗？"]);
  assert.ok(p.inputs[1].input.未完事项.some(([field])=>field==="优惠"));
  assert.equal(p.synthesis.length,2);
  assert.doesNotMatch(p.last("audio").text,/愿意到店/);
  assert.equal(p.last("state").intent,"尚未确认");
});

test("第二段 ASR 先定稿，按客户开口顺序合并后仅决策一次",async t=>{
  const p=await connect(t,"visit",[plan()]);
  const first=p.record();
  p.stop();
  const second=p.record();
  p.stop();
  second.finish("说错了，主要通勤");
  await flush();
  assert.equal(p.inputs.length,0);
  assert.equal(p.last("customer"),undefined);
  first.finish("我平时主要跑长途");
  await flush();
  assert.deepEqual(p.all("customer").map(c=>c.text),["我平时主要跑长途","说错了，主要通勤"]);
  assert.deepEqual(p.inputs.map(i=>i.input.客户本句),["我平时主要跑长途，说错了，主要通勤"]);
  assert.equal(p.synthesis.length,2);
});

test("邀约必须真实完播，明确同意后只记意向，另一通和重开会话互不继承",async t=>{
  const a=await connect(t,"visit",[invite(),plan("接受:到店")]),b=await connect(t);
  await a.say(card.question);
  assert.match(a.last("audio").text,/到店/);
  a.ack("done");
  assert.equal(a.last("state").intent,"尚未确认");
  a.ack("play");
  assert.equal(a.last("state").intent,"邀请未播完");
  a.ack("done");
  assert.equal(a.last("state").intent,"已邀请到店，待确认");
  await a.say("我愿意到店看看。");
  assert.equal(a.last("state").intent,"愿意到店，未办理");
  assert.match(a.last("audio").text,/还没有正式预约/);
  assert.equal(b.last("state").intent,"尚未确认");
  await b.say(card.question);
  assert.deepEqual(b.inputs[0].input.之前客户,[]);
  assert.match(b.last("audio").text,/到店/);
  a.close();
  const fresh=await connect(t);
  assert.equal(fresh.last("state").pending,"暂无");
  assert.equal(fresh.last("state").intent,"尚未确认");
});

test("邀约打断后，迟到的完播回执和下一句同意不能补记成功",async t=>{
  const p=await connect(t,"visit",[invite(),plan("接受:到店")]);
  await p.say(card.question);
  const id=p.last("audio").id;
  p.ack("play",id);
  p.ack("abort",id);
  p.ack("done",id);
  assert.equal(p.last("state").intent,"邀请未播完");
  await p.say("我愿意到店看看。");
  p.ack("done",id);
  assert.equal(p.inputs.length,2);
  assert.equal(p.inputs[1].input.刚才邀请的服务,undefined);
  assert.equal(p.last("state").intent,"邀请未播完");
  assert.doesNotMatch(p.last("state").pending,/意向待核实/);
});

test("重置取消录音，迟到的正式终稿不得启动旧会话的模型或播放",async t=>{
  const p=await connect(t);
  const waiting=p.record();
  p.stop();
  const active=p.record();
  p.receive({type:"hangup"});
  assert.equal(waiting.cancelled,true);
  assert.equal(active.cancelled,true);
  const count=p.events.length;
  waiting.finish(card.question);
  active.partial("这是挂断之后的临时稿");
  active.finish(card.question);
  p.receive({type:"text",text:card.question});
  await flush();
  assert.equal(p.events.length,count);
  assert.equal(p.inputs.length,0);
  assert.equal(p.synthesis.length,1);
});

test("挂断后迟到的模型决策不得触发合成或推送消息",async t=>{
  const slow=deferred();
  const p=await connect(t,"visit",[slow.result]);
  await p.say(card.question);
  assert.equal(p.inputs.length,1);
  p.close();
  const count=p.events.length;
  slow.finish(invite());
  await flush();
  assert.equal(p.events.length,count);
  assert.equal(p.synthesis.length,1);
});

test("沿用旧账本，跨页面和重启累计超过十元后仍可对练，只展示估算费用",async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),"tingxu-lab-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"fake.jsonl");
  fs.writeFileSync(path,'{"at":1,"kind":"TTS","amount":9940000}\n');
  const a=usageMeter(path),b=usageMeter(path);
  a.record("ASR",60000);
  assert.equal(b.estimatedYuan(),10);
  b.record("LLM",60000);
  assert.equal(a.estimatedYuan(),10.06);
  const p=setup(t);
  p.services.meter=usageMeter(path);
  p.services.meter.record("TTS",30000);
  p.receive({type:"dial"});
  await flush();
  p.play();
  await p.say(card.question);
  assert.equal(p.all("audio").length,2);
  assert.equal(p.last("state").estimatedYuan,10.09);
  assert.equal(Object.hasOwn(p.last("state"),"balance"),false);
});

test("拒绝非法估算金额，账本损坏时不追加记录",t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),"tingxu-lab-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"fake.jsonl"),a=usageMeter(path);
  assert.equal(a.estimatedYuan(),0);
  for (const amount of [-1,0,1.5,NaN,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>a.record("TTS",amount),LabError);
  assert.equal(a.estimatedYuan(),0);
  fs.appendFileSync(path,'{"amount":-10000000}\n');
  assert.throws(()=>a.record("ASR",1),/账本异常/);
  assert.equal(fs.readFileSync(path,"utf8").trim().split("\n").length,1);
});

test("合成首片可以开播，尾片到达前不接受完播，主动打断后丢弃旧片与旧异常",async t=>{
  const p=await connect(t);
  let cancel,late;
  p.services.speak=(text,signal,onChunk)=>new Promise((resolve,reject)=>{
    cancel=signal;
    onChunk(Buffer.from([1,0]));
    late=()=>{onChunk(Buffer.from([2,0]));reject(Error("过期合成"));};
  });
  await p.say(card.question);
  p.ack("play");
  p.ack("done");
  assert.equal(p.last("state").intent,"邀请未播完");
  p.ack("abort");
  assert.equal(cancel.aborted,true);
  late();
  await flush();
  assert.equal(p.last("chunk"),undefined);
  assert.equal(p.all("tail").length,1);
  assert.equal(p.last("error"),undefined);
});

test("本机服务不提供连接配置或任意文件，非同源站点不能发起付费对练",t=>{
  const {serverFor}=require("../tools/voice-lab/server");
  const server=serverFor({meter:{estimatedYuan:()=>0}});
  // 直接调用 HTTP 与升级处理器，不在本机开放测试端口。
  t.mock.method(server,"address",()=>({port:18763}));
  const host="127.0.0.1:18763";
  function get(url) {
    const res={writeHead(status,headers) {this.status=status;this.headers=headers;return this;},end(){}};
    server.emit("request",{url,headers:{host},method:"GET"},res);
    return res;
  }
  assert.equal(get("/config.js").status,404);
  assert.equal(get("/../package.json").status,404);
  const root=get("/");
  assert.equal(root.status,200);
  assert.match(root.headers["Content-Security-Policy"],/frame-ancestors 'none'/);
  const socket={destroy:t.mock.fn()};
  server.emit("upgrade",{url:"/talk/visit",headers:{host,origin:"http://other.invalid"}},socket,Buffer.alloc(0));
  assert.equal(socket.destroy.mock.callCount(),1);
});

const {profileFor,factLine}=require("../src/services/profile");
const sample=profileFor({
  tenant:"示例汽车",name:"本机测试",opening:"您好，这是本次语音演练。",asr:"阿里云 / 实时语音识别",
  llm:"DeepSeek / V4",max:300,wait:5,
  prompt:["## 业务流程","先了解车型","## 业务背景","车型 | 上市 | 价格 | 现金 | 置换 | 配置 | 金融 | 保养 |",
    "|---|---|---|---|---|---|---|---|","| 青松（七座） | 2026 | 21 万 | — | / | — | / | — |",
    "| 雪莲（五座） | 2026 | 19 万 | — | / | — | / | — |","## 禁止与边界","禁止承诺价格。",
    "## 参考话术","示例中的客户说法不能当事实。"].join("\n")
});

test("租户快照覆盖练习开场和业务资料，不向模型发送参考对话中的客户原话",async t=>{
  assert.equal(sample.rows.length,2);
  assert.doesNotMatch(sample.instructions,/示例中的客户说法/);
  const p=await connect(t,"visit",[plan("回答","交流","您好，我是销售顾问，您看哪款？"),
    {...plan("提问:价格#1"),product:1,field:"价格"}],sample);
  assert.equal(p.last("audio").text,sample.opening);
  await p.say("喂，您好。");
  assert.doesNotMatch(p.last("audio").text,/我是|销售顾问/);
  p.play();
  await p.say("青松指导价多少？");
  assert.match(p.last("audio").text,/21 万/);
  assert.equal(p.inputs[0].input.资料,undefined);
});

test("不同车型、非表内编号及落地总价不套用指导价",()=>{
  const selection={product:1,field:"价格"};
  assert.equal(factLine(sample,selection,"我想了解雪莲的价格。"),"");
  assert.equal(factLine(sample,selection,"落地多少？"),"");
  assert.equal(factLine(sample,{...selection,product:12}),"");
});

test("邀约确认后才问城市，明确城市后收尾，不进行预约或宣称已办理",async t=>{
  const p=await connect(t,"visit",[plan("回答","邀约"),plan("接受:到店","收尾"),plan("回答;城市=成都")],sample);
  await p.say("我周末有空，想去试一下。");p.play();
  await p.say("我愿意到店看看。");
  assert.match(p.last("audio").text,/城市/);
  p.play();
  assert.equal(p.last("state").ended,false);
  await p.say("我在成都。");
  assert.doesNotMatch(p.last("audio").text,/已登记|已预约|联系您/);
  p.play();
  assert.equal(p.last("state").ended,true);
});
