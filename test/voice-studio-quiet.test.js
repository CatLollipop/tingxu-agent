"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {weakVoice}=require("../src/media/weak-voice");
const {recognize}=require("../src/session/voice-input");

function pcm(ms,sample) {
  const b=Buffer.alloc(ms*16);
  for(let i=0;i<ms*8;i++) b.writeInt16LE(Math.round(sample(i)),i*2);
  return b;
}
const silence=ms=>Buffer.alloc(ms*16);
function vowel(ms,amp=300) {
  let seed=33;
  return pcm(ms,i=>amp*(Math.sin(i*(0.09+0.000009*i))*(1+.22*Math.sin(i*.004))+
    .4*((seed=seed*16807%2147483647)/2147483647-.5)));
}
const customer=Buffer.concat([silence(200),vowel(320),silence(200),vowel(160),silence(640)]);

test("轻声判断不受网络分包影响，短附和、常规强声、稳定音、尖峰和白噪声不作补救",()=>{
  let seed=53;
  for (const [data,expected] of [[customer,true],[Buffer.concat([silence(240),vowel(200),silence(1000)]),false],
    [vowel(800,2100),false],[silence(2000),false],[pcm(1600,i=>i%500===0?8192:10),false],
    [Buffer.concat([silence(240),pcm(1200,i=>300*Math.sin(i*.12))]),false],
    [Buffer.concat([silence(240),pcm(1200,()=>((seed=seed*16807%2147483647)/2147483647-.5)*780)]),false]]) {
    for (const bytes of [138,320,640,1024]){
      const voice=weakVoice();
      for (let i=0;i<data.length;i+=bytes) voice.push(data.subarray(i,i+bytes));
      assert.equal(voice.possible(),expected);
    }
  }
});

test("只在工作台无交叠、正常停止且没有正式稿时标记弱声。原声逐字节上传，不采纳临时文字",async()=>{
  for(const [overlap,final,failed,signal] of [[false,"",false,true],[false,"正式。",false,false],
    [true,"",false,false],[undefined,"",false,false],[false,"",true,false]]) {
    const seg={overlap,previewAtPause:true};
    const original=Buffer.from(customer),packets=[];
    let done,starts=0;
    const complete=new Promise(r=>{done=r;});
    recognize({listen(partial){
      starts++;
      let settle;
      const result=new Promise((resolve,reject)=>{settle=()=>failed?reject(Error("测试断连")):resolve(final);});
      return {result,write(data){packets.push(data);},stop(){partial("可以");settle();},cancel:assert.fail};
    }},seg,null,()=>{},done);
    for (let offset=0;offset<customer.length;offset+=320) seg.asr.write(customer.subarray(offset,offset+320));
    seg.stopAt=performance.now();
    seg.asr.stop();
    await complete;
    assert.equal(starts,1);
    assert.deepEqual(original,Buffer.concat(packets));
    assert.equal(seg.text,final);
    assert.equal(!!seg.error,failed);
    assert.equal(!!seg.weakSpeech,signal);
  }
});

const {studioSession}=require("../src/session/studio-session");
const {setImmediate:flush}=require("node:timers/promises");

async function line(t) {
  t.mock.timers.enable({apis:["setTimeout","Date"]});
  const events=[],words=[];
  let next=0,missed=0;
  const {receive,close}=studioSession({
    meter:{estimatedYuan:()=>0},
    openStudio:()=>({
      opening:"您好。",behavior:{silenceSec:5,waitSec:15,maxSec:120,reminders:["还听得见吗？"]},
      played(){},missed(){missed++;},progress:()=>({}),
      async decide(text) {
        words.push(text);
        return text==="稍等。"?{hold:"wait"}:{text:"听清了。"};
      }
    }),
    speak:async(text,signal,emit)=>emit(Buffer.alloc(480)),
    listen(){
      let resolve;
      return {result:new Promise(r=>{resolve=r;}),stop(){resolve("");},write(){},cancel(){}};
    }
  },e=>events.push(e));
  t.after(close);
  const last=type=>events.findLast(e=>e.type===type);
  receive({type:"dial"});await flush();
  for (const type of ["play","done"]) receive({type,id:last("audio").id});
  return {events,last,words,missed:()=>missed,
    async say(text){receive({type:"text",text});await flush();},
    async weak(){
      const inputId=++next;
      receive({type:"start",inputId});receive(customer);receive({type:"stop",inputId});
      await flush();
    },
    async tick(ms){t.mock.timers.tick(ms);await flush();}};
}

test("提醒临近时弱声补足一次续说时间，不把空稿交给模型，连续空稿不能无限续时",async t=>{
  const x=await line(t);
  await x.tick(4880);await x.weak();
  assert.equal(x.missed(),1);
  await x.tick(1900);await x.weak();
  await x.tick(699);
  assert.equal(x.last("audio").kind,"opening");
  assert.equal(x.events.filter(e=>e.type==="warning").length,1);
  assert.deepEqual(x.words,[]);
  await x.tick(1);
  assert.equal(x.last("audio").kind,"reminder");
});

test("客户明确要求等待时弱声不缩短等待，续说到达后也没有旧提醒抢话",async t=>{
  const x=await line(t);
  await x.say("稍等。");
  await x.tick(4900);await x.weak();
  await x.tick(9700);
  assert.equal(x.last("audio").kind,"opening");
  await x.say("我查好了。");await x.tick(800);
  assert.deepEqual(x.words,["稍等。","我查好了。"]);
  assert.equal(x.last("audio").kind,"reply");
  assert.ok(!x.events.some(e=>e.kind==="reminder"));
});

const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

for(const committed of [false,true]) test("客户在"+(committed?"已决定未播音":"决策仍在进行")+"时又轻声开口，先不按上一句收口",async t=>{
  const events=[],requests=[],scenarios=loadScenarios(null);
  let finish,brain,complete;
  const {receive,close}=studioSession({
    meter:{estimatedYuan:()=>0},
    openStudio:()=>brain=openStudio({scenarios,async generate(_s,_p,input) {
      requests.push(structuredClone(input));
      if(requests.length===1)return new Promise(resolve=>{finish=resolve;});
      return {action:"reply",text:"您想选哪种方式？",progress:"需再核实",pending:"联系意愿"};
    }},{...scenarios.find(item=>item.id==="custom"),scenarioId:"custom",behavior:defaults,
        brief:{opening:"可以让老师联系您吗？",goal:"咨询",style:"简洁"}}),
    speak:async(text,signal,emit)=>emit(Buffer.alloc(480)),
    listen:()=>({result:new Promise(r=>{complete=r;}),write(){},stop(){},cancel(){}})
  },e=>events.push(e));
  t.after(close);
  receive({type:"dial"});await flush();
  const id=events.find(e=>e.type==="audio").id;
  for(const type of ["play","done"])receive({type,id});
  receive({type:"text",text:"可以。"});await flush();
  receive({type:"start",inputId:2});receive(customer);receive({type:"stop",inputId:2});
  const plan={action:"end",progress:"同意",pending:"暂无",marks:[["答允","让老师联系您"]]};
  if (committed) {
    finish(plan);await flush();
    assert.equal(brain.progress().positions?.at(-1)?.type,"授权");
  }
  complete("");await flush();
  if (!committed) {finish(plan);await flush();}
  assert.ok(!events.some(e=>e.kind==="closing" || e.type==="error"));
  assert.ok(events.some(e=>e.type==="warning" && /轻声/.test(e.message)));
  assert.ok(!brain.progress().positions?.some(p=>p.type==="授权"));
  receive({type:"text",text:"我的意思是先听下安排。"});await flush();
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].客户仍在等,[[1,"可以。"]]);
  assert.equal(requests[1].通话.filter(([who])=>who==="客户").length,1);
  assert.equal(requests[1].已播征询,undefined);
});
