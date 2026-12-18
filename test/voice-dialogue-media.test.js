"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");
const {LabError}=require("../src/services/config");

function setup(t,{behavior={},decide,speak}={}) {
  t.mock.timers.enable({apis:["setTimeout","Date"]});
  const events=[],calls=[],heard=[],drafts=[],audio=[];
  const brain={
    behavior:{protectOpening:true,protectClosing:true,silenceSec:5,waitSec:17,maxSec:120,
      reminders:["提醒一","提醒二"],silenceEnd:"无应答结束",...behavior},
    opening:"开场",
    prepare:async(text,signal,prosody)=>{drafts.push({text,signal,prosody});return {text};},
    decide:async(text,options)=>{
      calls.push({text,...options});
      return decide?decide(text,options):{text:"答复",info:"继续",prepared:!!options.draft};
    },
    played:(...args)=>heard.push(args),
    progress:()=>({intent:"测试中",pending:"暂无"})
  };
  const {receive,close}=session("studio",{
    models:"模拟",scenarios:[{name:"甲"},{name:"乙"}],defaults:{},meter:{estimatedYuan:()=>0},
    openStudio(msg){if (msg.bad) throw new LabError("草稿错误");return brain;},
    speak:speak|| (async(text,signal,chunk)=>chunk(Buffer.from([1,0]))),
    listen(partial){
      const seg={partial,stop(){this.stopped=true;},cancel(){this.cancelled=true;},write(){}};
      seg.result=new Promise(resolve=>{seg.final=resolve;});
      audio.push(seg);
      return seg;
    }
  },e=>events.push(e));
  t.after(close);
  const last=type=>events.findLast(e=>e.type===type);
  const ack=(type,id=last("audio").id)=>receive({type,id});
  const done=()=>{ack("play");ack("done");};
  const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
  const dial=async()=>{receive({type:"dial"});await flush();};
  const text=async text=>{receive({type:"text",text});await flush();};
  const start=inputId=>{
    receive({type:"start",inputId,previewAtPause:true});
    receive(Buffer.alloc(320));
    return audio.at(-1);
  };
  const stop=(inputId,prosody)=>receive({type:"stop",inputId,prosody});
  return {events,calls,heard,drafts,last,ack,done,tick,dial,text,start,stop,receive};
}

test("新工作台握手不加载旧岗位；错误草稿可重试；开场收齐插话等完播再判断",async t=>{
  const p=setup(t);
  assert.equal(require.cache[require.resolve("../src/legacy/outbound")],undefined);
  assert.deepEqual(p.last("hello"),{type:"hello",models:"模拟",scenarios:[{name:"甲"},{name:"乙"}],defaults:{}});
  p.receive({type:"dial",bad:true});
  assert.equal(p.last("briefError").message,"草稿错误");
  assert.equal(p.last("dialReady"),undefined);
  await p.dial();
  assert.equal(p.last("audio").protected,true);
  p.ack("done");
  p.ack("play");
  await p.text("第一句");
  const rec=p.start(2);
  p.stop(2);
  p.ack("done",55);
  assert.equal(p.last("cut"),undefined);
  assert.equal(p.calls.length,0);
  p.ack("done");
  assert.equal(p.calls.length,0);
  rec.final("第二句");
  await flush();
  assert.deepEqual(p.heard,[["开场","done","opening"]]);
  assert.equal(p.calls.length,1);
  assert.equal(p.calls[0].text,"第一句，第二句");
  assert.equal(p.calls[0].overlap,true);
  assert.equal(p.calls[0].openingOverlap,true);
  assert.equal(p.last("audio").protected,false);
  assert.equal(p.last("audio").text,"答复");
});

test("受保护开场播完后才来的终稿携带起采时标记，下一句不沿用",async t=>{
  const p=setup(t);
  await p.dial();
  p.ack("play");
  const rec=p.start(1);
  p.ack("done");
  assert.equal(p.calls.length,0);
  p.stop(1);
  rec.final("您先说。");
  await flush();
  assert.equal(p.calls[0].openingOverlap,true);
  assert.equal(p.calls[0].overlap,true);
  assert.equal(p.last("cut"),undefined);
  p.done();
  await p.text("需要办理什么手续？");
  assert.equal(p.calls[1].openingOverlap,false);
  assert.equal(p.calls[1].overlap,false);
});

test("开场可打断时仅正式转写能撤销；旧回执不污染下一句",async t=>{
  const p=setup(t,{behavior:{protectOpening:false}});
  await p.dial();
  p.ack("play");
  const id=p.last("audio").id;
  const rec=p.start(1);
  rec.partial("我说话了",true);
  p.stop(1);
  await p.tick(9000);
  assert.equal(p.last("cut"),undefined);
  assert.equal(p.last("state").ended,false);
  rec.final("我说话了");
  await flush();
  assert.equal(p.last("cut").id,id);
  p.ack("done",id);
  assert.equal(p.calls[0].overlap,true);
  p.done();
  assert.deepEqual(p.heard,[["开场","interrupted","opening"],["答复","done","reply"]]);
});

test("等待从每次完播开始；空音只暂缓，无应答逐次提醒后播放受保护的结束语",async t=>{
  const p=setup(t);
  await p.dial();
  p.ack("play");
  await p.tick(5000);
  assert.equal(p.last("audio").text,"开场");
  p.ack("done");
  await p.tick(4500);
  const rec=p.start(4);
  p.stop(4);
  await p.tick(1300);
  assert.equal(p.last("audio").text,"开场");
  rec.final("");
  await flush();
  await p.tick(1);
  for (const title of ["提醒一","提醒二"]) {
    assert.equal(p.last("audio").text,title);
    p.done();
    await p.tick(4999);
    assert.equal(p.last("audio").text,title);
    await p.tick(1);
  }
  assert.equal(p.last("audio").text,"无应答结束");
  assert.equal(p.last("audio").protected,true);
  p.ack("play");
  await p.text("晚到的发言");
  assert.equal(p.last("customer").text,"晚到的发言");
  assert.equal(p.calls.length,0);
  assert.equal(p.last("state").ended,false);
  p.ack("done");
  assert.equal(p.last("state").ended,true);
  assert.deepEqual(p.heard.at(-1),["无应答结束","done","closing"]);
  const count=p.events.length;
  await p.text("迟到");
  assert.equal(p.events.length,count);
});

test("客户有效回应重置提醒，从零次提醒到允许打断的结束语都可配置",async t=>{
  const p=setup(t,{behavior:{protectClosing:false,reminders:[]}});
  await p.dial();
  p.done();
  await p.tick(5000);
  p.ack("play");
  const closing=p.last("audio");
  assert.equal(closing.kind,"closing");
  assert.equal(closing.protected,false);
  await p.text("还有一个问题");
  p.ack("done",closing.id);
  assert.equal(p.last("state").ended,false);
  assert.deepEqual(p.heard.at(-1),["无应答结束","interrupted","closing"]);
  assert.equal(p.last("audio").kind,"reply");
  p.done();
  await p.tick(5000);
  assert.equal(p.last("audio").kind,"closing");
  p.done();
  assert.equal(p.last("state").ended,true);
});

test("半句短等、请求稍等及有效答复后的常规等待分别计时",async t=>{
  const p=setup(t,{decide:text=>text==="继续"?{text:"答复"}:{hold:text}});
  await p.dial();
  p.done();
  for (const [text,ms] of [["fragment",2600],["wait",17000],["继续",5000]]) {
    await p.text(text);
    if (text==="继续") p.done();
    const before=p.last("audio");
    await p.tick(ms-1);
    assert.equal(p.last("audio"),before);
    await p.tick(1);
    assert.equal(p.last("audio").text,"提醒一");
    p.done();
  }
});

test("自然收尾只记录保护期发言，手动挂断立即生效",async t=>{
  const p=setup(t,{decide:()=>({text:"再见",ending:true})});
  await p.dial();
  p.done();
  await p.text("结束");
  const closing=p.last("audio");
  assert.equal(closing.kind,"closing");
  p.ack("play");
  await p.text("听到了");
  assert.equal(p.calls.length,1);
  p.receive({type:"hangup"});
  p.ack("done");
  await p.tick(120000);
  assert.deepEqual(p.heard.at(-1),["再见","interrupted","closing"]);
  assert.equal(p.last("audio"),closing);
});

test("语音预判只在正式终稿一致时复用；声学信息受约束，改口撤销",async t=>{
  const p=setup(t);
  await p.dial();
  p.done();
  const text="我要先核对一下资料";
  for (const final of [text+"。","我不用核对了"]) {
    const rec=p.start(2);
    rec.partial(text,true);
    p.receive({type:"pause",inputId:2,prosody:{durationMs:1520}});
    await flush();
    assert.equal(p.drafts.at(-1).text,text);
    const count=p.calls.length;
    p.stop(2,{energyDb:-32.2,意向:"其他"});
    assert.equal(p.calls.length,count);
    rec.final(final);
    await flush();
    const c=p.calls.at(-1);
    assert.equal(c.overlap,false);
    assert.deepEqual(c.prosody,{energyDb:-32});
    assert.deepEqual(c.draft,final.startsWith(text)?{text}:null);
    assert.equal(p.last("synth").prepared,!!c.draft);
    p.done();
  }
});

test("合成挂起时有限退出，迟到音频无效",async t=>{
  let later;
  const p=setup(t,{speak:(_text,_signal,chunk)=>new Promise(resolve=>{later=()=>{chunk(Buffer.alloc(2));resolve();};})});
  await p.dial();
  await p.tick(16001);
  assert.equal(p.last("state").ended,true);
  assert.match(p.last("error").message,/合成超时/);
  later();
  await flush();
  assert.equal(p.last("audio"),undefined);
  assert.deepEqual(p.heard,[]);
});

test("无完播回执不当作完成，最长通话时间覆盖合成和播放",async t=>{
  for (const limit of [false,true]) {
    await t.test(limit?"超时限":"缺回执",async sub=>{
      const p=setup(sub,{behavior:{maxSec:limit?4:120}});
      await p.dial();
      p.ack("play");
      await p.tick(7000);
      assert.equal(p.last("state").limit,limit);
      assert.equal(p.last("state").ended,true);
      assert.deepEqual(p.heard,[["开场","interrupted","opening"]]);
      if (!limit) assert.match(p.last("error").message,/播放回执/);
    });
  }
});

test("受保护结束语时改口，终稿和仍在识别的情况都保留人工复核标记，不继续业务",async t=>{
  for (const final of [true,false]) {
    await t.test(final?"已定稿":"未定稿",async sub=>{
      const p=setup(sub,{decide:()=>({text:"确认完毕，再见。",ending:true})});
      await p.dial();
      p.done();
      await p.text("好的");
      p.ack("play");
      const rec=p.start(12);
      p.stop(12);
      if (final) {
        rec.final("等等，不用了");
        await flush();
        assert.equal(p.last("customer").text,"等等，不用了");
        assert.equal(p.last("state").review,true);
        await p.text("我改主意了");
      }
      p.ack("done");
      assert.equal(p.last("state").ended,true);
      assert.equal(p.last("state").review,true);
      assert.match(p.last("state").intent,/待复核/);
      assert.match(p.last("state").pending,/暂停采用此前许可/);
      assert.match(p.last("warning").message,/不沿用此前许可/);
      if (!final) {
        assert.equal(rec.cancelled,true);
        rec.final("不同意");
        await flush();
      }
      assert.equal(p.calls.length,1);
      assert.equal(p.last("cut"),undefined);
      assert.deepEqual(p.heard.at(-1),["确认完毕，再见。","done","closing"]);
    });
  }
});

test("上次决策仍在途时追加输入，一起处理且忽略已中止请求的迟到错误",async t=>{
  let reject;
  const p=setup(t,{decide:text=>text==="先等等"?new Promise((_,fail)=>{reject=fail;}):{text:"更新答复"}});
  await p.dial();
  p.done();
  await p.text("先等等");
  await p.text("我补充一下");
  assert.equal(p.calls[0].signal.aborted,true);
  assert.equal(p.calls[1].text,"先等等，我补充一下");
  assert.equal(p.last("audio").text,"更新答复");
  reject(new Error("迟到的网络失败"));
  await flush();
  assert.equal(p.last("error"),undefined);
  assert.equal(p.last("state").ended,false);
});

test("开始说第二句话时第一句的结果才到，等正式终稿，不能抢在客户前面播放结束语",async t=>{
  let resolve;
  const p=setup(t,{decide:text=>text==="好"?new Promise(done=>{resolve=done;}):{text:"继续答复"}});
  await p.dial();
  p.done();
  await p.text("好");
  const rec=p.start(3);
  resolve({text:"再见",ending:true});
  await flush();
  assert.equal(p.last("audio").kind,"opening");
  p.stop(3);
  rec.final("还有问题");
  await flush();
  assert.equal(p.last("audio").text,"继续答复");
  assert.equal(p.calls[1].text,"还有问题");
  assert.equal(p.last("state").ended,false);
});

// 服务端保护不足以保证实际播放。驱动原始页面脚本，检查麦克风和打字都不会停掉受保护的下行。
test("浏览器开场与收尾保护不暂停播放，仍上传语音和文字，可手动挂机、切换岗位",async()=>{
  const fs=require("node:fs"),vm=require("node:vm");
  const {createVad}=require("../src/client/vad");
  const elements=new Map(),listeners={},sent=[],contexts=[],sources=[];
  let connection,port;
  const node=()=>({dataset:{},children:[],append(el){el.parentElement=this;this.children.push(el);},
    replaceChildren(){this.children=[];},setAttribute(){},querySelectorAll:()=>[]});
  const el=id=>{if (!elements.has(id)) elements.set(id,node());return elements.get(id);};
  const browser={createVad,atob,performance,location:{host:"localhost"},
    document:{getElementById:el,createElement:node,body:node()},
    window:{addEventListener(name,fn){listeners[name]=fn;},
      tingxuStudio:{init(){},end(){},begin(){},status(){},typing:()=>false,snapshot:()=>({})}},
    WebSocket:class {
      static OPEN=1;
      constructor(url){connection=this;this.url=url;this.readyState=1;}
      send(data){if (typeof data==="string") sent.push(JSON.parse(data));}
      close(){this.readyState=3;}
    },
    AudioContext:class {
      constructor(){contexts.push(this);}
      currentTime=0;
      async resume(){this.state="running";}
      async suspend(){this.state="suspended";}
      audioWorklet={async addModule(){}};
      createMediaStreamSource(){return {connect:n=>n,disconnect(){}};}
      createBuffer(){return {duration:1,getChannelData:()=>new Float32Array(1)};}
      createBufferSource(){
        const source={start(){},connect(){},stop(){this.stopped=true;},disconnect(){}};
        sources.push(source);
        return source;
      }
    },
    AudioWorkletNode:class {constructor(){this.port=port={close(){}};} connect(){} disconnect(){}},
    navigator:{mediaDevices:{async getUserMedia(){return {getAudioTracks:()=>[{}],getTracks:()=>[]};}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/client/client"),"utf8"),browser);
  const emit=(type,fields={})=>connection.onmessage({data:JSON.stringify({type,...fields})});
  const speech=Int16Array.from({length:320},(_,i)=>2000*Math.sin(2*Math.PI*175*i/8000));
  const silent=new Int16Array(320);
  const frame=pcm=>port.onmessage({data:{pcm,endTime:0}});
  assert.equal(connection.url,"ws://localhost/studio/session");
  emit("hello");
  await el("mic").onclick();
  emit("dialReady",{name:"小序"});
  emit("audio",{id:1,kind:"opening",protected:true,pcm:"AAA=",rate:24000,text:"开场"});
  emit("tail",{id:1});
  for (let i=0;i<24;i++) frame(i<8?speech:silent);
  assert.equal(contexts[0].state,"running");
  assert.ok(sent.some(e=>e.type==="stop"));
  el("message").value="您好";
  el("form").onsubmit({preventDefault(){}});
  assert.equal(sent.at(-1).type,"text");
  assert.ok(!sources[0].stopped);
  sources[0].onended();
  assert.equal(el("history").children[0].children[0].textContent,"小序 · 已播完");
  assert.deepEqual(sent.at(-1),{type:"done",id:1});
  // 客户在首包合成之前就已开口时，下行同样必须恢复。
  for (let i=0;i<5;i++) frame(speech);
  assert.equal(contexts[0].state,"suspended");
  emit("audio",{id:2,kind:"closing",protected:true,pcm:"AAA=",rate:24000,text:"收尾"});
  await flush();
  assert.equal(contexts[0].state,"running");
  assert.deepEqual(sent.at(-1),{type:"play",id:2});
  el("mic").onclick();
  assert.equal(sent.at(-1).type,"hangup");
  assert.ok(sources[1].stopped);
  const old=connection;
  listeners["studio:scenario"]();
  assert.notEqual(old,connection);
  assert.equal(connection.url,"ws://localhost/studio/session");
  assert.equal(el("history").children.length,0);
});

test("识别服务提前结束也要等客户真实停录再恢复播音，不拿提前终稿作答",async t=>{
  const p=setup(t,{behavior:{protectOpening:false}});
  await p.dial();
  p.ack("play");
  const rec=p.start(1);
  rec.final("提前结束的识别");
  await flush();
  assert.equal(p.last("resume"),undefined);
  p.stop(1);
  assert.equal(p.last("resume").inputId,1);
  assert.match(p.last("warning").message,/提前结束/);
  assert.equal(p.calls.length,0);
  p.ack("done");
  await p.tick(5000);
  assert.equal(p.last("audio").text,"提醒一");
});

test("输入积压有提示，不会因旧回执晚到导致浏览器一直被暂停",async t=>{
  const p=setup(t);
  await p.dial();
  p.done();
  const records=[];
  for (let i=1;i<=4;i++) {
    records.push(p.start(i));
    p.stop(i);
  }
  p.start(5);
  p.stop(5);
  assert.match(p.last("warning").message,/未录入/);
  for (const record of records.reverse()) record.final("");
  await flush();
  assert.equal(p.last("resume").inputId,5);
  assert.equal(p.calls.length,0);
  await p.tick(5000);
  assert.equal(p.last("audio").text,"提醒一");
});
