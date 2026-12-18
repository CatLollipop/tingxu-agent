const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgent } = require("../src/replay/agent.js");

// 明确指定回执所属的播放编号，避免回放时误把旧回执套给最新回复。
function fixture(options) {
  const { state: s, dispatch } = createAgent(options);
  const say = text => dispatch({ type: "final", text });
  const play = (id = s.current.id) => dispatch({ type: "play", id });
  const done = (id = s.current.id) => dispatch({ type: "done", id });
  return { s, dispatch, say, play, done };
}

test("临时识别只预备资料，终稿更换城市必须放弃原结果", () => {
  const { s, dispatch, say } = fixture();
  dispatch({ type: "partial", text: "武汉哪里有店？" });
  assert.ok(s.draft);
  assert.equal(s.current, null);
  assert.equal(s.facts.city, null);
  assert.equal(s.pending.length, 0);
  say("杭州哪里有店？");
  assert.match(s.current.text, /杭州/);
  assert.equal(s.stats.reused, 0);
});

test("改口后迟到的旧回执、重复完播都不能多记一次交付", () => {
  const { s, say, play, done } = fixture();
  say("云舟多少钱？");
  const old = s.current.id;
  play();
  say("不是云舟，是星野");
  const latest = s.current.id;
  play();
  done(old);
  assert.equal(s.current.id, latest);
  assert.equal(s.delivered.length, 0);
  done(latest);
  done(latest);
  assert.deepEqual(s.delivered.map(job => job.model), ["星野"]);
});

test("被否定的城市不能在后续单独补充城市时重新生效", () => {
  const { s, say, play, done } = fixture();
  say("武汉哪里有店？");
  play();
  say("不是武汉");
  assert.equal(s.current.kind, "clarify");
  play();
  done();
  say("杭州");
  assert.match(s.current.text, /杭州/);
  assert.doesNotMatch(s.current.text, /武汉/);
});

test("上一条未播完时用新车型追问，当前问题切换到新车型", () => {
  const { s, say, play } = fixture();
  say("云舟多少钱？");
  play();
  say("星野呢？");
  assert.equal(s.current.job.topic, "price");
  assert.equal(s.current.job.model, "星野");
  assert.match(s.current.text, /星野.*16\.9/);
});

test("两次疑似声音只暂停一次，排除噪声后恢复同一段播放", () => {
  const { s, dispatch, say, play, done } = fixture();
  say("武汉门店几点打烊？");
  const id = s.current.id;
  play();
  dispatch({ type: "sound" });
  dispatch({ type: "sound" });
  done(id);
  assert.equal(s.delivered.length, 0);
  assert.equal(s.current.phase, "paused");
  dispatch({ type: "quiet" });
  assert.equal(s.current.phase, "playing");
  assert.equal(s.current.id, id);
  done(id);
  assert.equal(s.delivered.length, 1);
  assert.equal(s.stats.paused, 1);
});

test("半句等待到期前收到续说临时稿，保留前半句车型直至正式终稿", () => {
  const { s, dispatch, say } = fixture({ fragmentMs: 1000 });
  say("那个云舟现在是");
  dispatch({ type: "partial", text: "几座", at: 910 });
  dispatch({ type: "tick", at: 1010 });
  assert.equal(s.current, null);
  say("几座？");
  assert.match(s.current.text, /云舟.*7/);
  assert.equal(s.waiting, null);
});

test("等待期满时客户刚开口，即使还没有识别文字也不催问", () => {
  const { s, dispatch, say } = fixture({ waitMs: 1000 });
  say("等我一下");
  dispatch({ type: "sound", at: 990 });
  dispatch({ type: "tick", at: 1000 });
  assert.equal(s.current, null);
  say("星野多少钱？");
  assert.match(s.current.text, /星野/);
});

test("先处理不同车型的插问，之后补答被中断的原车型问题", () => {
  const { s, say, play, done } = fixture();
  say("云舟多少钱？");
  play();
  say("星野几座？");
  assert.match(s.current.text, /星野.*5/);
  play();
  done();
  assert.match(s.current.text, /云舟.*23\.8/);
  play();
  done();
  assert.deepEqual(s.delivered.map(job => job.topic), ["seats", "price"]);
  assert.equal(s.current, null);
});

test("客户明确撤回价格问题时，补全城市后只回答购买地点", () => {
  const { s, say, play, done } = fixture();
  say("云舟多少钱？");
  play();
  say("先不问价格，我想知道哪里买");
  assert.equal(s.current.kind, "clarify");
  play();
  done();
  say("武汉");
  assert.match(s.current.text, /武汉/);
  play();
  done();
  assert.equal(s.current, null);
  assert.deepEqual(s.delivered.map(job => job.topic), ["store"]);
});

test("拒绝回电后先回答本轮问题再结束，不追问先前门店需求", () => {
  const { s, say, play, done } = fixture();
  say("你们哪里有店？");
  say("以后别给我打电话了，星野几座？");
  assert.equal(s.facts.noCallback, true);
  assert.match(s.current.text, /星野.*5/);
  play();
  done();
  assert.equal(s.current.kind, "end");
  play();
  done();
  assert.equal(s.ended, true);
  assert.deepEqual(s.delivered.map(job => job.topic), ["seats"]);
});

test("没有实时库存时如实说明，完播后保留未解决记录", () => {
  const { s, say, play, done } = fixture();
  say("武汉有云舟现车吗？");
  assert.equal(s.current.kind, "unknown");
  play();
  done();
  assert.equal(s.delivered.length, 0);
  assert.deepEqual(s.unresolved.map(job => job.topic), ["stock"]);
});

test("挂断后迟到的完播与新输入都不能再触发交付", () => {
  const { s, dispatch, say, play, done } = fixture();
  say("杭州哪里有店？");
  const id = s.current.id;
  play();
  dispatch({ type: "hangup" });
  done(id);
  say("星野多少钱？");
  assert.equal(s.ended, true);
  assert.equal(s.current, null);
  assert.equal(s.delivered.length, 0);
  assert.deepEqual(s.pending.map(job => job.topic), ["store"]);
});
