const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgent } = require("../src/replay/agent.js");
const scenes = require("../src/replay/scenarios.js");

const expected = {
  change: ["杭州湖畔体验店在晴川路 8 号。"],
  insert: ["云舟的起售价是 23.8 万元。", "武汉云港体验店在星桥路 16 号。"],
  wait: ["云舟是 7 座车。", "星野是 5 座车。"],
  noise: ["杭州湖畔体验店营业到 19:30。"],
  stock: [],
  decline: ["武汉云港体验店营业到 20:00。"],
  discard: ["云舟的起售价是 23.8 万元。"]
};

function replay(events, prepare) {
  const agent = createAgent({ prepare });
  for (const e of events) agent.dispatch(e);
  return agent.state;
}

for (const scene of scenes) {
  test(scene.title + " · 开启预备和关闭预备时业务行为保持一致", () => {
    const s = replay(scene.events, true);
    const cold = replay(scene.events, false);
    assert.deepEqual(s.delivered.map(d => d.text), expected[scene.id]);
    for (const field of ["transcript", "facts", "delivered", "unresolved", "pending", "ended"])
      assert.deepEqual(s[field], cold[field], field);
    assert.equal(s.current, null);
    assert.equal(s.pending.length, 0);
    assert.equal(s.unresolved.length, scene.id === "stock" ? 1 : 0);
    assert.equal(s.ended, scene.id === "decline");
    assert.equal(cold.stats.prepared, 0);
    if (scene.id === "change") {
      assert.equal(s.stats.reused, 1);
      assert.equal(s.stats.ignored, 1);
    }
    if (scene.id === "discard") {
      assert.equal(s.stats.prepared, 1);
      assert.equal(s.stats.reused, 0);
    }
  });
}

test("拒绝回电后补齐车型，仍回答客户主动问的价格", () => {
  const a = createAgent();
  a.dispatch({ type: "final", text: "不用回电，多少钱？" });
  assert.equal(a.state.current.kind, "clarify");
  a.dispatch({ type: "play", id: 1 });
  a.dispatch({ type: "done", id: 1 });
  a.dispatch({ type: "final", text: "云舟" });
  assert.match(a.state.current.text, /云舟.*23\.8/);
  a.dispatch({ type: "play", id: 2 });
  a.dispatch({ type: "done", id: 2 });
  assert.equal(a.state.current.kind, "end");
  assert.ok(a.state.facts.noCallback);
});

test("普通告别被追问打断，无依据时不提回电", () => {
  const s = replay([{ type: "final", text: "再见" }, { type: "final", text: "星野几座？" },
    { type: "play", id: 2 }, { type: "done", id: 2 }]);
  assert.equal(s.current.kind, "end");
  assert.doesNotMatch(s.current.text, /回电/);
});

test("多段半句保留车型，等待超时仅提醒一次", () => {
  const s = replay(["云舟现在是", "那个", "几座？"].map(text => ({ type: "final", text })));
  assert.match(s.current.text, /云舟.*7/);
  const timer = replay([{ type: "final", text: "等一下" }, { type: "tick", at: 12000 }, { type: "tick", at: 30000 }]);
  assert.equal(timer.transcript.filter(m => m.kind === "clarify").length, 1);
});

test("无法理解的事件和倒退时钟不能污染已有通话状态", () => {
  const a = createAgent();
  a.dispatch({ type: "final", text: "星野几座", at: 220 });
  const before = structuredClone(a.state);
  assert.throws(() => a.dispatch({ type: "final", text: " ", at: 250 }), TypeError);
  assert.throws(() => a.dispatch({ type: "play", id: 1, at: 219 }), RangeError);
  assert.throws(() => a.dispatch({ type: "unknown" }), TypeError);
  assert.deepEqual(a.state, before);
});
