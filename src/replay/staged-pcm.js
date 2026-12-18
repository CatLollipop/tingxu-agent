"use strict";

// 单通媒体适配器。候选流与正式播放分离，即使收到完整 PCM 也不返回可播放对象。
// 仅当正式 speak 精确匹配时转交流，若丢包、超时或音色版本不符就退回常规合成。
function stagedPcm({profile, now, limit=16*16000, ttl=30000, report=()=>{}}) {
  let pending, highest=0;
  function discard(stream, reason) {
    if (stream.failed) return;
    stream.failed=true;
    stream.pcm.fill(0);
    if (pending===stream) pending=null;
    report("discard",{candidateId:stream.id,reason});
  }
  function drop(candidateId,reason) {
    if (pending && candidateId===pending.id) discard(pending,reason);
  }
  function open(e) {
    const id=e.candidateId;
    if (e.type!=="prepareAudio" || !Number.isSafeInteger(id) || id<=highest || profile!==e.profile ||
        !Number.isSafeInteger(e.speechId) || e.speechId<0 || !e.text ||
        !["askCity","askDistrict","missing","share"].includes(e.mode))
      throw Error("候选编号或合成配置无效");
    if (pending) drop(pending.id,"superseded");
    highest=id;
    pending={id, speechId:e.speechId, text:e.text, mode:e.mode, start:now(), available:0, flushed:false, pcm:Buffer.alloc(limit)};
    const stream=pending;
    function current() {
      if (stream.adopted) return !stream.failed;
      if (pending!==stream) return false;
      if (now()-stream.start>ttl) drop(id,"expired");
      return pending===stream;
    }
    return {
      write(chunk) {
        if (!current()) return;
        if (stream.flushed || !Buffer.isBuffer(chunk) || !chunk.length || chunk.length%2 ||
            stream.available+chunk.length>limit) return discard(stream,"invalidPacket");
        stream.available+=chunk.copy(stream.pcm,stream.available);
      },
      end(bytes) {
        if (!current()) return;
        if (bytes!==stream.available || !bytes || stream.flushed) return discard(stream,"incomplete");
        stream.flushed=true;
        report("ready",{candidateId:id,bytes});
      },
      fail(){discard(stream,"synthesisFailed");}
    };
  }
  function consume(e) {
    if (!pending || pending.id!==e.candidateId || e.type!=="speak") return null;
    const kind=({share:"answer",missing:"unknown",askCity:"clarify",askDistrict:"clarify"})[pending.mode];
    if (!Number.isSafeInteger(e.id) || e.id<=0 || e.speechId!==pending.speechId ||
        pending.text!==e.text || e.profile!==profile || kind!==e.kind || now()-pending.start>ttl) {
      drop(pending.id,"mismatch");
      return null;
    }
    // 正式授权后沿用正常的首包缓冲要求，合成尚未结束时直接交接同一个流。
    // 一旦已经出声，后续错误只能中止本轮，绝不能重放前缀或伪造完播。
    if (pending.claimed) return null;
    const stream=pending, at=now();
    stream.claimed=true;
    return {
      read() {
        if (stream!==pending) return null;
        if (!stream.flushed && stream.available<960) {
          if (now()-at<=350) return undefined;
          drop(stream.id,"timeout");
          return null;
        }
        stream.adopted=true;
        pending=null;
        report("used",{candidateId:e.candidateId,id:e.id});
        return stream;
      },
      cancel(){discard(stream,"revoked");}
    };
  }
  return {open,consume,drop,close(){if (pending) drop(pending.id,"closed");}};
}
module.exports={stagedPcm};
