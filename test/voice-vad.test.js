"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const {createVad}=require("../src/client/vad");

const silent=new Int16Array(320);
function tone(amplitude,hz=175) {
  return Int16Array.from(silent,(_,i)=>amplitude*Math.sin(2*Math.PI*hz*i/8000));
}
const speech=tone(2000);
function noiseSource(amplitude) {
  let seed=135;
  return ()=>Int16Array.from(silent,()=>{
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    return amplitude*(seed/2147483648-1);
  });
}
function idle(event) {
  assert.equal(event.start,false);
  assert.equal(event.end,false);
  assert.equal(event.active,false);
  assert.deepEqual(event.frames,[]);
  assert.ok(event.level>=0 && event.level<=1);
}

test("浏览器无需打包即可使用，错误采样帧显式拒绝",()=>{
  const browser={Int16Array};
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/client/vad"),"utf8"),browser);
  const vad=browser.createVad();
  assert.equal(vad.push(silent).level,0);
  assert.throws(()=>vad.push(new Int16Array(160)),/320/);
  assert.throws(()=>vad.push(new Float32Array(320)),/Int16/);
});

test("静音不发送，开口保留 240 ms 预卷和全部起始帧，连续语音逐帧发送",()=>{
  const vad=createVad(),buffer=new Int16Array(320);
  for (let i=1;i<=12;i++) idle(vad.push(buffer.fill(i)));
  idle(vad.push(speech));
  idle(vad.push(speech));
  const first=vad.push(speech);
  assert.ok(first.start && first.active && !first.end);
  assert.deepEqual(first.frames.slice(0,6).map(f=>f[0]),[7,8,9,10,11,12]);
  assert.deepEqual(first.frames.slice(6),[speech,speech,speech]);
  const next=vad.push(tone(2400));
  assert.ok(!next.start && next.active && !next.end);
  assert.deepEqual(next.frames,[tone(2400)]);
  assert.ok(first.level>0 && next.level>first.level);
});

test("普通发言的 640 ms 判停晚于云端 550 ms，下一句紧跟着说仍可正常接收",()=>{
  const vad=createVad();
  for (let i=0;i<2;i++) {
    for (let f=0;f<8;f++) assert.equal(vad.push(speech).start,f===2);
    for (let f=0;f<15;f++) assert.equal(vad.push(silent).active,true);
    const end=vad.push(silent);
    assert.ok(end.end && !end.active);
    assert.equal(end.tailMs,640);
    assert.deepEqual(end.prosody,{durationMs:320,pauseMs:0,energyDb:-27,pitchTrend:"平稳"});
  }
});

test("句中有思考停顿时保留原段，尾静音满 880 ms 连同最后一帧发送后结束",()=>{
  const vad=createVad();
  for (let i=0;i<8;i++) vad.push(speech);
  for (let i=0;i<15;i++) assert.equal(vad.push(silent).active,true);
  assert.equal(vad.push(speech).start,false);
  for (let i=0;i<21;i++) assert.equal(vad.push(silent).active,true);
  const end=vad.push(silent);
  assert.ok(end.end && !end.start && !end.active);
  assert.deepEqual(end.frames,[silent]);
  assert.equal(end.tailMs,880);
  assert.equal(end.prosody.pauseMs,600);
  assert.equal(end.prosody.durationMs,960);
  assert.equal(end.prosody.pitchTrend,"未知");
  idle(vad.push(silent));
});

test("以有声部分估计音量和尾部音高，预卷、上一句和尾静音不参与",()=>{
  const vad=createVad();
  for (const [start,end,trend] of [[160,210,"上扬"],[210,160,"下降"],[110,220,"未知"]]) {
    for (let i=0;i<9;i++) vad.push(silent);
    for (let i=0;i<6;i++) vad.push(tone(2000,i<3?start:end));
    for (let i=0;i<4;i++) vad.push(silent);
    const {tailMs,prosody}=vad.metrics();
    assert.equal(prosody.pitchTrend,trend);
    assert.equal(prosody.durationMs,240);
    assert.equal(prosody.pauseMs,0);
    assert.equal(prosody.energyDb,-27);
    assert.equal(tailMs,160);
    vad.reset();
    assert.deepEqual(vad.metrics(),{});
  }
});

test("浏览器采集时钟覆盖 44.1 及 48 kHz 设备，下采样帧首尾连续",()=>{
  for (const rate of [44100,48000]) {
    const frames=[];
    let Capture;
    const browser={sampleRate:rate,currentFrame:0,Int16Array,
      registerProcessor(name,type) {Capture=type;},
      AudioWorkletProcessor:class {port={postMessage:data=>frames.push(structuredClone(data))};}};
    vm.runInNewContext(fs.readFileSync(require.resolve("../src/client/capture"),"utf8"),browser);
    const worklet=new Capture();
    for (;browser.currentFrame<rate*0.2;browser.currentFrame+=128) {
      assert.equal(worklet.process([[new Float32Array(128).fill(0.125)]]),true);
    }
    assert.equal(frames.length,5);
    for (const [i,frame] of frames.entries()) {
      assert.equal(frame.pcm.length,320);
      assert.ok(frame.pcm.every(v=>v===4096));
      assert.equal(frame.endTime,(i+1)*0.04);
    }
  }
});

test("爆音、直流、低频嗡声、短促噪声与持续宽带噪声均不启动录音",()=>{
  const vad=createVad(),pop=silent.slice(),noise=noiseSource(3500);
  pop[32]=32767;
  for (const sample of [pop,tone(8000,50),silent.slice().fill(3000)]) {
    for (let i=0;i<8;i++) idle(vad.push(sample));
  }
  idle(vad.push(speech));
  idle(vad.push(speech));
  idle(vad.push(silent));
  for (let i=0;i<50;i++) idle(vad.push(noise()));
});

test("背景升高后相同声音不再触发，恢复安静后仍可识别轻声",()=>{
  const vad=createVad(),noise=noiseSource(1200),soft=tone(600);
  for (let i=0;i<50;i++) idle(vad.push(noise()));
  for (let i=0;i<6;i++) idle(vad.push(soft));
  for (let i=0;i<18;i++) idle(vad.push(silent));
  idle(vad.push(soft));
  idle(vad.push(soft));
  assert.equal(vad.push(soft).start,true);
});

test("播音时弱回声不触发，持续较强插话 160 ms 后仍可开口，重置清空候选和预卷",()=>{
  const vad=createVad(),echo=tone(600);
  for (let i=0;i<10;i++) idle(vad.push(echo,true));
  for (let i=0;i<3;i++) idle(vad.push(speech,true));
  assert.equal(vad.push(speech,true).start,true);
  vad.reset();
  idle(vad.push(silent));
  idle(vad.push(speech,true));
  idle(vad.push(speech,true));
  vad.reset();
  idle(vad.push(speech));
  idle(vad.push(speech));
  assert.equal(vad.push(speech).frames.length,3);
});

test("播音时两个连续变化的强有声帧可提前起采，保留预卷并防止瞬时爆音触发",()=>{
  const vad=createVad();
  for (let i=0;i<12;i++) idle(vad.push(silent,true));
  const quiet=tone(1100),loud=tone(2700);
  idle(vad.push(quiet,true));
  const event=vad.push(loud,true);
  assert.ok(event.start);
  assert.ok(event.frames.length>=8);
  assert.deepEqual(event.frames.slice(-2),[quiet,loud]);
  vad.reset();
  const noise=noiseSource(6200);
  idle(vad.push(noise(),true));
  idle(vad.push(loud,true));
  idle(vad.push(silent,true));
});

test("最长 20 秒包含预卷且不漏末帧，持续播音切换到普通听取仍能启动",()=>{
  const vad=createVad(),noise=noiseSource(1100);
  for (let i=0;i<4;i++) idle(vad.push(noise(),true));
  let sent=0,starts=0;
  for (let i=0;i<510;i++) {
    const e=vad.push(speech);
    starts+=Number(e.start);
    sent+=e.frames.length;
    if (e.end) {
      assert.equal(e.active,false);
      assert.equal(e.frames.length,1);
      assert.equal(starts,1);
      assert.equal(sent,500);
      idle(vad.push(silent));
      return;
    }
  }
  assert.fail("持续发声未在上限内结束");
});

// 用可控时钟和模拟音频设备驱动真实页面逻辑，验证连续开口、迟到回执和假打断恢复。
test("连续两句分别送出，迟到的续播不抢第二句，首响按第二句停声计，空识别续播不重复报开播",async()=>{
  let now=0,connection,port;
  const sent=[],elements=new Map(),contexts=[];
  const element=()=>({dataset:{},children:[],append(el){el.parentElement=this;this.children.push(el);},
    querySelectorAll(){return [];},replaceChildren(){this.children=[];},setAttribute(){}});
  const get=id=>{
    if (!elements.has(id)) elements.set(id,element());
    return elements.get(id);
  };
  const browser={createVad,atob,performance:{now:()=>now},location:{host:"localhost"},
    document:{getElementById:get,createElement:element,body:element()},window:{addEventListener(){}},
    WebSocket:class {
      static OPEN=1;
      constructor(){connection=this;this.readyState=1;}
      send(data){if (typeof data==="string") sent.push(JSON.parse(data));}
    },
    AudioContext:class {
      constructor(){contexts.push(this);}
      get currentTime(){return now/1000;}
      async resume(){this.state="running";}
      async suspend(){this.state="suspended";}
      audioWorklet={async addModule(){}};
      createMediaStreamSource(){return {connect:n=>n};}
      createBuffer(){return {duration:1,getChannelData:()=>new Float32Array(1)};}
      createBufferSource(){return {start(){},connect(){},stop(){},disconnect(){}};}
    },
    AudioWorkletNode:class {constructor(){this.port=port={};} connect(){}},
    navigator:{mediaDevices:{async getUserMedia(){return {getAudioTracks:()=>[{}]};}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/client/client"),"utf8"),browser);
  const emit=(type,properties={})=>connection.onmessage({data:JSON.stringify({type,...properties})});
  const speak=()=>{
    for (let i=0;i<24;i++) {
      now+=40;
      port.onmessage({data:{pcm:i<8?speech:silent,endTime:now/1000}});
    }
  };
  emit("hello");
  await get("mic").onclick();
  speak();
  speak();
  const stops=sent.filter(x=>x.type==="stop");
  assert.deepEqual(stops.map(s=>s.inputId),[1,2]);
  assert.equal(stops[1].prosody.durationMs,320);
  emit("customer",{inputId:1,text:"我想看看",asrMs:1000});
  emit("resume",{inputId:1,busy:true});
  assert.equal(contexts[0].state,"suspended");
  now+=100;
  emit("customer",{inputId:2,text:"七座的车",asrMs:100});
  emit("resume",{inputId:2,busy:true});
  await Promise.resolve();
  now+=300;
  emit("synth",{ms:300,prepared:true});
  now+=500;
  emit("audio",{id:10,pcm:"AAA=",rate:24000,ms:500,text:"好的"});
  const timing=get("timing").textContent;
  assert.match(timing,/停声到开播 1540 ms .*判停 640 ms .*定稿 100 ms .*决策等待 300 ms .*合成首段 500 ms/);
  assert.match(timing,/已复用提前准备/);
  speak();
  assert.equal(contexts[0].state,"suspended");
  emit("resume",{inputId:3,busy:false});
  await Promise.resolve();
  assert.equal(contexts[0].state,"running");
  assert.equal(get("timing").textContent,timing);
  assert.equal(sent.filter(x=>x.type==="play").length,1);
});
