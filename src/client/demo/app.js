"use strict";
(() => {
  const { createAgent, labels } = globalThis.Tingxu;
  const scenes = globalThis.TingxuScenarios;
  const $ = id => document.getElementById(id);
  const str = (id, value) => { $(id).textContent = value; };
  const names = { final: "识别终稿", partial: "临时识别", play: "开始播放", done: "完播回执",
    tick: "等待", sound: "疑似开口", quiet: "排除噪声", hangup: "挂断" };
  const phases = { ready: "待播", playing: "模拟播放中", paused: "已暂缓", cancelled: "已撤销", done: "已完播" };
  const seconds = t => (t / 1000).toFixed(2) + "s";
  const div = (cls, content, tag = "div") => {
    const box = document.createElement(tag);
    box.className = cls;
    if (content !== undefined) box.textContent = content;
    return box;
  };
  let agent, scene, steps, manual, timer, logView = false;

  function stop() {
    clearInterval(timer);
    timer = null;
  }
  function select(item, start = 0) {
    stop();
    scene = item;
    manual = !scene;
    steps = scene ? scene.events.slice(0, start) : [];
    $("text").value = "";
    logView = false;
    rebuild();
  }
  function rebuild() {
    agent = createAgent();
    for (const event of steps) agent.dispatch(event);
    render();
  }
  function advance() {
    if (manual || steps.length >= scene.events.length) return;
    const event = scene.events[steps.length];
    agent.dispatch(event);
    steps.push(event);
    if (steps.length === scene.events.length) stop();
    render();
  }
  function inject(event) {
    stop();
    manual = true;
    const input = { at: agent.state.now + (event.type === "tick" ? 2000 : 250), ...event };
    agent.dispatch(input);
    steps.push(input);
    render();
  }

  function dialogue(s) {
    const feed = $("feed");
    feed.replaceChildren();
    if (logView) {
      for (const row of s.log) {
        const item = div("event");
        item.append(div("stamp", seconds(row.at)), div("", row.action, "b"), div("", row.detail));
        feed.append(item);
      }
    } else {
      for (const line of s.transcript) {
        const customer = line.role === "customer";
        const box = div("bubble " + line.role + " " + (line.phase || ""));
        const title = customer ? "客户 · 正式终稿" : "听序 #" + line.id + " · " + phases[line.phase];
        box.append(div("", title + "　" + seconds(line.at), "small"), div("text", line.text));
        feed.append(box);
      }
      if (s.partial) feed.append(div("marker", "临时识别　“" + s.partial + "”"));
      if (s.draft) feed.append(div("marker", "预备内容 · 未播出　" + s.draft.result.text));
      if (s.waiting) feed.append(div("marker", "继续倾听，距提醒还有 " + seconds(Math.max(0, s.waiting.until - s.now))));
      if (s.current?.phase === "paused") feed.append(div("marker", "检测到声音，等待判断是否为插话"));
      if (s.ended) feed.append(div("marker", "通话已结束"));
    }
    if (!feed.children.length) feed.append(div("empty", manual ?
      "试试「我想去武汉看云舟，哪里有店？」也可以先发临时稿，再换个城市发终稿。" : "点击「下一步」逐个检查事件，或选择「自动演练」观察全过程。"));
    feed.scrollTop = feed.scrollHeight;
  }

  function tasks(id, list) {
    const el = $(id);
    el.replaceChildren();
    if (!list.length) el.append(div("", "暂无", "small"));
    for (const job of list) el.append(div("task", [labels[job.topic], job.model, job.city].filter(Boolean).join(" · ")));
  }
  function render() {
    const s = agent.state, c = s.current;
    const next = !manual && scene.events[steps.length];
    const paused = c?.phase === "paused";
    const state = s.ended ? "已结束" : s.partial ? "识别中" : s.sounding && !c ? "检测到声音" : s.waiting ? "等待续说" : c ? phases[c.phase] : "倾听中";
    str("title", (scene?.title || "自由演练") + (manual && scene ? " · 已接管" : ""));
    str("goal", manual ? "使用云舟、星野，咨询武汉或杭州门店、营业时间、座位、价格和库存。用下方按钮模拟媒体事件。" : scene.goal);
    str("clock", "模拟 " + seconds(s.now));
    str("status", state);
    $("status").classList.toggle("warn", !!(paused || s.waiting));
    str("step", manual ? steps.length + " 个事件" : steps.length + " / " + scene.events.length);
    str("nextLabel", manual ? "手动控制 · 每次播放需确认完播" : next ? "下一步　" + names[next.type] + (next.id ? " #" + next.id : "") : "演练完成 · 可回看事件或接管");
    $("bar").hidden = manual;
    $("bar").max = scene?.events.length || 1;
    $("bar").value = steps.length;
    $("back").disabled = !steps.length || !!timer;
    $("next").disabled = !next || !!timer;
    $("next").hidden = $("auto").hidden = manual;
    str("auto", timer ? "Ⅱ 暂停" : !next ? "▶ 重新演练" : "▶ 自动演练");
    str("restart", manual && scene ? "↺ 回到场景" : "↺ 重置");
    $("chatTab").setAttribute("aria-pressed", String(!logView));
    $("logTab").setAttribute("aria-pressed", String(logView));
    [...$("scenes").children].forEach((b, i) => b.setAttribute("aria-pressed", String(scenes[i] === scene)));
    str("manualHint", s.ended ? "请重置或新开自由演练" : manual ? "输入一句客户的话" : "手动操作将接管场景");
    str("audio", c?.phase === "playing" ? "确认完播" : "模拟播放");
    $("audio").disabled = !c || paused;
    $("noise").disabled = (!c && !s.waiting) || s.sounding;
    $("quiet").disabled = s.ended || !s.sounding;
    $("tick").disabled = !s.waiting;
    for (const id of ["text", "final", "partial", "hangup"]) $(id).disabled = s.ended;
    str("city", s.facts.city || "待确认");
    str("model", s.facts.model || "待确认");
    str("callback", s.facts.noCallback ? "明确拒绝" : "未获授权");
    tasks("pending", s.ended ? [] : s.pending);
    tasks("done", s.delivered);
    tasks("open", s.ended ? [...s.unresolved, ...s.pending] : s.unresolved);
    str("reason", s.log.length ? s.log.at(-1).action + " · " + s.log.at(-1).detail : "等待客户开口");
    $("stats").replaceChildren();
    for (const [label, key] of [["预备", "prepared"], ["复用", "reused"], ["撤销", "cancelled"], ["暂缓", "paused"]]) {
      const metric = div("", label);
      metric.prepend(div("", s.stats[key], "b"));
      $("stats").append(metric);
    }
    dialogue(s);
  }

  str("sceneCount", String(scenes.length).padStart(2, "0"));
  scenes.forEach((item, index) => {
    const b = div("", undefined, "button");
    const title = div("", item.title);
    title.append(div("", item.subtitle, "small"));
    b.append(div("num", String(index + 1).padStart(2, "0")), title);
    b.onclick = () => select(item);
    $("scenes").append(b);
  });
  $("blank").onclick = () => { select(null); $("text").focus(); };
  $("restart").onclick = () => select(scene);
  $("back").onclick = () => { steps.pop(); rebuild(); };
  $("next").onclick = advance;
  $("auto").onclick = () => {
    if (timer) { stop(); render(); return; }
    if (steps.length === scene.events.length) select(scene);
    timer = setInterval(advance, 1250);
    advance();
  };
  $("chatTab").onclick = () => { logView = false; render(); };
  $("logTab").onclick = () => { logView = true; render(); };
  function submit(type) {
    const text = $("text").value.trim();
    if (!text || agent.state.ended) { $("text").focus(); return; }
    logView = false;
    inject({ type, text });
    if (type === "final") $("text").value = "";
    $("text").focus();
  }
  $("text").onfocus = () => { if (timer) { stop(); render(); } };
  $("say").onsubmit = event => { event.preventDefault(); submit("final"); };
  $("partial").onclick = () => submit("partial");
  $("audio").onclick = () => {
    const c = agent.state.current;
    inject({ type: c.phase === "playing" ? "done" : "play", id: c.id });
  };
  $("noise").onclick = () => inject({ type: "sound" });
  for (const type of ["quiet", "tick", "hangup"]) $(type).onclick = () => inject({ type });
  $("export").onclick = () => {
    const data = { format: "tingxu/1", simulated: true, events: steps, state: agent.state };
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    link.download = "tingxu-" + (scene?.id || "free") + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  };
  select(scenes[0], scenes[0].start);
})();
