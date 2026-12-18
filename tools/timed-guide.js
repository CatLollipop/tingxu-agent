"use strict";
// 按录音时钟重放 ASR，并从本次实际请求时刻开始等待历史模型和 TTS 的服务用时。
// 仅用于本机有完整留存的同输入对照，不模拟新模型行为，也不推测运营商延时。
const fs = require("node:fs");
const path = require("node:path");
const {isDeepStrictEqual} = require("node:util");
const {setTimeout:delay} = require("node:timers/promises");
const {openGuide} = require("./guide.js");
const {stagedPcm} = require("../src/replay/staged-pcm.js");

function session(folder, file, planning, options) {
  const media = name => fs.readFileSync(path.join(folder,name));
  const pcm = media("customer.pcm");
  if (!pcm.length || pcm.length%320) throw Error("需要整帧 8k 单声道 PCM");
  const history = media("events.jsonl").toString().trim().split("\n").map(JSON.parse);
  const models = history.filter(e=>e.action==="llmRequest");
  const speech = history.filter(e=>e.action==="speech");
  const samples = history.filter(e=>e.action==="voiceSample");
  const input = history.filter(e=>e.action==="vendor" && ["partial","final"].includes(e.event) && e.text.trim());
  const audio = Buffer.alloc(pcm.length);
  const events = [], scheduled = [];
  const voices = new Map();
  const start = performance.now();
  const clock = () => Math.round((performance.now()-start)*10)/10;
  let id = 1, active, talking = false, last = -1000, failed;
  const hits = [];
  // 交付记录和待办会持续变化。回执必须保留当时的数组内容。
  const log = (action, data={}) => events.push({...structuredClone(data), action, when:clock()});
  const enqueue = (at, run) => {
    scheduled.push({at,run});
    scheduled.sort((a,b)=>a.at-b.at);
  };
  const post = e => receive({...e, at:Math.floor(clock())}).catch(error=>{failed=error;});
  const fast=Boolean(options.fast && planning);
  const profile=options.stage && planning ? "single-recording/pcm8k" : null;
  log("options",{planning,fast,profile});
  const buffer=stagedPcm({profile,now:clock,report:(event,data)=>log("stage",{event,...data})});
  function synthesize(r, sink) {
    const at=clock(), pcm=media("tts"+r.id+".pcm");
    let pos=0;
    for (const packet of history.filter(x=>x.id===r.id &&
        (x.action==="packet" || (x.action==="vendor" && x.event==="flush")))) {
      if (packet.when<r.when) throw Error("合成包早于原始请求");
      enqueue(at+packet.when-r.when,()=>{
        if (packet.action==="packet") {
          const chunk=pcm.subarray(pos,pos+packet.size);
          if (chunk.length!==packet.size) throw Error("音频分包不完整");
          pos+=packet.size;
          sink.write(chunk);
        } else {
          if (packet.bytes!==pos || pcm.length!==pos) throw Error("音频包长度不符");
          sink.end(pos);
        }
      });
    }
  }
  function regular(voice) {
    voice.pcm=Buffer.alloc(media("tts"+voice.record.id+".pcm").length);
    log("synthesis",{id:voice.id});
    synthesize(voice.record,{
      write(chunk) {
        voice.available+=chunk.copy(voice.pcm,voice.available);
        log("packet",{id:voice.id,size:chunk.length});
      },
      end(bytes) {
        voice.flushed=true;
        log("vendor",{id:voice.id,event:"flush",bytes});
      }
    });
  }
  const receive = openGuide(file,e=>{
    if (e.type==="trace") return log("trace",e);
    if (e.type==="model") {
      const m = models.find(r=>!r.used && r.purpose===e.purpose && isDeepStrictEqual(r.data,e.input));
      const result = m && history.find(r=>r.action==="llmResult" && r.id===m.id);
      if (!result?.text || result.when<m.when) throw Error("没有相同输入的完整模型记录");
      m.used = true;
      log("llmRequest",{id:e.id, recordedId:m.id, purpose:e.purpose, data:e.input});
      enqueue(clock()+result.when-m.when,()=>{
        const event = {type:"result",id:e.id,text:result.text};
        log("llmResult",event);
        post(event);
      });
    } else if (e.type==="prepareAudio") {
      log("prepareAudio",e);
      const sink=buffer.open(e);
      // 只按相同文字取同通同音色的原始分包，不读未来确认的轮次、停声或选择结果。
      const r=[...speech,...samples].find(row=>row.text===e.text);
      if (!r) {
        log("unrecordedAudio",{candidateId:e.candidateId});
        sink.fail();
      } else synthesize(r,sink);
    } else if (e.type==="dropAudio") {
      log("dropAudio",e);
      buffer.drop(e.candidateId,e.reason);
    } else if (e.type==="speak") {
      const r = speech.find(row=>row.speechId===e.speechId && row.text===e.text && row.kind===e.kind);
      if (!r || voices.has(e.id) || id-1!==e.speechId) throw Error("发言与终稿、原合成文字或播放状态不一致");
      log("speech",e);
      const voice = {id:e.id, speechId:e.speechId, record:r, claim:buffer.consume(e),
        released:clock(),sent:0,available:0};
      voices.set(e.id,voice);
      if (!voice.claim) regular(voice);
    } else if (e.type==="state") {
      log("state",e);
      if (active && active.id!==e.id && e.event!=="done") active.claim?.cancel();
      active=voices.get(e.id);
      if (active?.phase==="paused" && e.phase!=="paused") active.released=clock();
      if (active) active.phase=e.phase;
    } else throw Error("未知桥接事件");
  },true,true,planning,{fast,profile,recover:false});
  for (const e of input) enqueue(e.when,()=>{
    log("vendor",{event:e.event,text:e.text,ms:Math.floor(clock()),recordedAt:e.when});
    post({type:e.event,speechId:id,text:e.text});
    if (e.event==="final") id++;
  });
  function tick(at) {
    const pos = at*16;
    if (pos>0) {
      let energy=0;
      for(let p=pos-320;p<pos;p+=2) energy+=pcm.readInt16LE(p)**2;
      const hit=Math.floor(Math.sqrt(energy/160))>=600;
      hits.push(hit);
      if (hits.length>5) hits.shift();
      if (hit) last=at;
      if (!talking && hits.filter(Boolean).length>=3) {
        talking=true;
        if (active?.phase==="playing") log("cut",{id:active.id, at, sent:active.sent});
        log("vadStart",{at});
        post({type:"sound",speechId:id});
      }
      if (talking && at-last>=500) {
        talking=false;
        hits.length=0;
        log("vadEnd",{at});
      }
    }
    if (talking || !active || !["playing","ready"].includes(active.phase)) return;
    const v=active;
    // 事件循环落后时也不能把新授权的首帧回填到更早的媒体时隙。
    if (at<v.released || !receive.permits(v.id,v.phase)) return;
    if (v.claim && !v.stream) {
      v.stream=v.claim.read();
      if (v.stream===undefined) return;
      if (!v.stream) {
        v.claim=null;
        return regular(v);
      }
    }
    if (v.stream) {
      if (v.stream.failed) throw Error("已授权的合成流失效，禁止继续播放");
      v.pcm=v.stream.pcm;v.available=v.stream.available;v.flushed=v.stream.flushed;
    }
    const available=v.available-v.sent;
    if (v.phase==="ready" && (available>=960 || v.flushed)) {
      log("play",{id:v.id,speechId:v.speechId,at});
      post({type:"play",id:v.id});
    }
    if (v.phase!=="playing" || !receive.permits(v.id,"playing")) return;
    if (!available && v.flushed) {
      log("done",{id:v.id,at,bytes:v.sent});
      post({type:"done",id:v.id});
      v.phase="done";
      return;
    }
    if (available<320 && !v.flushed) throw Error("播放缺帧");
    v.sent+=v.pcm.copy(audio,pos,v.sent,v.sent+Math.min(available,320));
  }
  return async () => {
    const end=pcm.length/16;
    let at=0;
    while (clock()<end) {
      if (failed) throw failed;
      if (scheduled.length && scheduled[0].at<=clock() && scheduled[0].at<=at) scheduled.shift().run();
      else if (at<end && clock()>=at) {tick(at);at+=20;}
      else await delay(Math.max(1,Math.min(at,scheduled[0]?.at??end,end)-clock()));
      await Promise.resolve();
    }
    await post({type:"hangup"});
    buffer.close();
    if (failed) throw failed;
    if (input.length!==events.filter(e=>e.action==="vendor" && e.text).length ||
        speech.length!==voices.size || scheduled.length ||
        events.some(e=>["previewError","prepareError"].includes(e.name) || e.action==="unrecordedAudio"))
      throw Error("历史模型、已播回答或回放窗口不匹配");
    return {events,audio};
  };
}

async function replay(folder,file,output,planning=true,options={}) {
  const {events,audio} = await session(folder,file,planning,options)();
  fs.mkdirSync(output,{mode:0o700});
  fs.writeFileSync(path.join(output,"events.jsonl"),events.map(e=>JSON.stringify(e)).join("\n")+"\n",{mode:0o600});
  fs.writeFileSync(path.join(output,"down.pcm"),audio,{mode:0o600});
  return events;
}
module.exports={replay};
if(require.main===module) {
  const [folder,file,output]=process.argv.slice(2);
  if (!folder || !file || !output) throw Error("请提供留存目录、门店目录文件和新的输出目录");
  replay(folder,file,output,!process.argv.includes("--no-plan"),{
    fast:process.argv.includes("--fast-turns"),stage:process.argv.includes("--stage-audio")
  }).then(events=>{
    console.log(JSON.stringify({requests:events.filter(e=>e.action==="llmRequest").length,
      play:events.filter(e=>e.action==="play").map(e=>e.at),
      completed:events.filter(e=>e.action==="done").length}));
  }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
