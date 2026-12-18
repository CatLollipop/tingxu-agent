"use strict";
// 每类检查给出相反顺序或不同条件，统计各类不满足契约的次数。独立于盲测数据。
const { resolve } = require("node:path");
const { createAgent } = require(process.argv[2] ? resolve(process.argv[2]) : "../src/replay/agent.js");
const groups = {};
function trial(key, events, ok) {
  const a = createAgent();
  for (const event of events) a.dispatch(typeof event === "string" ? { type: "final", text: event } : event);
  const g = groups[key] ??= { n: 0, failed: 0 };
  g.n++;
  if (!ok(a.state)) g.failed++;
}
const play = id => ({ type:"play", id });
const done = id => ({ type:"done", id });
for (const city of ["武汉", "杭州"]) {
  const other = city === "武汉" ? "杭州" : "武汉";
  const base = city + "哪里有店？";
  for (const ask of ["不是" + city + "，是" + other, "改到" + other, "不对，我在" + other]) {
    for (const old of [play(1), done(1), done(0)]) {
      trial("旧播放回执", [base, play(1), ask, old], s => s.current?.text.includes(other) && !s.delivered.length);
    }
  }
  for (const text of ["嗯。", "呃", "嗯嗯"]) {
    trial("短附和不重播", [base, play(1), { type:"sound" }, text],
      s => s.current?.id === 1 && s.current.phase === "playing" && s.stats.cancelled === 0);
  }
  for (const late of ["quiet", "final", "partial"]) {
    trial("迟到的上一段事件", [base, play(1), { type:"sound", speechId:5 },
      { type:"sound", speechId:6 }, { type:late, speechId:5, text:other }],
      s => s.current?.id === 1 && s.current.phase === "paused" && s.facts.city === city && !s.partial);
  }
  for (const n of [1, 2, 10, 30]) {
    trial("临时稿乱序与挂断", [base, play(1), ...Array(n).fill({ type:"partial", text:other }), { type:"hangup" }, done(1)],
      s => s.ended && !s.current && !s.delivered.length && s.facts.city === city);
  }
  for (const mode of ["等一下", "我想问一下", "那个云舟现在是"]) {
    trial("等待期间开口", [mode, { type:"sound", at:1000 }, {type:"tick", at:13000}],
      s => !s.current && s.sounding);
  }
  for (const clause of ["别再联系我", "不要打电话", "不用回电了"]) {
    trial("拒绝与查询并存", [clause + "，" + city + "营业到几点？", play(1), done(1)],
      s => s.facts.noCallback && s.delivered[0]?.topic === "hours" && s.current?.kind === "end");
  }
}
for (const model of ["云舟", "星野"]) {
  for (const topic of ["多少钱", "几座", "有现车吗"]) {
    trial("多次输入不等于多次交付", [model + topic, model + topic, play(2), done(2), done(2)],
      s => s.delivered.length === (topic === "有现车吗" ? 0 : 1));
  }
  for (const x of ["开门", "上班"]) {
    trial("营业终点不能冒充开门时间", ["武汉几点" + x + "？", model + "的店武汉几点" + x + "？"],
      s => s.current?.kind !== "answer");
  }
}
console.log(JSON.stringify(groups, null, 2));
if (Object.values(groups).some(g => g.failed)) process.exitCode = 1;
