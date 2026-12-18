"use strict";
const {judge,pendingReview}=require("../studio/judge");
const {canReviewCorrection}=require("../studio/turn-correction");
const {LabError}=require("../services/config");
const maxAudioBytes=24*16000;

// 这里保留实际送给主路识别的 PCM。字节异常或超过上限时整段不可回放，不能截半段冒充原声。
function retainCorrectionAudio(segment,pcm) {
  if (!pcm.length) return;
  const clip=segment.correctionAudio;
  if ((clip.bytes+=pcm.length)>maxAudioBytes || pcm.length%2 || clip.frames.length>=2400) {
    segment.correctionAudio=null;
    return;
  }
  clip.frames.push(Buffer.from(pcm));
}

// 运营只需要本轮结束时能核对的事实，不下发原始工作记录、内部提示或待播提案。
function customerState(work) {
  const ledger=work?.ledger;
  if (!ledger) return;
  const {certainty,basis,gap}=ledger.本轮判断??{};
  const list=parts=>parts.filter(Boolean).join("；");
  return {certainty,basis,gap,
    needs:list((ledger.需求??[]).map(n=>n.quote+"（"+n.status+"）")),
    limits:list([...(ledger.限制与确认??[]).map(row=>row.type+" · "+row.subject),
      ...(work.conditions??[]).map(row=>row.key+" · "+row.quote+(row.doubt?"（待核）":""))]),
    permissions:list((ledger.授权与拒绝??[]).map(row=>row.type+" · "+row.subject+
      "（"+[row.scope,row.status].filter(Boolean).join("，")+"）"))||"暂无明确记录",
    tasks:list((work.tasks??[]).filter(t=>["待答","暂缓"].includes(t.status)).map(t=>t.topic+"（"+t.status+"）"))};
}

// 评分只旁观当前通话。先固定本轮决策前的证据，再按实际播放回执提交，不能反写客户状态。
function turnReviews(services,brain,publish,criteria="",dialMessage) {
  if (typeof criteria!=="string" || criteria.length>1500)
    throw new LabError("本场验收标准最多 1500 字。");
  const waiting=[],active=new Set();
  const promptSnapshot=brain.promptSnapshot;
  const recorder=dialMessage && services.correction;
  const dial=recorder && structuredClone({scenarioId:dialMessage.scenarioId,brief:dialMessage.brief,
    materials:dialMessage.materials,behavior:dialMessage.behavior,ledger:dialMessage.ledger,scoring:true,criteria});
  const clips=new WeakMap();
  let count=0,ending=false,disposed=false;
  function emit(event) {
    if (disposed) return;
    try {publish(event);}
    catch {console.warn("无法传递评分事件，请检查工作台连接。");}
  }
  function snapshot(batch,customer,revisions) {
    const facts={inputId:batch.at(-1)?.inputId,customer,overlap:batch.some(s=>s.overlap),revisions};
    let before=facts;
    try {
      const context=brain.assessmentContext();
      if (criteria.trim()) context.guidance={...context.guidance,本场验收标准:criteria.trim()};
      before={...context,...facts};
    } catch {
      console.warn("本轮评审缺少决策前快照。");
    }
    if (recorder) {
      const clip={parts:batch.map(seg=>seg.correctionAudio),openingOverlap:batch.some(seg=>seg.openingOverlap),
        prosody:batch.at(-1)?.prosody};
      try {clip.replayState=brain.captureReplay?.();}
      catch {console.warn("本轮纠正材料缺少完整的决策快照。");}
      clips.set(before,clip);
    }
    return before;
  }
  function recordCorrection(job,result) {
    if (!recorder || !job?.clip || !job.turn.customer) return;
    const {turn,event,clip}=job;
    if (!canReviewCorrection({result,reply:turn.reply,receipt:event.receipt})) return;
    const {guidance,history,work,progress,revisions,overlap,hearing,after}=turn;
    const previousAssistant=history?.findLast(([speaker])=>["我方","我方（无响应提醒）"].includes(speaker))?.[1];
    const total=clip.parts.reduce((size,part)=>size+(part?.bytes??0),0);
    const pcm=total>=1600 && total<=maxAudioBytes && clip.parts.every(part=>part?.bytes)
      ?Buffer.concat(clip.parts.flatMap(part=>part.frames),total):undefined;
    const id=recorder.record({dial,turn:event.turn,inputId:event.inputId,outputId:event.outputId,customer:turn.customer,
      reply:event.reply,receipt:event.receipt,decisionTrace:event.decisionTrace,result,promptVersion:promptSnapshot?.id,
      replyEvidence:{warning:turn.reply?.warning,hold:turn.reply?.hold,planned:turn.reply?.planned,prepared:turn.reply?.prepared,
        repairRejected:turn.reply?.repairRejected},
      context:{guidance,history,work,progress,revisions,overlap,openingOverlap:clip.openingOverlap,prosody:clip.prosody,hearing,after},
      previousAssistant,pcm,replayState:clip.replayState});
    if (id) return {correctionId:id,hasAudio:!!pcm};
  }
  function report(event,result,job) {
    if (disposed) return;
    let estimatedYuan;
    // 账本读取失败也要交付评分，不能由评审通道影响正常播报。
    try {estimatedYuan=services.meter.estimatedYuan();}
    catch {console.warn("评分后读取本机体验账本失败。");}
    let correction;
    try {correction=recordCorrection(job,result);}
    catch {console.warn("无法保留本轮纠正材料，请核对本机评分记录。");}
    emit({...event,result,estimatedYuan,...correction});
  }
  function start(before,reply={},outputId) {
    const event={type:"score",turn:++count,inputId:before.inputId,outputId,customer:before.customer,
      reply:reply.text||"",decisionTrace:reply.decisionTrace,receipt:"pending"};
    emit({...event,result:null});
    return {event,before,reply};
  }
  function skipped(inputId,customer,reason) {
    report({type:"score",turn:++count,inputId,customer,reply:"",receipt:"missed"},pendingReview(reason));
  }
  function finish(item,receipt,uncertain) {
    if (!item || item.event.receipt!=="pending") return;
    const {event,reply,before}=item;
    event.receipt=receipt;
    if (uncertain) return report(event,pendingReview(uncertain));
    if (waiting.length>=6) return report(event,pendingReview("后台评审排队已满，保留本轮记录供复核。"));
    let after;
    try {
      after=structuredClone({work:brain.work?.(),progress:brain.progress()});
      event.customerState=customerState(after.work);
    }
    catch {return report(event,pendingReview("无法读取本轮结束状态，请人工复核。"));}
    // 通话未结束也能看出回执已到，避免把后台评分耗时误认成播报延迟。
    emit({...event,result:null});
    const job={event,turn:{...before,reply,receipt,after},clip:clips.get(before),abort:new AbortController()};
    // 排队和两次请求共用时限。最迟到时转人工，挂断后不会无限占用连接。
    job.timer=setTimeout(()=>{
      const i=waiting.indexOf(job);
      if (i>=0) waiting.splice(i,1);
      job.abort.abort();
      if (i>=0) {
        report(event,pendingReview("排队超时，请人工复核。"));
        drain();
      }
    },20000);
    job.timer.unref?.();
    waiting.push(job);
    setImmediate(drain);
  }
  function drain() {
    if (disposed) return;
    if (ending && !active.size && !waiting.length) {
      emit({type:"scoreEnd"});
      disposed=true;
      return;
    }
    while (active.size<2 && waiting.length) {
      const job=waiting.shift();
      active.add(job);
      const {signal}=job.abort;
      judge(services.generate,job.turn,signal,promptSnapshot)
        .catch(()=>pendingReview(signal.aborted?"评审超时，未给本轮打分。":"评审服务异常或证据不完整，请核对模型记录。"))
        .then(result=>report(job.event,result,job))
        .finally(()=>{
          clearTimeout(job.timer);
          active.delete(job);
          drain();
        });
    }
  }
  return {snapshot,start,finish,skipped,capturesAudio:!!recorder,end(){ending=true;drain();},close(){
    disposed=true;
    for (const job of [...active,...waiting]) {
      clearTimeout(job.timer);
      job.abort.abort();
    }
    waiting.length=0;
  }};
}
module.exports={turnReviews,retainCorrectionAudio};
