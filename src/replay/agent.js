// 单次通话的决策内核。浏览器和 Node 回放器共用播放与交付逻辑，接入异步岗位时须等待终稿处理完成。
(function (root) {
  "use strict";
  const { interpret } = typeof module !== "undefined" ? require("./interpret.js") : root.TingxuInterpret;
  const labels = { store: "购买地点", hours: "营业时间", stock: "现车", delivery: "交付时间", price: "起售价", seats: "座位" };

  // 全部为虚构的练习资料。缺少库存工具，不从门店资料猜库存。
  const models = { 云舟: { seats: 7, price: "23.8" }, 星野: { seats: 5, price: "16.9" } };
  const stores = { 武汉: ["云港体验店", "星桥路 16 号", "20:00"], 杭州: ["湖畔体验店", "晴川路 8 号", "19:30"] };
  const jobKey = job => JSON.stringify([job.topic, job.city, job.model, job.detail]);

  // 复述常有语气词变化。只消除问法差异，保留具体车型、门店和时间等限定词。
  function requestKey(text) {
    return text.normalize("NFKC").replace(/[\s,。.!?]/g,"").replace(/^我说/,"")
      .replace(/有没有现车/g,"有现车").replace(/现车吗/g,"现车").replace(/[呢啊呀]$/,"");
  }

  function request(topic, facts, text = "") {
    const local = ["store", "hours", "stock", "delivery"].includes(topic);
    const detail = topic === "hours" && /开门|上班|开始营业/.test(text) ? "open"
      : topic === "price" && /落地价|落地多少钱/.test(text) ? "total" : null;
    return { topic, city: local ? facts.city : null, model: ["store", "hours"].includes(topic) ? null : facts.model, detail };
  }

  // 一次只交付一个可核实的信息点。追问和缺资料都不能算作已回答。
  function resolve(job) {
    const { topic, city, model } = job;
    if (job.detail === "open") return { kind: "unknown", text: "我这里没有准确的开门时间，需要门店确认。" };
    if (job.detail === "total") return { kind: "unknown", text: "我这里只有起售价，无法确认落地总价。" };
    if (topic === "delivery") return {kind:"unknown", text:"提车时间还得跟门店核实，我这里暂时没法确认。"};
    if (["price", "seats", "stock"].includes(topic) && !model)
      return { kind: "clarify", text: "您想了解云舟还是星野？" };
    if (["store", "hours", "stock"].includes(topic) && !city)
      return { kind: "clarify", text: "您想在哪个城市看车？" };
    if (topic === "stock")
      return { kind: "unknown", text: city + "的" + model + "有没有现车，我这里查不到实时库存，需要门店核实。" };
    if (topic === "price") return { kind: "answer", text: model + "的起售价是 " + models[model].price + " 万元。" };
    if (topic === "seats") return { kind: "answer", text: model + "是 " + models[model].seats + " 座车。" };
    const shop = stores[city];
    if (!shop) return { kind: "unknown", text: "我手头没有" + city + "的门店资料，暂时无法确认。" };
    return { kind: "answer", text: city + shop[0] + (topic === "hours" ? "营业到 " + shop[2] + "。" : "在" + shop[1] + "。") };
  }

  function createAgent({ waitMs = 12000, fragmentMs = 1800, prepare = true, suggestTopic = null, skill = null } = {}) {
    for (const n of [waitMs, fragmentMs]) if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("等待时间必须为正整数");
    const s = {
      now: 0, facts: { city: null, model: null, noCallback: false }, pending: [], delivered: [], unresolved: [],
      current: null, draft: null, partial: "", sounding: false, waiting: null, log: [], transcript: [], ended: false,
      recovery: null, changes: [], reviews: [],
      stats: { prepared: 0, reused: 0, cancelled: 0, paused: 0, resumed: 0, ignored: 0 }
    };
    let nextId = 0, lastTopic = null, fragment = "", closing = false;
    let speechId = -1, closedSpeech = -1, revision = 0, lastInput = null, storeSource = null;
    function note(action, detail) {
      s.log.push({ at: s.now, action, detail });
    }
    function ignore(reason) {
      s.stats.ignored++;
      note("忽略", reason);
    }
    function plan(kind, text, job = null) {
      const turn = { role: "agent", at: s.now, id: ++nextId, kind, text, job, phase: "ready" };
      s.current = turn;
      s.transcript.push(turn);
      note("待播", "#" + turn.id + " " + text);
    }
    function invalidate() {
      if (s.current) {
        if (s.current.phase==="playing" || s.current.previous==="playing")
          skill?.conversation?.observe({id:s.current.id,text:s.current.text,receipt:"interrupted"});
        skill?.cancelQuestion?.(s.current.id);
        s.current.phase = "cancelled";
        s.stats.cancelled++;
        note("撤销", "#" + s.current.id + " 未收到完整播放回执，保留未答问题");
        s.current = null;
      }
    }
    function pause() {
      s.sounding = true;
      const cur = s.current;
      if (cur && cur.phase !== "paused") {
        cur.previous = cur.phase;
        cur.phase = "paused";
        s.stats.paused++;
        note("暂缓", "#" + cur.id + " 先听客户，不清除原任务");
      }
    }
    function clearDraft() {
      s.draft = null;
      s.partial = "";
      s.sounding = false;
    }
    function end() {
      revision++;
      invalidate();
      skill?.discardPreview?.("hangup");
      clearDraft();
      s.waiting = null;
      s.recovery = null;
      s.ended = true;
      const outstanding=skill?.conversation?.snapshot().pending || s.pending;
      note("通话结束", "未解决 " + (s.unresolved.length + outstanding.length) + " 项，没有发起外部操作");
    }
    function updateFacts(current, parsed) {
      return { ...current, model: parsed.model || current.model, city: parsed.city || current.city, noCallback: current.noCallback || parsed.noCallback };
    }
    function preview(text) {
      pause();
      s.partial = text;
      s.draft = null;
      // 只给岗位一份上下文快照，临时输入不能操作队列和播放。
      if (skill) {
        skill.preview?.({text, speechId, ...skillContext()});
        return;
      }
      const p = interpret(text);
      if (!prepare || p.uncertain || p.hold || p.noCallback || p.goodbye || p.topics.length !== 1) {
        note("临时识别", "等待正式终稿，不发起动作");
        return;
      }
      const job = request(p.topics[0], updateFacts(s.facts, p), text);
      const result = resolve(job);
      if (result.kind !== "answer") {
        note("临时识别", "资料不足，继续听");
        return;
      }
      s.draft = { job, result };
      s.stats.prepared++;
      note("预备", labels[job.topic] + " · 只读样本资料，尚未放音");
    }
    function choose(draft) {
      const job = s.pending[0];
      if (!job) return;
      const hit = draft && jobKey(draft.job) === jobKey(job);
      if (hit) {
        s.stats.reused++;
        note("复用", "终稿问题与所需条件一致");
      } else if (draft) note("丢弃预备", "终稿问题或条件已变化");
      const result = hit ? draft.result : resolve(job);
      plan(result.kind, result.text, job);
    }

    function resume() {
      if (s.current?.phase !== "paused") return;
      s.current.phase = s.current.previous;
      s.stats.resumed++;
      note("恢复", "沿用播放编号 #" + s.current.id);
    }
    function skillContext() {
      const previous = s.transcript.findLast(t => t.role === "agent" && t.phase === "done" && t.kind !== "recovery");
      return {
        job: s.pending[0] ? {...s.pending[0]} : null,
        question: previous?.text || "",
        previousId: previous?.id,
        previousJob: previous?.job ? {...previous.job} : null
      };
    }
    // 可选异步岗位共享原有的待答队列和完播记账。先记下终稿确认的条件，
    // 再等待查询与拟答，期间新的声音、终稿或挂断都能使旧结果失效。
    async function consult(text, retry = false) {
      const version = ++revision, source = speechId;
      const current = () => !s.ended && !s.sounding && revision === version;
      const context = skillContext();
      const result = await skill.decide({
        text, current, speechId:source, retry, ...context, retractStore:lastInput?.retractStore,
        last: s.delivered.at(-1) || null,
        onDecision(decision) {
          if (!current()) return;
          if (decision.declined) s.facts.noCallback=true;
          const subjects=decision.recognized.filter(t=>t.status==="review").map(t=>t.field);
          if (decision.review || decision.unconfirmed.length || subjects.length)
            s.reviews.push({speechId:source,reason:"context",subjects});
          if (decision.hold) s.waiting={kind:decision.hold,until:s.now+(decision.hold==="wait"?waitMs:fragmentMs)};
          for (const item of decision.changes) s.changes.push({kind:item.op,field:item.field,speechId:source});
          lastInput.tracked=decision.asked.length>0;
          if (retry && (lastInput.tracked || decision.next) && s.recovery?.speechId===source &&
              s.recovery.issue.stage!=="lookup") {
            s.unresolved=s.unresolved.filter(t=>t!==s.recovery.issue);
            s.recovery=null;
          }
        },
        remember(job) {
          if (!current()) return;
          s.pending = job ? [job] : [];
          storeSource = job ? lastInput : null;
          s.facts.city = job?.city || null;
        }
      });
      if (!current()) ignore("新声音或挂断已使拟答失效");
      else if (result?.kind === "recovery") {
        if (!retry) {
          const issue = {topic:"request", stage:result.stage, speechId:source, text};
          // 查询失败已有门店待办，库存等问题也已逐项记录，不重复加入“其他问题”。
          if (result.stage !== "lookup" && !lastInput?.tracked && storeSource !== lastInput) {
            s.unresolved.push(issue);
            lastInput.items.push(issue);
          }
          s.recovery = {speechId:source, issue, attempts:0};
          plan("recovery",result.text);
          s.current.speechId = source;
        } else note("恢复失败", "保留未解决事项，不再次播放提示");
      } else if (result?.kind==="guide" && skill.conversation?.receipt && result.job?.guidance) {
        if (typeof result.text!=="string" || !result.text.trim()) throw Error("缺少咨询答复");
        plan(result.kind,result.text,result.job);
        s.current.speechId=source;
      } else if (result?.kind==="acknowledge" && skill.conversation?.allows) {
        if (typeof result.text!=="string" || !result.text.trim()) throw Error("缺少纠正确认语");
        plan(result.kind,result.text);
        s.current.speechId=source;
      } else if (result) {
        if (!s.pending.length || !["answer", "clarify", "unknown"].includes(result.kind) ||
            typeof result.text !== "string" || !result.text.trim()) throw Error("岗位返回无效");
        plan(result.kind, result.text, s.pending[0]);
        if (result.kind==="answer" && skill.conversation && s.current.job?.taskId)
          s.current.ticket=skill.conversation.ticket(s.current.job.taskId);
        s.current.speechId = source;
        if (retry) s.current.retryOf = source;
        if (result.expect) s.current.expect = result.expect;
      }
      return s;
    }
    function retryFailure(id) {
      const item = s.recovery;
      if (!skill || !item || id !== item.speechId || id !== speechId || item.attempts ||
          s.sounding || s.current || !item.notified) return ignore("恢复请求已过期或尚未完成提示");
      item.attempts++;
      note("恢复", "沿用同段终稿，不追加客户消息");
      return consult(item.issue.text, true);
    }
    // 当前岗位只能交付门店信息。其余明确问题各自留档，不能让一次门店查询清空。
    function trackRequests(p, text) {
      const changes = p.changes || [];
      if (p.noCallback) s.facts.noCallback = true;
      // 只有复核线索时，禁止把可能的纠正写入客户档案或当作办理许可。
      if (p.review) s.reviews.push({speechId, reason:p.review});
      for (const kind of changes) {
        s.changes.push({kind, speechId});
        if (kind === "changeContact") s.facts.contactNeedsConfirmation = true;
        if (kind === "declineContact") s.facts.contactDeclined = true;
        if (kind === "declineHome") s.facts.homeVisitDeclined = true;
        if (kind === "stopIntro" || kind === "endInterest") s.facts.stopIntro = true;
        if (kind === "changeBrand" || kind === "endInterest") s.facts.model = null;
      }
      const retractStore = changes.includes("retractLast") && lastInput && storeSource === lastInput;
      if (changes.includes("retractLast") && lastInput) {
        if (lastInput.city && (!skill || retractStore)) s.facts.city = null;
        if (lastInput.model) s.facts.model = null;
        if (skill) s.unresolved = s.unresolved.filter(x => !lastInput.items.includes(x));
        else s.pending = s.pending.filter(j => !lastInput.topics.includes(j.topic));
      }
      const items = [];
      let tracked = false;
      if (skill) {
        s.unresolved = s.unresolved.filter(j => !p.withdrawn.includes(j.topic));
        if (p.noCallback) s.unresolved = s.unresolved.filter(j=>j.topic !== "contact");
        const topics = [...p.topics, ...(p.extra || [])].filter(k => k !== "store" &&
          !(k === "contact" && s.facts.noCallback));
        for (const topic of topics) {
          tracked = true;
          if (!s.unresolved.some(j => j.topic === topic && j.text && requestKey(j.text) === requestKey(text))) {
            const item = {topic, speechId, text};
            items.push(item);
            s.unresolved.push(item);
          }
        }
      }
      lastInput = {city:p.city, model:p.model, topics:p.topics, items, tracked, retractStore};
    }
    function accept(text) {
      const draft = s.draft;
      clearDraft();
      // 只对信息播报中的短附和恢复，不把肯定、拒绝、回应问题当成噪声。
      if (s.current?.phase === "paused" && s.current.previous === "playing"
          && s.current.kind === "answer" && /^(?:嗯嗯?|呃)[，。,. ]*$/.test(text)) {
        s.transcript.push({ role: "customer", at: s.now, text });
        note("短附和", "不作为同意或交付依据");
        skill?.discardPreview?.("backchannel");
        return resume();
      }
      invalidate();
      s.waiting = null;
      s.transcript.push({ role: "customer", at: s.now, text });
      note("正式终稿", text);
      s.recovery = null;
      const utterance = fragment + text;
      const p = interpret(utterance);
      if (skill) {
        fragment = "";
        if (skill.conversation) {
          if (p.noCallback) s.facts.noCallback=true;
          lastInput={items:[],tracked:false};
          return consult(text);
        }
        if (p.hold === "fragment" || (p.hold === "wait" && !p.topics.length)) {
          skill.discardPreview?.("hold");
          const wait = p.hold === "wait";
          s.waiting = {kind:p.hold, until:s.now + (wait ? waitMs : fragmentMs)};
          if (!wait) fragment = utterance.replace(/[，。.…]+$/g, "").slice(-500);
          note("等待", "等客户说完，不提交半句");
          return;
        }
        trackRequests(p,utterance);
        return consult(utterance);
      }
      trackRequests(p,utterance);
      // 模型只补充未命中的主题，不能覆盖明确的表达、授权、主体、等待或业务事实。
      if (suggestTopic && !p.topics.length && !p.withdrawn.length && !p.uncertain && !p.greeting &&
          !p.goodbye && !p.hold && !p.correction && !p.changes?.length && !p.noCallback && !s.pending.length &&
          !closing && utterance.replace(/[？?，。 ]/g, "").length >= 4) {
        const suggestion = suggestTopic(utterance);
        if (typeof suggestion === "string" && Object.hasOwn(labels, suggestion)) {
          p.topics.push(suggestion);
          note("模型建议", labels[suggestion] + " · 仍由已知资料决定能否回答");
        } else note("模型弃答", "保留原有判断");
      }
      fragment = "";
      // 禁回电只限制本通动作，不能借此推断跨业务黑名单或已写入外部系统。
      if (p.noCallback) {
        s.facts.noCallback = true;
        closing = true;
        note("拒绝回电", "停止主动推进，只处理客户本轮明确提出的问题");
      }
      if (p.goodbye) {
        closing = true;
        if (!p.topics.length) return farewell();
      }
      if (p.hold && !p.noCallback && !p.goodbye) {
        const isWait = p.hold === "wait";
        s.waiting = { kind: p.hold, until: s.now + (isWait ? waitMs : fragmentMs) };
        if (!isWait) fragment = utterance.replace(/[，。.…]+$/g, "").slice(-500);
        return note("等待", isWait ? "客户要求等一下，暂停推进" : "表达尚未完整，留出续说时间");
      }
      if (p.withdrawn.length) {
        s.pending = s.pending.filter(job => !p.withdrawn.includes(job.topic));
        if (p.withdrawn.includes(lastTopic)) lastTopic = null;
        note("撤回诉求", p.withdrawn.map(topic => labels[topic]).join("、"));
      }
      // 只否认旧值时先清空相应条件，等待补全。保留旧播放的原始快照。
      for (const field of p.uncertainFields) {
        s.facts[field] = null;
        s.pending = s.pending.map(job => ({ ...job, [field]: null }));
      }
      if (p.uncertain && !p.noCallback && !p.goodbye) return plan("clarify", "我没听准，您能再确认一下吗？");
      const old = s.facts;
      s.facts = updateFacts(old, p);
      const changed = s.facts.city !== old.city || s.facts.model !== old.model;
      const topics = p.topics.slice();
      if (p.noCallback || p.goodbye) {
        s.unresolved.push(...s.pending.filter(job => !topics.includes(job.topic)));
        s.pending = [];
        if (!topics.length || p.uncertain) return farewell();
      }
      // 先处理插问。独立问题保留各自车型，不把新话题无条件套到旧问题上。
      if (!closing && !topics.length && !s.pending.length && lastTopic && (changed || p.correction) && !p.changes?.length) topics.push(lastTopic);
      const incoming = topics.map(topic => request(topic, s.facts, utterance));
      const backlog = s.pending.map(job => {
        const revise = p.correction || !topics.length || topics.includes(job.topic);
        const revised = request(job.topic, {
          city: (revise && p.city) || job.city || s.facts.city,
          model: (revise && p.model) || job.model || s.facts.model
        });
        return { ...revised, detail: job.detail };
      });
      const queue = [...incoming, ...backlog.filter(job => !p.correction || !topics.includes(job.topic))];
      s.pending = Array.from(new Map(queue.map(job => [jobKey(job), job])).values());
      if (topics.length) lastTopic = topics[0];
      if (p.changes?.length && !topics.length && !changed && !closing) return note("更新诉求","不继续追问已停止的事项");
      if (s.pending.length) return choose(draft);
      if (closing) return farewell();
      if (p.withdrawn.length) return note("继续听", "不再追答已撤回的问题");
      if (p.greeting) return note("继续听", "仅收到问候，不重复介绍身份");
      plan("clarify", p.model ? "您想了解" + p.model + "的哪方面？" : "您具体想了解什么？");
    }

    function farewell() {
      plan("end", s.facts.noCallback ? "好的，不再安排回电。再见。" : "好的，再见。");
    }
    function playback(type, id) {
      const c = s.current;
      if (!c || c.id !== id) return ignore("播放编号已失效 #" + id);
      if (type === "play" && c.phase === "ready") {
        c.phase = "playing";
        if (c.kind==="guide") skill.onStart?.(c.job,id);
        // 以实际首帧为准。仅在该问题成为上次完播后，下一轮才能使用计划。
        if (c.expect) skill?.onQuestion?.({id, expect:c.expect, job:{...c.job}, text:c.text});
        return note("开始播放", "#" + id);
      }
      if (type !== "done" || c.phase !== "playing") return ignore("播放状态不符 #" + id);
      c.phase = "done";
      s.current = null;
      skill?.conversation?.observe({id:c.id,text:c.text,receipt:"done"});
      if (c.ticket) skill.conversation.delivered(c.ticket);
      if (c.kind==="guide") skill.conversation.receipt(c.job.guidance,c.id);
      skill?.onComplete?.({id, kind:c.kind, expect:c.expect, job:{...c.job}});
      note("完播回执", "#" + id + " · 记录实播，不推断客户是否理解");
      if (c.kind === "end") return end();
      if (c.kind === "recovery") {
        if (s.recovery?.speechId === c.speechId) s.recovery.notified = true;
        return;
      }
      if (c.retryOf !== undefined && s.recovery?.speechId === c.retryOf) {
        // 恢复为结构化待办或实际答复后才去掉失败副本；新的澄清本身不算回答。
        s.unresolved = s.unresolved.filter(j => j !== s.recovery.issue);
        s.recovery = null;
      }
      if (c.kind === "answer" || c.kind === "unknown") {
        s.pending.shift();
        if (c.kind === "answer") s.delivered.push({ ...c.job, text: c.text, id });
        else if (!c.job?.taskId) s.unresolved.push(c.job);
        if (s.pending.length) return choose();
      }
      if (closing && c.kind !== "clarify") farewell();
    }

    function dispatch(e) {
      if (!e || !["partial", "final", "sound", "quiet", "play", "done", "retry", "playbackFailed", "tick", "hangup"].includes(e.type))
        throw new TypeError("无法识别的演练事件");
      if (e.at !== undefined && (!Number.isSafeInteger(e.at) || e.at < s.now)) throw new RangeError("事件时钟不能倒退");
      if (["partial", "final"].includes(e.type) && (typeof e.text !== "string" || !e.text.trim() || e.text.length > 500))
        throw new TypeError("请输入 1 至 500 字的客户表达");
      // 只有媒体端提供同通递增的声音段编号，才能区分跨段乱序和重复终稿。
      const identified = e.speechId !== undefined && ["sound", "partial", "final", "quiet"].includes(e.type);
      if (identified && (!Number.isSafeInteger(e.speechId) || e.speechId < 0)) throw new TypeError("声音段编号非法");
      if (e.at !== undefined) s.now = e.at;
      if (s.ended) ignore("通话已经结束");
      else if (identified && (e.speechId < speechId || e.speechId <= closedSpeech)) {
        ignore("过期声音段 #" + e.speechId);
      }
      else switch (e.type) {
        case "partial":
          revision++;
          if (identified) speechId = e.speechId;
          preview(e.text.trim()); break;
        case "final":
          if (identified) {
            if (e.speechId > speechId) clearDraft();
            closedSpeech = speechId = e.speechId;
          }
          return accept(e.text.trim()) ?? s;
        case "sound":
          revision++;
          if (identified && e.speechId > speechId) {
            skill?.discardPreview?.("newSegment");
            clearDraft();
            speechId = e.speechId;
          }
          pause(); break;
        case "quiet":
          skill?.discardPreview?.("quiet");
          if (identified) closedSpeech = speechId = e.speechId;
          clearDraft();
          if (s.current?.phase === "paused") {
            resume();
          } else note("继续听", "已排除环境声");
          break;
        case "play": case "done": playback(e.type, e.id); break;
        case "retry": return retryFailure(e.speechId) ?? s;
        case "playbackFailed":
          if (!s.current || e.id !== s.current.id) return ignore("故障编号已过期");
          invalidate();
          skill?.discardPreview?.("playbackFailed");
          note("播放故障","保留待办，不重播已发出的内容");
          break;
        case "tick":
          if (s.waiting && s.now >= s.waiting.until && !s.sounding) {
            s.waiting = null;
            fragment = "";
            plan("clarify", "您现在方便继续说吗？");
          } else note("继续听", "未到提醒时间或客户正在说话");
          break;
        case "hangup": end(); break;
      }
      return s;
    }
    return { state: s, dispatch, ...(skill?.conversation ? {conversation:skill.conversation} : {}) };
  }
  const api = { createAgent, labels };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Tingxu = api;
})(globalThis);
