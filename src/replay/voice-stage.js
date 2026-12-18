"use strict";

// 每通电话仅保留一个候选。这里只传控制指令，没有扬声器、播放编号或音频。
// 外部合成器只可缓存 prepareAudio，收到相同候选号的 speak 才能交给媒体端。
function createVoiceStage(send, profile) {
  if (typeof profile !== "string" || !profile.trim()) throw TypeError("需要固定的合成配置版本");
  let ticket, serial=0, ended=false, segment=-1, closed=-1;
  function drop(reason) {
    if (!ticket) return;
    const {candidateId}=ticket;
    ticket=null;
    send({type:"dropAudio",candidateId,reason});
  }
  function begin(id) {
    if (id<=segment || id<=closed) return;
    if (ticket?.speechId!=null) drop("newSegment");
    segment=id;
  }
  function prepare(source, data) {
    if (ended || !data.text || ticket) return;
    if (!Number.isSafeInteger(source.speechId) || source.speechId!==segment || source.speechId<=closed) return;
    ticket={candidateId:++serial, profile, ...source, ...data};
    send({type:"prepareAudio", ...ticket});
  }
  function seal({speechId,previousId}) {
    begin(speechId);
    closed=speechId;
    if (ticket?.questionId!=null && ticket.questionId!==previousId) drop("questionChanged");
  }
  function finish(speechId, turn) {
    if (!ticket || closed!==speechId || ticket.speechId!==speechId) return;
    if (!turn?.job) return drop("noAnswer");
    const mode=turn.expect==="city" ? "askCity" : turn.expect==="district" ? "askDistrict" :
      turn.kind==="answer" ? "share" : turn.kind==="unknown" ? "missing" : null;
    if (turn.speechId!==speechId || ticket.mode!==mode || ticket.text!==turn.text ||
        ticket.city!==turn.job.city || (ticket.storeId??null)!==(turn.job.storeId??null))
      return drop("decisionChanged");
    const {candidateId}=ticket;
    ticket=null;
    return {candidateId,profile};
  }
  function reset(reason) {
    if (reason==="hangup") ended=true;
    drop(reason);
  }
  return {begin,prepare,seal,finish,reset};
}
module.exports={createVoiceStage};
