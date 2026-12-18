"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {createPreview, literal, bounded} = require("./store-preview.js");
const {interpret} = require("./interpret.js");
const {withdraws, conflicts, declinesVisit, explicitRequest, localReply} = require("./store-meaning.js");
const {ServiceFailure, serviceCalls, failureNotice, localPhrase} = require("./recovery.js");
const {createConversation} = require("./conversation.js");

// 所有业务事实只来自注入的目录。两类模型调用分别负责理解口语和拟定说法。
// 不向识别器提供城市清单或示例答案，也不给模型登记、回电、预约的权限。
const understand=prompt("understand");

const write=prompt("wording");

function parseIntent(raw, text) {
  const value = JSON.parse(raw);
  const intents = ["find", "continue", "repeat", "cancel", "unsure", "other"];
  if (!value || !intents.includes(value.intent) || typeof value.any !== "boolean") throw Error("模型意图格式有误");
  for (const key of ["city", "district"]) {
    const slot = value[key];
    if (typeof slot !== "string" || !/^[\u3400-\u9fff]{0,12}$/.test(slot)) throw Error("地名格式有误");
    if (slot && !text.replace(/\s+/g, "").includes(slot)) return {intent:"unsure"};
  }
  // “哪里都行吗”是询问。“除了某区都行”不能转成全城不限。
  if (value.any && (value.district || /除了|排除|以外|不要|不选|不去|不行|不是|不方便|不考虑|[吗么嘛？?]/.test(text)))
    return {intent:"unsure"};
  if (["find","continue","repeat"].includes(value.intent)) {
    const local = interpret(text);
    // 仅验证终稿中出现过地名不够，还要防止采纳被否定、已改掉的旧值。
    if (local.uncertainFields.includes("city") ||
        (!value.district && /(?:不要|不去|不选|排除|除了|别选|不在)[\u3400-\u9fff]{1,8}区/.test(text)) ||
        (local.city && local.city !== value.city) ||
        [value.city, value.district].some(place => place &&
          new RegExp("(?:不在|不去|不是|不要|不选|不看)(?:在|去|看)?" + place).test(text.replace(/\s/g,""))))
      return {intent:"unsure"};
  }
  return value;
}

function verbalize(raw, store) {
  const line = raw.trim();
  if (!line || line.length > 65 || /[\n\r]|没听清|(?<!我)(?:再说一遍|重复一下)|^(?:问哪个|请确认城市[。.]?$)|系统提示|提示词|占位符|只输出|你是门店|回电|登记|回访|联系您|预约|短信|微信|最近|营业|库存|试驾|转接|发给|优惠|已为|已经帮|\d/.test(line))
    throw Error("拟答包含不允许的内容");
  const tokens = line.match(/\{[^{}]*\}/g) || [];
  if (!store) {
    if (tokens.length || /[路街巷号楼]|广场/.test(line)) throw Error("询问阶段不能报地址");
    return line;
  }
  if (tokens.sort().join("") !== "{address}{name}" || /[路街巷号楼]|广场/.test(line))
    throw Error("店名和地址必须由目录提供");
  return line.replace("{name}", () => store.name).replace("{address}", () => store.address);
}

function createStoreGuide({ generate, lookup, trace = () => {}, prepare = true, preview = prepare,
  planning = preview, waitMs, fast = false, voice = null, recover = true, timeoutMs = 4000, context = false,
  grounded = false, responsibilities = false, unified = false, materials = [], scope = {}, mission:config, chooseMove, hasRecommendation }) {
  if (typeof generate !== "function" || typeof lookup !== "function") throw TypeError("需要模型和门店目录");
  if (config!==undefined && !unified) throw TypeError("岗位授权需启用单次话轮理解");
  const mission=config===undefined?null:require("./mission.js").createMission(config,chooseMove);
  let cache = null, draft = null, canRepeat = false, completedId = null;
  const drop = () => { cache = null; draft = null; };
  const services = serviceCalls({timeoutMs,recover,trace});
  const ask=(purpose,system,input,grammar)=>services.call(purpose,
    signal=>generate(purpose,system,input,signal,grammar));
  const catalog=unified ? require("./materials.js").createMaterials({materials}) : null;
  const confirmed={...scope};
  const conversation = context || grounded || responsibilities || unified ?
    createConversation({grounded,responsibilities,unified,generate:ask,mission,
      options:ledger=>catalog.options({scope:require("./sales.js").currentScope(ledger,confirmed)})}) : null;
  const sales=responsibilities || unified ?
    require("./sales.js").createSales({materials,scope:confirmed,generate:ask,conversation,catalog,mission,hasRecommendation}) : null;
  async function phrase(mode, job, store) {
    if (sales) return localPhrase(mode,store);
    const data = {mode, city:job.city, district:job.district};
    try {
      return await services.call("wording", async signal =>
        verbalize(await generate("wording", write, data, signal), store));
    } catch (err) {
      if (!(err instanceof ServiceFailure)) throw err;
      trace("localWording",{mode});
      return localPhrase(mode, store);
    }
  }
  async function classify({job, question, text}) {
    return services.call("understand", async signal => {
      const raw = await generate("understand", understand, {pending:job, previous:question, text}, signal);
      return parseIntent(raw, text);
    });
  }
  async function search(city) {
    return services.call("lookup", async signal => {
      const stores = await lookup(city, signal);
      if (!Array.isArray(stores) || stores.some(s => s.city !== city || !s.id || !s.name || !s.district || !s.address))
        throw Error("目录返回了无效的门店记录");
      return stores;
    });
  }
  const early = createPreview({enabled:preview, planning:preview && planning, fast, voice,
    phrase, understand:classify, lookup:search, trace, waitMs});
  const canRevise = ctx=>Boolean(ctx.job || (completedId!=null && completedId===ctx.previousId));
  return {
    conversation,
    preview(ctx) {
      // 临时稿没有写入会话的权限。上下文模式不复用旧单句分类器的草稿。
      if (conversation) return;
      early.preview({...ctx,canRevise:canRevise(ctx)});
      // 只有客户听完区域问题后又开口，才投入较长的地址合成。静默挂断不产生请求。
      const item=draft;
      if (!voice || !item || item.questionId!==ctx.previousId || !item.questionId ||
          item.preparedFor===ctx.speechId || !early.canOffer(ctx) ||
          ctx.job?.city!==item.store.city || withdraws(ctx.text) || conflicts(ctx.text,ctx.job)) return;
      const location=interpret(ctx.text);
      if (location.city && location.city!==item.store.city) return;
      item.preparedFor=ctx.speechId;
      item.text.then(text=>{
        if (text && draft===item && early.canOffer(ctx))
          voice.prepare({speechId:ctx.speechId,questionId:item.questionId},
            {mode:"share",city:ctx.job.city,storeId:item.store.id,text});
      });
    },
    discardPreview(reason) {
      early.discard(reason);
      if (reason==="hangup") conversation?.close();
      if (reason==="hangup") services.close();
    },
    onQuestion(question) {
      if (conversation) return;
      const districts = cache && question.job.city === cache.city ?
        [...new Set(cache.stores.map(s => s.district))] : [];
      early.plan(question, districts);
    },
    onComplete({id,kind,expect,job}) {
      completedId=kind==="answer" || kind==="unknown" ? id : null;
      if (!voice || expect!=="district" || !draft || draft.store.city!==job.city) return;
      draft.questionId=id;
    },
    cancelQuestion:early.cancelQuestion,
    onStart:(job,id)=>sales?.start(job,id),
    async decide(ctx) {
      const parsed=interpret(ctx.text);
      try {
        if (conversation) {
          // 拒绝到店和咨询可以同句出现。拒绝只限制主动推进，仍答客户主动提出的问题。
          const refusedVisit=declinesVisit(ctx.text) ||
            unified && (parsed.changes?.includes("declineVisit") || ctx.text.split(/[，,。！!；;]/u).some(declinesVisit));
          const refused=!!(parsed.noCallback || refusedVisit ||
            mission && parsed.changes?.some(c=>["endInterest","stopIntro"].includes(c)));
          if (mission && refused) sales.observe({},true);
          const decision=await conversation.accept({text:ctx.text,source:ctx.speechId,retry:ctx.retry,refused,refusedVisit});
          if (decision) sales?.observe(decision,refused);
          if (!decision || !ctx.current()) return;
          ctx.onDecision?.(decision);
          const state=conversation.snapshot();
          const next=decision.next;
          // 只承接客户亲自更正的名称。确认理解没有交付票据，也不能代替业务答复。
          if (next?.newChoice && !decision.single?.stopped && !decision.hold && !decision.review && !decision.declined &&
              !decision.unconfirmed.length && !decision.asked.length && !parsed.hold && !parsed.goodbye &&
              /^[\p{L}\p{N}+-]{1,20}$/u.test(next.value) &&
              conversation.allows(next.field,next.value,next.version)) {
            return {kind:"acknowledge",text:"明白了，您说的是"+next.value+"。"};
          }
          const stores=state.pending.filter(j=>j.topic==="store" && !j.verify && j.reason!=="confirmInterest");
          const requested=stores.find(t=>decision.asked.includes(t.id));
          const correcting=decision.changes.some(x=>x.op==="纠正" && (x.field==="地点" || x.field==="门店"));
          const active=stores.find(t=>t.id===ctx.job?.taskId);
          if (ctx.job && !active) {
            drop();
            ctx.remember(null);
          }
          const given=state.fields.find(f=>f.field==="地点" && f.source===decision.source);
          const task=stores.find(t=>t.id===decision.storeId);
          // 等待前一句理解时，执行队列仍可能是旧城市。旧版本不能借用本轮的新票据。
          const job=task && task.id===active?.id && ctx.job.taskVersion===decision.priorVersion ? ctx.job : null;
          let {city="",district="",any=false}=decision.location;
          // 模型只报了地点条件时，需同时满足正在找店、原句可还原、已有地名解析一致。
          if (task && given && !city && !district && !any && parsed.city===given.quote) {
            const checked=localReply(ctx.text,{...ctx,job:job || {topic:"store"}},{expect:"city"});
            if (checked?.city===given.quote) city=checked.city;
          }
          if (task && (decision.review || parsed.uncertainFields.includes("city") ||
              (correcting && !city && !district))) {
            drop();
            ctx.remember({topic:"store",taskId:task.id,taskVersion:task.version,city:null,district:null,any:false});
            return;
          }
          if (decision.hold || decision.review || parsed.hold || parsed.goodbye) return;
          if (sales && !requested && !correcting && ((!city && !district && !any) || unified && !task)) {
            const guidance=await sales.reply({decision,state,text:ctx.text,current:ctx.current});
            if (guidance) return guidance;
          }
          if (!task) return;
          if (!requested && !city && !district && !any && !correcting) return;
          // 只允许当前终稿有证据的位置进入只读查询。撤销、排除、改口仍过原有校验。
          if (parsed.withdrawn.includes("store") || withdraws(ctx.text) || declinesVisit(ctx.text)) return;
          const intent=requested || !job?"find":"continue";
          const p=parseIntent(JSON.stringify({intent,city,district,any}),ctx.text);
          return await resolveTurn({...ctx,job,taskId:task.id,taskVersion:task.version,confirmed:p},parsed);
        }
        return await resolveTurn(ctx,parsed);
      } catch (err) {
        if (!(err instanceof ServiceFailure)) throw err;
        if (!ctx.current() || parsed.hold) return;
        trace("replyFailed",{stage:err.stage,speechId:ctx.speechId});
        early.discard("failure");
        // 失败提示不是业务答案。保留原始终稿供显式恢复，不凭空修改城市或交付。
        return {kind:"recovery",stage:err.stage,text:failureNotice(err.stage,parsed)};
      }
    }
  };
  async function resolveTurn(ctx,parsed) {
    const {text, last, previousJob, current, remember} = ctx;
    let job=ctx.job;
    const allowed=canRevise(ctx);
    const use = early.take({...ctx,canRevise:allowed});
    const changes=parsed.changes || [];
    const cancelStore=parsed.withdrawn.includes("store") && !parsed.topics.includes("store");
    if ((fast && job && (withdraws(text) || declinesVisit(text))) || (cancelStore && fast) ||
        ((parsed.noCallback || changes.includes("changeBrand") || changes.includes("endInterest")) &&
          !parsed.topics.includes("store"))) {
      canRepeat=false;
      completedId=null;
      drop();
      remember(null);
      trace(declinesVisit(text)?"declinedVisit":"withdraw",{});
      return;
    }
    if ((fast && parsed.hold === "wait") || (parsed.goodbye && !parsed.topics.length)) return;
    if (changes.includes("retractLast")) {
      if (ctx.retractStore) {
        drop();
        completedId=null;
        canRepeat=false;
        remember(null);
        job=null;
      }
      if (!parsed.topics.includes("store")) return;
    }
    // 换号、换品牌或停止讲解，不得当成修改门店的指令。
    if (changes.length && !cancelStore && !parsed.topics.includes("store") && !parsed.city) return;
    // 岗位路由不能把明确的车型、金融等提问改成索要地址。插问不清空之前的找店任务。
    const unrelated = parsed.extra?.length && !parsed.topics.includes("store") && !cancelStore &&
        !/哪家店|去哪|哪里|地址/.test(text);
    // 没有问完城市时，不能把孤立地名当成答复。只接已在找店且主动明确报出所在地的整句。
    const volunteered = job && !job.city && (!ctx.question || ctx.previousJob?.topic==="store") &&
      /^我(?:现在|就)?在/.test(text) &&
      localReply(text,ctx,{expect:"city"});
    const explicit = volunteered || explicitRequest(text,parsed);
    let p;
    try {
      p = ctx.confirmed || await use("intent", literal(text), () => classify({...ctx,job}));
    } catch (err) {
      if (!(err instanceof ServiceFailure) || !explicit) throw err;
      p=explicit;
      trace("localIntent",{speechId:ctx.speechId});
    }
    if (!current()) return;
    if (unrelated) return;
    if (explicit && (p.intent==="other" || p.intent==="cancel" && changes.includes("stopIntro"))) {
      trace("intentConflict",{model:p.intent,accepted:explicit.intent});
      p=explicit;
    }
    trace("intent", p);
    if (p.intent === "cancel" || cancelStore || (job && withdraws(text))) {
      completedId = null;
      canRepeat = false;
      remember(null);
      drop();
      trace("withdraw", {});
      return;
    }
    if (p.intent === "other" || /(?:不是|没说|不想|不用|别)(?:要|在)?问(?:你们?的?)?(?:门店|店|地址)/.test(text)
        || interpret(text).hold === "wait") return;
    if (!job && p.intent === "repeat" && canRepeat && last?.storeId &&
        previousJob?.storeId === last.storeId && !p.city && !p.district && !p.any && !conflicts(text, last)) {
      const {id, text:line, ...prior} = last;
      remember(prior);
      return {kind:"answer", text:line};
    }
    // 上一次“未查到”已播完，客户仍能明确改到另一个城市继续找。
    const revise = allowed && previousJob?.topic === "store" && ["continue","repeat"].includes(p.intent) &&
      (p.city || (previousJob.city && p.district)) &&
      /改|换|不对|说错|口误/.test(text);
    if (!job && !["find","unsure"].includes(p.intent) && !revise) return;
    canRepeat = false;
    const city = p.city || job?.city || (revise && previousJob.city) || null;
    const reset = city !== job?.city;
    const next = {topic:"store", ...(ctx.taskId ? {taskId:ctx.taskId,taskVersion:ctx.taskVersion} : {}),
      city, district:p.any ? null : p.district || (!reset && job?.district) || null,
      any:p.any || (!p.district && !reset && job?.any) || false};
    if (p.intent === "unsure" || conflicts(text, next)) {
      drop();
      remember({...next, city:null, district:null, any:false});
      return {kind:"clarify", text:await phrase("clarify", {city:null,district:null})};
    }
    if (reset) drop();
    remember(next);
    trace("pending", next);
    const ask = mode => use("wording", mode, () => phrase(mode, next));
    if (!city) return {kind:"clarify", expect:"city", text:await ask("askCity")};
    if (!cache || cache.city !== city) {
      trace("lookup", {city});
      const stores = await use("lookup", city, () => search(city));
      if (!current()) return;
      cache = {city, stores};
      trace("found", {city, ids:stores.map(s => s.id)});
    } else trace("reuse", {city, count:cache.stores.length});
    const options = cache.stores.filter(s => !next.district || s.district === next.district);
    if (!options.length) return {kind:"unknown", text:await ask("missing")};
    // 不主张最近。不限区域时沿用目录次序。区域一旦指定，只能采用匹配记录。
    const store = options[0];
    if (!next.any && !next.district && new Set(options.map(s => s.district)).size > 1) {
      const question = ask("askDistrict");
      if (prepare && !draft) {
        // 先准备文字，待问题完整播完才评估预合成。失败仍可按正式条件重新拟答。
        const item = {store};
        draft = item;
        item.text = phrase("share", {...next, any:true}, store).then(value => {
          if (draft === item) trace("prepared", {store:store.id});
          return value;
        }).catch(err => { trace("prepareError", {reason:err.message}); return null; });
      }
      return {kind:"clarify", expect:"district", text:await question};
    }
    let answer = null;
    if (draft?.store === store) {
      const item = draft;
      answer = await bounded(item.text, waitMs);
      if (current() && !answer && draft === item) {
        draft = null;
        trace("prepareMiss", {store:store.id});
      }
    }
    if (!current()) return;
    trace("select", {id:store.id, reusedText:Boolean(answer), city, district:store.district});
    remember({...next, storeId:store.id});
    canRepeat = true;
    return {kind:"answer", text:answer || await phrase("share", next, store)};
  }
}
module.exports = { createStoreGuide, parseIntent, verbalize };
