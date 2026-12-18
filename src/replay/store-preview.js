"use strict";
const { interpret } = require("./interpret.js");
const { frame, equivalent, agrees, localReply, replacementCity } = require("./store-meaning.js");

// 只容忍末尾句号、空白变化，不能把疑问、否定或中途新增的条件当作等价。
const literal = text => text.trim().replace(/[。.]$/, "");
const key = ({speechId, job, question, previousId}) => JSON.stringify([speechId, job, question, previousId]);
const changed = /不对|不是|不在|不去|不要|不需要|算了|改[到成为回]|换[到成为回]|说错|口误|别查/;

async function bounded(result, waitMs = 350) {
  let timer;
  try {
    return await Promise.race([result,
      new Promise(resolve => {timer = setTimeout(() => resolve(null), waitMs);})]);
  } finally {
    clearTimeout(timer);
  }
}

// 单通单段，至多追加一次明确的换城预查。候选不能更改正式队列或启动播放。
function createPreview({ enabled, planning, fast, voice, phrase, understand, lookup, trace, waitMs = 350 }) {
  let slot, next;
  function discard(reason) {
    voice?.reset(reason);
    if (slot) trace("previewDrop", {speechId:slot.speechId, reason});
    slot = null;
    if (reason === "hangup") next = null;
  }
  function start(s, type, value, work) {
    if (s[type]) return;
    const info = s.id ? {questionId:s.id, type, value} : {speechId:s.speechId, type, value};
    trace("previewStart", info);
    const result = Promise.resolve().then(work).then(data => {
      trace(slot===s || next===s ? "previewReady" : "previewReturned", info);
      return data;
    }).catch(err => {
      trace("previewError", {...info, reason:err.message});
      return null;
    });
    s[type] = {info, result};
  }
  function prepareQuestion(s, mode) {
    start(s, "wording", mode, async () => {
      const line = await phrase(mode, {city:null, district:null});
      const expected = mode === "askCity" ? /城市|哪个市|哪座城/ : /区/;
      if (!expected.test(line) || interpret(line).city || /推荐|查到|已确认/.test(line))
        throw Error("提前追问必须与具体地点和业务结果无关");
      if (slot===s && mode==="askCity") voice?.prepare({speechId:s.speechId},{mode,city:null,text:line});
      return line;
    });
  }
  // 只投一份高概率草稿。城市未知时不能预选城市；问区域时沿用正式目录，
  // 只在下一句话明确给出区域或不限时才做对应判断。
  function plan({id, expect, job, text}, districts) {
    if (!planning || !enabled) return;
    next = {id, expect, city:job.city, districts, text, job:JSON.stringify(job)};
    trace("questionPlan", {id, expect, city:job.city, districts:districts.length});
    if (expect === "city") prepareQuestion(next, "askDistrict");
  }
  function cancelQuestion(id) {
    if (next?.id === id) {
      trace("planDrop", {id, reason:"interrupted"});
      next = null;
    }
  }
  function active(ctx) {
    return next && ctx.previousId === next.id && ctx.question === next.text &&
      JSON.stringify(ctx.job) === next.job ? next : null;
  }
  function tryCity(s, question, city) {
    const wording=question?.wording || s.wording;
    if (!voice || s.preparing || !s.lookup || wording?.info.value!=="askDistrict") return;
    s.preparing=true;
    Promise.all([s.lookup.result,wording.result]).then(([rows,text])=>{
      if (slot===s && rows && text && new Set(rows.map(r=>r.district)).size>1)
        voice.prepare({speechId:s.speechId},{mode:"askDistrict",city,text});
    });
  }
  function revise(ctx,city) {
    if (slot?.replacement===city || slot?.exhausted) return;
    const exhausted=Boolean(slot?.replacement);
    discard("replaceCity");
    const s=slot={key:key(ctx),speechId:ctx.speechId,replacement:city,exhausted};
    if (exhausted) return;
    start(s,"lookup",city,()=>lookup(city));
    s.lookup.result.then(rows=>{
      if (slot!==s || !rows) return;
      const mode=!rows.length ? "missing" : new Set(rows.map(r=>r.district)).size>1 ? "askDistrict" : null;
      if (!mode) return;
      start(s,"wording",mode,async()=>{
        const text=await phrase(mode,{city,district:null});
        if (slot===s) voice?.prepare({speechId:s.speechId},{mode,city,text});
        return text;
      });
    });
  }
  function preview(ctx) {
    const {text, speechId, job} = ctx;
    if (!enabled || !Number.isSafeInteger(speechId) || speechId < 0) return;
    voice?.begin(speechId);
    if (slot && slot.key !== key(ctx)) discard("context");
    const replacement=fast && ctx.canRevise && replacementCity(text);
    if (replacement) return revise(ctx,replacement);
    if (slot?.replacement) {
      discard("replaceAgain");
      slot={key:key(ctx),speechId,blocked:true,exhausted:true};
    }
    const p = interpret(text);
    const stop = changed.test(text) || (fast && /不过|但是|不想|别去|算了|不去|不方便/.test(text)) ||
      p.uncertain || p.correction || p.hold === "wait" ||
      p.withdrawn.length || p.noCallback || p.goodbye || p.topics.some(t => t !== "store");
    if (stop) {
      voice?.reset("revision");
      if (slot && !slot.blocked) {
        discard("revision");
        slot = {key:key(ctx), speechId, blocked:true};
      }
      return;
    }
    if (slot?.blocked || (!job && !/店|展厅|地址|看车/.test(text))) return;
    const s = slot ||= {key:key(ctx), speechId};
    if (s.lookup && p.city !== s.lookup.info.value) {
      discard("location");
      slot = {key:key(ctx), speechId, blocked:true};
      return;
    }
    // “我在武”足以准备一个通用问题，却不能据此选城市。
    const mode = !job && !p.city ? "askCity" :
      job && !job.city && (p.city || /我在|住在|这边|位于/.test(text)) ? "askDistrict" : null;
    const question = active(ctx);
    if (mode && !question?.wording) prepareQuestion(s, mode);
    if (p.city && p.city !== job?.city) start(s, "lookup", p.city, () => lookup(p.city));
    if (p.city) tryCity(s,question,p.city);
    if (fast && localReply(text,ctx,question)) return;
    const meaning = planning && frame(text, ctx, question);
    // 连续两次增量先出现门店、再明确询问位置时，本机能独立证明
    // 唯一允许的动作是问城市。不能用这条捷径选店、改任务或报地址。
    // 单次跳变、地名、复杂要求仍需模型。避免在超时后串行重问同一件事。
    const clean = text.normalize("NFKC").replace(/[\s,]/g, "");
    const growing = s.stem && clean.length > s.stem.length && clean.startsWith(s.stem);
    if (meaning?.intent === "find" && growing && !s.intent) {
      s.local = {meaning, text};
      trace("localFrame", {speechId, intent:meaning.intent});
    } else {
      if (!meaning || !agrees(meaning, s.local?.meaning)) s.local = null;
      if (!s.local && (p.city || (!job && p.topics.includes("store")) || meaning))
        start(s, "intent", literal(text), () => understand(ctx));
    }
    s.stem = /(?:门店|店铺|店|展厅)$/.test(clean) ? clean : null;
  }

  function take(ctx) {
    voice?.seal(ctx);
    const s = slot;
    const question = active(ctx);
    next = null;
    slot = null;
    const city=fast && ctx.canRevise && replacementCity(ctx.text);
    const direct=fast && (city ? {intent:"continue",city,district:"",any:false} :
      localReply(ctx.text,ctx,question));
    const valid = s && !s.blocked && s.key === key(ctx) &&
      (s.replacement ? s.replacement===city && !s.exhausted : !city && !changed.test(ctx.text));
    const planned = question && !s?.blocked && !changed.test(ctx.text);
    // 终稿已到时，不让一个失联的预请求无限拖住本轮。
    return async (type, value, fallback) => {
      if (type==="intent" && direct && ctx.current()) {
        trace("confirmedReply",{speechId:ctx.speechId,source:city?"replacement":"answer",...direct});
        return direct;
      }
      if (type === "intent" && valid && s.local && ctx.current()) {
        const proof = equivalent(s.local.text, ctx, question);
        if (agrees(proof, s.local.meaning)) {
          trace("semanticHit", {speechId:ctx.speechId, source:"local", ...proof});
          return proof;
        }
        trace("semanticMiss", {speechId:ctx.speechId, reason:"conditions"});
      }
      const candidate = (valid && s[type]) || (planned && type === "wording" && question.wording);
      const same = candidate && candidate.info.value === value;
      const proof = planning && type === "intent" && candidate &&
        equivalent(candidate.info.value, ctx, question);
      if (same || proof) {
        const result = await bounded(candidate.result, waitMs);
        if (!ctx.current()) return null;
        if (result !== null && (!proof || agrees(proof, result))) {
          if (proof && !same) trace("semanticHit", {speechId:ctx.speechId, source:"model", ...proof});
          if (candidate.info.questionId) trace("planHit", {id:question.id, speechId:ctx.speechId});
          trace("previewHit", candidate.info);
          return result;
        }
        if (proof) trace("semanticMiss", {speechId:ctx.speechId, reason:result ? "conflict" : "unavailable"});
        trace("previewMiss", candidate.info);
      }
      return ctx.current() ? fallback() : null;
    };
  }
  function canOffer(ctx) {
    return slot && slot.key===key(ctx) && !slot.blocked && !slot.replacement && active(ctx)?.expect==="district";
  }
  return {preview, discard, take, plan, cancelQuestion, canOffer};
}
module.exports = { createPreview, literal, bounded };
