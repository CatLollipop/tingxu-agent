// 单次通话的确定性决策内核。浏览器和 Node 回放器共用一个实现。
(function (root) {
  "use strict";
  const { interpret } = typeof module !== "undefined" ? require("./interpret.js") : root.TingxuInterpret;
  const labels = { store: "购买地点", hours: "营业时间", stock: "现车", price: "起售价", seats: "座位" };

  // 全部为虚构的练习资料。缺少库存工具，不从门店资料猜库存。
  const models = { 云舟: { seats: 7, price: "23.8" }, 星野: { seats: 5, price: "16.9" } };
  const stores = { 武汉: ["云港体验店", "星桥路 16 号", "20:00"], 杭州: ["湖畔体验店", "晴川路 8 号", "19:30"] };
  const jobKey = job => JSON.stringify([job.topic, job.city, job.model]);

  function request(topic, facts) {
    const local = ["store", "hours", "stock"].includes(topic);
    return { topic, city: local ? facts.city : null, model: ["store", "hours"].includes(topic) ? null : facts.model };
  }

  // 一次只交付一个可核实的信息点。追问和缺资料都不能算作已回答。
  function resolve(job) {
    const { topic, city, model } = job;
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

  function createAgent({ waitMs = 12000, fragmentMs = 1800, prepare = true } = {}) {
    for (const n of [waitMs, fragmentMs]) if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("等待时间必须为正整数");
    const s = {
      now: 0, facts: { city: null, model: null, noCallback: false }, pending: [], delivered: [], unresolved: [],
      current: null, draft: null, partial: "", sounding: false, waiting: null, log: [], transcript: [], ended: false,
      stats: { prepared: 0, reused: 0, cancelled: 0, paused: 0, resumed: 0, ignored: 0 }
    };
    let nextId = 0, lastTopic = null, fragment = "", closing = false;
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
      invalidate();
      clearDraft();
      s.waiting = null;
      s.ended = true;
      note("通话结束", "未解决 " + (s.unresolved.length + s.pending.length) + " 项，没有发起外部操作");
    }
    function updateFacts(current, parsed) {
      return { model: parsed.model || current.model, city: parsed.city || current.city, noCallback: current.noCallback || parsed.noCallback };
    }
    function preview(text) {
      pause();
      s.partial = text;
      s.draft = null;
      const p = interpret(text);
      if (!prepare || p.uncertain || p.hold || p.noCallback || p.goodbye || p.topics.length !== 1) {
        note("临时识别", "等待正式终稿，不发起动作");
        return;
      }
      const job = request(p.topics[0], updateFacts(s.facts, p));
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

    function accept(text) {
      const draft = s.draft;
      clearDraft();
      invalidate();
      s.waiting = null;
      s.transcript.push({ role: "customer", at: s.now, text });
      note("正式终稿", text);
      const utterance = fragment + text;
      const p = interpret(utterance);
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
      if (!closing && !topics.length && !s.pending.length && lastTopic && (changed || p.correction)) topics.push(lastTopic);
      const incoming = topics.map(topic => request(topic, s.facts));
      const backlog = s.pending.map(job => {
        const revise = p.correction || !topics.length || topics.includes(job.topic);
        return request(job.topic, {
          city: (revise && p.city) || job.city || s.facts.city,
          model: (revise && p.model) || job.model || s.facts.model
        });
      });
      const queue = [...incoming, ...backlog.filter(job => !p.correction || !topics.includes(job.topic))];
      s.pending = Array.from(new Map(queue.map(job => [jobKey(job), job])).values());
      if (topics.length) lastTopic = topics[0];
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
        return note("开始播放", "#" + id);
      }
      if (type !== "done" || c.phase !== "playing") return ignore("播放状态不符 #" + id);
      c.phase = "done";
      s.current = null;
      note("完播回执", "#" + id + " · 记录实播，不推断客户是否理解");
      if (c.kind === "end") return end();
      if (c.kind === "answer" || c.kind === "unknown") {
        s.pending.shift();
        if (c.kind === "answer") s.delivered.push({ ...c.job, text: c.text, id });
        else s.unresolved.push(c.job);
        if (s.pending.length) return choose();
      }
      if (closing && c.kind !== "clarify") farewell();
    }

    function dispatch(e) {
      if (!e || !["partial", "final", "sound", "quiet", "play", "done", "tick", "hangup"].includes(e.type))
        throw new TypeError("无法识别的演练事件");
      if (e.at !== undefined && (!Number.isSafeInteger(e.at) || e.at < s.now)) throw new RangeError("事件时钟不能倒退");
      if (["partial", "final"].includes(e.type) && (typeof e.text !== "string" || !e.text.trim() || e.text.length > 500))
        throw new TypeError("请输入 1 至 500 字的客户表达");
      if (e.at !== undefined) s.now = e.at;
      if (s.ended) ignore("通话已经结束");
      else switch (e.type) {
        case "partial": preview(e.text.trim()); break;
        case "final": accept(e.text.trim()); break;
        case "sound": pause(); break;
        case "quiet":
          clearDraft();
          if (s.current?.phase === "paused") {
            s.current.phase = s.current.previous;
            s.stats.resumed++;
            note("恢复", "确认是环境声，恢复 #" + s.current.id);
          } else note("继续听", "已排除环境声");
          break;
        case "play": case "done": playback(e.type, e.id); break;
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
    return { state: s, dispatch };
  }
  const api = { createAgent, labels };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Tingxu = api;
})(globalThis);
