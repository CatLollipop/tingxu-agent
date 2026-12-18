"use strict";
const {prepareSpeech}=require("../media/audio");
const {anticipationKey}=require("../agent/anticipate");
const {LabError}=require("../services/config");
const {ReferenceConfigError}=require("../studio/reference-config-error");
const {voiceContext,recognize,checkHearing}=require("./voice-input");
const {turnReviews,retainCorrectionAudio}=require("./turn-reviews");
const {observeOverlap}=require("./turn");

// 一通电话仅持有接通时确认的配置。业务判断属于本通的 brain，媒体层只负责何时能听和说。
function studioSession(services,publish) {
  let brain,behavior,closed=false,limitTimer,record,thinking,output,sequence=0,latestInput;
  let reminderIndex=0,silenceTimer,deadline=null,closingDone=false,review=false;
  let weakGrace=false,reviews;
  const inputs=[],pending=[];
  const speaker=services.createSpeaker?.()||services;
  function preconnect() {
    if (services.expressive && speaker.connect) speaker.connect();
    else speaker.warm?.();
  }
  function send(type,fields={}) {
    if (!closed) publish({type,...fields});
  }
  function status(ended=false,limit=false) {
    const progress=brain?.progress()||{intent:"尚未确认",pending:"暂无"};
    let {intent,pending}=progress;
    if (review) {
      intent="结束语期间有发言 · 待复核";
      pending=[pending!=="暂无" && pending,"复核末句，暂停采用此前许可"].filter(Boolean).join("、");
    }
    send("state",{intent,pending,review,...(!review && progress.positions?{positions:progress.positions}:{}),estimatedYuan:services.meter.estimatedYuan(),ended,limit});
  }
  function reviewClosing() {
    if (review) return;
    review=true;
    send("warning",{message:"结束语期间有发言，可能涉及改口。请先复核末句，不沿用此前许可。"});
    status();
  }
  function cancelDecision() {
    if (!thinking) return;
    clearTimeout(thinking.timer);
    thinking.controller.abort();
    thinking.speech?.cancel();
    thinking.preview?.cancel();
    thinking=null;
  }
  function interrupt(failed=false) {
    const p=output;
    if (!p) return;
    output=null;
    clearTimeout(p.timer);
    p.controller.abort();
    brain.discardQuestion?.();
    if (p.started) brain.played(p.text,"interrupted",p.kind);
    else if (p.kind==="reply") brain.unplayed?.(p.text);
    reviews?.finish(p.evaluation,failed?"failure":"interrupted");
    send("cut",{id:p.id});
  }
  function stop(failed=false) {
    if (closed) return;
    closed=true;
    brain?.discardQuestion?.();
    brain?.cancelStrategy?.();
    clearTimeout(limitTimer);
    clearTimeout(silenceTimer);
    if (reviews && thinking?.before) {
      const item=reviews.start(thinking.before,thinking.reply);
      reviews.finish(item,failed?"failure":"interrupted",failed?undefined:"通话结束，本轮未播出。");
    }
    if (reviews && pending.length) reviews.skipped(pending.at(-1).inputId,pending.map(seg=>seg.text).join("，"),"通话结束，客户发言尚未处理。");
    cancelDecision();
    interrupt(failed);
    if (speaker!==services) speaker.close();
    for (const seg of inputs) reviews?.skipped(seg.inputId,seg.error?"":seg.text||"",
      "通话结束时尚未处理本段语音，不能用于确认意愿。");
    for (const seg of [...inputs,...pending]) {
      seg.preview?.cancel();
      seg.asr?.cancel();
    }
  }
  // 正常挂断立即停媒体，已提交的评分独立收尾。连接断开、切换岗位时取消全部后台请求。
  function close() {
    reviews?.close();
    reviews=undefined;
    stop();
  }
  function end(limit=false,failed=false) {
    if (closed) return;
    if (output?.locked && output.kind==="closing" && inputs.length) reviewClosing();
    status(true,limit);
    stop(failed);
    reviews?.end();
  }
  function failure(err) {
    send("error",{message:err instanceof LabError?err.message:"服务响应异常，请重新接通。"});
    end(false,true);
  }
  // 从完播或明确进入等待开始计时。无声空稿不重置等待，连续弱声每个等待期只让听一次。
  function wait(ms=behavior.silenceSec*1000) {
    weakGrace=false;
    deadline=Date.now()+ms;
    advance();
  }
  function advance() {
    clearTimeout(silenceTimer);
    if (closed || output || inputs.length || record) return;
    if (thinking) {
      if (thinking.reply) deliver(thinking);
      return;
    }
    if (pending.length) return void decide();
    if (closingDone) return end();
    if (deadline===null) return;
    silenceTimer=setTimeout(()=>{
      deadline=null;
      if (reminderIndex<behavior.reminders.length) {
        const index=reminderIndex++,text=behavior.reminders[index];
        play({text,info:"无应答提醒",reason:configured("无响应提醒 · 第 "+(index+1)+" 条",text,"reminders")},"reminder");
      } else {
        const text=behavior.silenceEnd;
        play({text,info:"无应答，结束通话",reason:configured("无响应结束语",text,"silenceEnd")},"closing");
      }
    },Math.max(0,deadline-Date.now()));
    silenceTimer.unref?.();
  }
  function configured(label,text,field) {
    return {requestIds:[],origin:"configured",source:{label,text,field}};
  }
  function play({text,info,prepared,planned,planReady,planCached,semantic,offered,style,needsAnswer,inputIds,reason},kind,ms=0,speech,previous,evaluation) {
    if (closed) return;
    clearTimeout(silenceTimer);
    deadline=null;
    brain.discardQuestion?.();
    const id=++sequence;
    const locked=kind==="opening"?behavior.protectOpening:kind==="closing" && behavior.protectClosing;
    const p=output={id,text,kind,locked,previous,needsAnswer,controller:new AbortController(),
      evaluation:evaluation && reviews.start(evaluation.before,evaluation.reply,id)};
    const t=performance.now();
    send("synth",{id,ms,info,...(style?{style}:{}),prepared,planned,planReady,planCached,semantic,offered,kind,protected:locked});
    // 合成和实际播出分开限时，切勿将服务端合成成功当作客户已经听完。
    function watchdog(delay,message) {
      clearTimeout(p.timer);
      p.timer=setTimeout(()=>{if (output===p) failure(new LabError(message));},delay);
      p.timer.unref?.();
    }
    async function run() {
      let bytes=0;
      watchdog(16000,"语音合成超时，已结束本次对练。");
      const emit=(pcm,timing)=>{
        if (output!==p || p.tail || !pcm.length) return;
        bytes+=pcm.length;
        const part={id,pcm:pcm.toString("base64")};
        if (!p.first) {
          p.first=true;
          send("audio",{...part,kind,protected:locked,text,inputIds,rate:24000,ms:Math.round(performance.now()-t),
            ...(reason?{reason}:{}),
            ...(timing?.staged?{staged:true}:{}),
            ...(timing?.cached?{cached:true}:timing?{warm:timing.warm,readyMs:timing.readyMs}:{})});
          status();
        } else send("chunk",part);
      };
      const fixed=kind==="opening" || kind==="reminder" || kind==="closing" &&
        (text===behavior.closing || text===behavior.silenceEnd);
      if (speech) await speech.play(p.controller.signal,emit);
      else if (fixed && !style?.pause && services.fixedSpeech)
        await services.fixedSpeech(speaker,text,p.controller.signal,emit,style);
      else await speaker.speak(text,p.controller.signal,emit,style);
      if (output!==p) return;
      if (!p.first) throw new LabError("合成未返回可播放的语音。");
      p.tail=true;
      p.awaitReceipt=()=>watchdog(Math.ceil(bytes/48)+6000,"未收到完整的播放回执，已结束本次对练。");
      if (locked || !inputs.length) p.awaitReceipt();
      else clearTimeout(p.timer);
      send("tail",{id});
    }
    run().catch(err=>{if (output===p) failure(err);});
  }
  function receipt(type,id) {
    const p=output;
    if (!p || id!==p.id || !p.first) return;
    if (type==="abort") return failure(new LabError("声音未完整播出，已结束本次对练。"));
    if (type==="play" && !p.started) {
      p.started=true;
      if ((p.kind==="opening" || p.kind==="reply") && !inputs.length && !record && !pending.length)
        brain.ask?.(p.text);
    }
    if (type!=="done" || !p.started || !p.tail) return;
    clearTimeout(p.timer);
    output=null;
    brain.played(p.text,"done",p.kind);
    const disputed=p.kind==="closing" && p.locked && (inputs.length || review);
    reviews?.finish(p.evaluation,"done",disputed?"结束语期间客户可能改口，须核对末句再判断。":undefined);
    if (p.kind==="closing") {
      if (p.locked) {
        if (inputs.length) reviewClosing();
        return end();
      }
      closingDone=true;
      return advance();
    }
    status();
    wait();
  }
  // 临时稿可以提早解码，合成仍要等同一轮的正式终稿。换稿、合并发言和打断均不接手旧音频。
  function startSpeech(job,text,more=false,style) {
    if (thinking!==job || inputs.length || record || closed) return;
    // 自定义停顿必须夹在完整的两段可发音文字中。只延后这种句子的首段，仍可提前预热。
    if (more && style?.pause) return;
    if (job.speech) {
      if (!more) job.speech.complete(text);
    } else if (!more || speaker.supportsContinuation) {
      job.speech=prepareSpeech(speaker,text,more,style);
    }
  }
  function tentative(seg,partial,signal,text,more,style) {
    if (signal.aborted) return;
    seg.proposal={partial,signal,text,more,style};
    if (thinking?.preview && thinking.batch[0]===seg) trySpeech(thinking,seg);
  }
  function trySpeech(job,seg) {
    const item=seg.proposal;
    if (item && !item.signal.aborted && !seg.overlap && anticipationKey(item.partial)===anticipationKey(seg.text))
      startSpeech(job,item.text,item.more,item.style);
  }
  async function decide() {
    const batch=pending.splice(0);
    const text=batch.map(seg=>seg.text).join("，");
    const job=thinking={batch,controller:new AbortController(),preview:batch.length===1?batch[0].preview:null,requestIds:[]};
    if (batch.length>1) for (const seg of batch) seg.preview?.cancel();
    const start=performance.now();
    job.timer=setTimeout(()=>{
      if (thinking===job) failure(new LabError("本轮决策超时，已结束本次对练。"));
    },20000);
    job.timer.unref?.();
    try {
      const revisions=batch.flatMap(seg=>seg.revision?[seg.revision]:[]);
      job.before=reviews?.snapshot(batch,text,revisions);
      if (revisions.length) {
        job.preview?.cancel();
        job.preview=null;
      }
      const hearing=batch.some(seg=>seg.hearing)?Promise.all(batch.map(seg=>seg.hearing)).then(()=>{
        const unavailable=batch.find(seg=>seg.hearingStatus && !["ok","empty"].includes(seg.hearingStatus));
        if (thinking===job && unavailable)
          send("warning",{message:"部分语音复听未生效，使用正式终稿。",reason:unavailable.hearingStatus});
        return {available:batch.some(seg=>seg.hearingStatus==="ok"),
          differences:batch.flatMap(seg=>seg.difference?[seg.difference]:[])};
      }):undefined;
      const ready=job.preview?.finish(text);
      if (ready) trySpeech(job,batch[0]);
      const draft=await ready;
      if (thinking!==job) return;
      const decideReply=()=>brain.decide(text,{signal:job.controller.signal,prosody:batch.at(-1).prosody,
        draft,revisions,hearing,overlap:batch.some(seg=>seg.overlap),openingOverlap:batch.some(seg=>seg.openingOverlap),
        onStyle:style=>{if (thinking===job && !job.speech && !record && !inputs.length) speaker.warm?.(style);},
        onReplyText:(text,more,style)=>startSpeech(job,text,more,style)});
      const reply=await (services.withPromptRequests?services.withPromptRequests(job.requestIds,decideReply):decideReply());
      if (thinking!==job) return;
      // 只记录主流程在决策时已经拿到的复听证据，不等待迟到结果。
      if (job.before && hearing) job.before.hearing=batch.filter(seg=>seg.hearingStatus)
        .map(seg=>({状态:seg.hearingStatus,差异:seg.difference}));
      clearTimeout(job.timer);
      job.preview?.cancel();
      if (job.speech && (reply.hold || reply.ending || reply.warning || reply.text!==job.speech.text || !job.speech.matches(reply.style))) {
        job.speech.cancel();
        job.speech=null;
      }
      // 决策返回时客户可能已再次开口。等正式识别确认是不是补充，避免抢话或误放结束语。
      job.reply=reply;
      job.ms=Math.round(performance.now()-start);
      advance();
    } catch (err) {
      if (!closed && !job.controller.signal.aborted) failure(err);
    }
  }
  function deliver({reply,ms,speech,batch,before,requestIds}) {
    thinking=null;
    const inputIds=batch.map(seg=>seg.inputId).filter(Number.isSafeInteger);
    if (reply.repairRejected) {
      send("repairRejected",{inputId:inputIds.at(-1),inputIds,detail:reply.repairRejected});
    }
    if (reply.warning) send("warning",{message:reply.hearing==="error"?reply.warning:"拟答已拦下，已改用简短回应。"+reply.warning});
    if (reply.hold) {
      send("listen",{ms,info:reply.info||"等客户继续说"});
      if (before) reviews.finish(reviews.start(before,reply),"hold");
      const fragmentMs=behavior.reminders.length?2600:behavior.silenceSec*1000;
      wait(reply.hold==="wait"?behavior.waitSec*1000:fragmentMs);
    } else {
      const {related=[],origin,cached,source}=reply.explanation??{};
      const closing=reply.ending && reply.text===behavior.closing;
      const decision=reply.decisionTrace??(origin==="program" && reply.info?{reason:reply.info}:undefined);
      const reason={requestIds:[...new Set([...related,...requestIds])].sort((a,b)=>a-b),
        origin:closing?"program":origin,decision,cached,warning:reply.warning,repairRejected:reply.repairRejected,
        source:source??(closing?{label:"简短结束语",text:behavior.closing,field:"closing"}:undefined)};
      play({...reply,inputIds,reason},reply.ending?"closing":"reply",ms,speech,batch.length===1?batch[0].text:undefined,before && {before,reply});
    }
    status();
  }
  function drain() {
    let inputId;
    // 云端提前失败时，浏览器可能仍在采集。等 stop 再续播，否则前端还在说话会忽略回执。
    while (inputs[0]?.ready && inputs[0]!==record) {
      const seg=inputs.shift();
      inputId=seg.inputId;
      if (!seg.text || seg.error) {
        seg.preview?.cancel();
        if (seg.weakSpeech && !seg.error && !seg.overlap && !output && !closingDone) {
          // 前一段的决定还没有播出时，后续轻声也可能是改口。保留确认过的原话，
          // 取消待播结果，不让上一句的短答直接触发收口。
          const unplayedDecision=!!thinking?.reply;
          const askedToWait=thinking?.reply?.hold==="wait";
          const earlier=[...(thinking && !unplayedDecision?thinking.batch:[]),...pending.splice(0)];
          if (thinking?.before) reviews?.skipped(thinking.before.inputId,thinking.before.customer,
            "客户补充轻声，上一句未播出，保留原话供复核。");
          for (const part of earlier) if (!thinking?.batch.includes(part))
            reviews?.skipped(part.inputId,part.text,"后续弱声尚待核实，未单独应答。");
          cancelDecision();
          for (const part of earlier) part.preview?.cancel();
          brain.missed?.({unplayedDecision,unprocessed:earlier.map(part=>part.text).join("，")});
          if (unplayedDecision || earlier.length) {
            deadline=Date.now()+(askedToWait?behavior.waitSec*1000:Math.min(2600,behavior.silenceSec*1000));
            weakGrace=false;
            status();
          }
          // 仅补足让客户接着说的时间。不能缩短客户明确要求的等待，也不重置提醒次数。
          if (!weakGrace) {
            weakGrace=true;
            if (deadline!==null) deadline=Math.max(deadline,Date.now()+Math.min(2600,behavior.silenceSec*1000));
            send("warning",{message:"检测到轻声，但没有识别到完整原话。已保留待办，等对方继续说。"});
          }
        }
        if (seg.error || seg.weakSpeech) reviews?.skipped(inputId,"","未取得有效正式终稿，不能判断客户的意思。");
        if (seg.error) send("warning",{message:seg.error instanceof LabError?seg.error.message:"识别中断，未使用临时转写。"});
        if (seg.error && output?.locked && output.kind==="closing") reviewClosing();
        continue;
      }
      send("customer",{text:seg.text,asrMs:seg.asrMs,inputId,overlap:seg.overlap});
      // 客户端先暂停，等完整终稿再判断。只恢复当时暂停的普通播报，不把附和记成授权。
      const reason=seg.interjection && output?.started && seg.interjection.id===output.id &&
        seg.interjection.reason(seg.text,seg.prosody);
      if (reason) {
        send("backchannel",{id:output.id,inputId,reason});
        reviews?.skipped(inputId,seg.text,"已判作短附和，继续播放。请回听核实是否为插话。");
        continue;
      }
      // 受保护的开场先收齐客户的话，完播后再交给模型。受保护的结束语只记录，不重开。
      if (output?.locked && output.kind==="closing") {
        seg.preview?.cancel();
        reviews?.skipped(inputId,seg.text,"受保护的结束语期间客户开口，请核实最后表态。");
        reviewClosing();
        continue;
      }
      clearTimeout(silenceTimer);
      deadline=null;
      reminderIndex=0;
      closingDone=false;
      if (!output?.locked) interrupt();
      if (thinking) {
        if (!thinking.reply) pending.push(...thinking.batch);
        else {
          reviews?.skipped(thinking.before.inputId,thinking.before.customer,"客户在播报前继续发言，已撤销原拟答。");
          if (thinking.reply.text && !thinking.reply.ending) brain.unplayed?.(thinking.reply.text);
        }
        cancelDecision();
      }
      preconnect();
      pending.push(seg);
    }
    if (inputs.length || record) return;
    if (output && !output.locked) output.awaitReceipt?.();
    send("resume",{busy:!!thinking || !!pending.length,inputId:latestInput??inputId});
    advance();
  }
  function listen(inputId,previewAtPause,remainingMs,playedMs) {
    if (record) return;
    latestInput=inputId;
    clearTimeout(silenceTimer);
    if (output?.tail && !output.locked) clearTimeout(output.timer);
    if (inputs.length>=4) {
      record={inputId,ready:true};
      send("warning",{message:"仍有多段语音等待识别，这句未录入，请稍后重说。"});
      if (output?.locked && output.kind==="closing") reviewClosing();
      return;
    }
    // 用采集开始时的状态。终稿到达时，受保护的开场可能已经播放完毕。
    const seg=record={inputId,previewAtPause,fastPause:previewAtPause,overlap:!!output,openingOverlap:output?.kind==="opening"};
    if (reviews?.capturesAudio) seg.correctionAudio={frames:[],bytes:0};
    if (output || inputs.length || pending.length || thinking) brain.discardQuestion?.();
    // 询问授权或补齐条件时，短应答必须交给决策层，不能在媒体层当附和丢弃。
    if (output?.kind==="reply" && !output.needsAnswer && output.started && Number.isFinite(remainingMs) && remainingMs>0)
      seg.interjection=observeOverlap(output.id,remainingMs,output.text,output.previous,playedMs);
    const prepare=brain.prepare && !output && !inputs.length && !pending.length && !thinking
      ?(text,signal,prosody)=>brain.prepare(text,signal,prosody,(value,more,style)=>tentative(seg,text,signal,value,more,style),
          !seg.sentenceEnd,style=>{
            if (!closed && !signal.aborted && (record===seg || (thinking && thinking.preview===seg.preview))) speaker.warm?.(style);
          }):null;
    inputs.push(seg);
    recognize(services,seg,prepare,value=>{
      if (record===seg) send("partial",{value});
    },()=>{
      if (closed) return;
      // 主路到了就处理打断，复听只参与下一步决策。
      seg.hearing=checkHearing(seg);
      drain();
    });
  }
  function receive(msg) {
    if (closed) return;
    if (Buffer.isBuffer(msg)) {
      if (record && !record.ready) {
        record.interjection?.push(msg);
        if (record.correctionAudio) retainCorrectionAudio(record,msg);
        record.asr.write(msg);
      }
      return;
    }
    const {type,id,text}=msg;
    const inputId=Number.isSafeInteger(msg.inputId)?msg.inputId:undefined;
    if (type==="hangup") return reviews?end():close();
    if (type==="dial" && !brain) {
      try {
        const candidate=services.openStudio(msg);
        if (msg.scoring===true) reviews=turnReviews(services,candidate,publish,msg.criteria,msg);
        brain=candidate;
      }
      catch (err) {
        if (!(err instanceof LabError)) throw err;
        if (err instanceof ReferenceConfigError) {
          // 快照会去掉最前面的空白，返回编辑框里的实际行号。
          const references=msg.materials?.references??"";
          const leading=references.slice(0,references.length-references.trimStart().length);
          return send("briefError",err.forEditor(leading.match(/\n/gu)?.length??0));
        }
        return send("briefError",{message:err.message});
      }
      behavior=brain.behavior;
      limitTimer=setTimeout(()=>end(true),behavior.maxSec*1000);
      limitTimer.unref?.();
      send("dialReady",{name:brain.name,promptVersion:brain.promptSnapshot?.id});
      play({text:brain.opening,info:"主动开场",reason:configured("开场白",brain.opening,"opening")},"opening");
      // 不等待鉴权才播开场。只有真正收到客户语音时，才建立识别连接并发送音频。
      services.warmRecognition?.().catch(()=>console.warn("开场识别鉴权未就绪，后续录音将重新获取。"));
    } else if (!brain) return;
    else if (type==="start") listen(inputId,msg.previewAtPause===true,msg.remainingMs,msg.playedMs);
    else if (type==="voiceResume" && record?.preview && inputId===record.inputId) {
      brain.discardQuestion?.();
      record.prosody=undefined;
      record.partial=undefined;
      record.interim=undefined;
      record.preview.cancel();
    } else if (type==="pause" && record && !record.ready && inputId===record.inputId) {
      if (!(output?.locked && output.kind==="closing")) preconnect();
      record.prosody=voiceContext(msg.prosody);
      // 停顿信号可能晚于上一段残句很久。只重放最近一个稳定窗口内的临时稿。
      // 续说之后必须等新的识别事件，云端已断句则仍可直接准备。
      if (record.partial && (!record.fastPause || record.sentenceEnd || performance.now()-record.partialAt<=60))
        record.preview?.observe(record.partial,record.sentenceEnd);
    } else if (type==="stop" && record && (inputId==null || inputId===record.inputId)) {
      const seg=record;
      record=null;
      if (seg.ready) return drain();
      seg.stopAt=performance.now();
      seg.prosody=voiceContext(msg.prosody);
      seg.asr.stop();
    } else if (type==="text" && typeof text==="string" && text.trim() && text.length<=160) {
      latestInput=inputId;
      if (inputs.length>=4) {
        send("warning",{message:"仍有多段语音等待识别，这句未录入，请稍后重发。"});
        if (output?.locked && output.kind==="closing") reviewClosing();
        return;
      }
      if (output || inputs.length || pending.length || thinking) brain.discardQuestion?.();
      inputs.push({text:text.trim(),ready:true,asrMs:null,inputId,overlap:!!output,openingOverlap:output?.kind==="opening"});
      drain();
    } else if (["play","done","abort"].includes(type)) receipt(type,id);
  }
  send("hello",{models:services.models,scenarios:services.scenarios,defaults:services.defaults});
  status();
  return {receive,close};
}
module.exports={studioSession};
