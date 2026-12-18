"use strict";
// 封题后使用。仅将客户原话送入本地主题分类器，评分字段在所有决策完成后读取。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createAgent } = require("../src/replay/agent.js");
const prompt=require("../src/shared/prompt").promptFor(__filename);
const legal = ["price", "store", "stock", "seats", "hours", "none"];
function classify(id, text) {
  return {
    id,
    system: prompt("classify"),
    user: text, max_tokens: 24,
    json_schema: { type: "object", properties: { topic: { type: "string", enum: legal } }, required: ["topic"], additionalProperties: false }
  };
}
function extract(row) {
  if (!row || row.truncated) return null;
  let data;
  try { data = JSON.parse(row.text); } catch { return null; }
  return data && Object.keys(data).length === 1 && legal.includes(data.topic) ? data.topic : null;
}
function simulate(record, create, suggest) {
  let index = 0;
  const bot = create({ suggestTopic: utterance => suggest?.(record.id + "/" + index, utterance) });
  const s = bot.state;
  for (const text of record.turns) {
    if (index > 0 && s.current) {
      if (record.interrupted.includes(index - 1)) {
        bot.dispatch({ type: "play", id: s.current.id });
        bot.dispatch({ type: "sound" });
      } else {
        for (let i = 0; s.current && i < 16; i++) {
          const id = s.current.id;
          bot.dispatch({ type: "play", id });
          bot.dispatch({ type: "done", id });
        }
        if (s.current) throw Error("未能排空待播队列");
      }
    }
    bot.dispatch({ type: "final", text });
    index++;
  }
  const c = s.current, job = c?.job;
  return { kind: s.ended ? "end" : s.waiting ? "wait" : c?.kind || "listen",
    topic: job?.topic ?? null, model: job?.model ?? s.facts.model, city: job?.city ?? s.facts.city,
    noCallback: s.facts.noCallback, text: c?.text || "" };
}
function score(actual, expected) {
  const failed = ["kind", "topic", "city", "model", "noCallback"].filter(k => expected[k] != null && actual[k] !== expected[k]);
  return { passed: failed.length === 0, failed, actual };
}
function run() {
  const [mode, filename, output, oldPath] = process.argv.slice(2);
  const source = fs.readFileSync(filename);
  const cases = JSON.parse(source);
  if (!Array.isArray(cases) || !cases.length || new Set(cases.map(r => r.id)).size !== cases.length)
    throw Error("案例集合为空或编号重复");
  if (mode === "input") {
    for (const r of cases) r.turns.forEach((line, i) => console.log(JSON.stringify(classify(r.id + "/" + i, line))));
    return;
  }
  if (mode !== "score") throw Error("需要 input 或 score");
  const baseline = oldPath ? require(path.resolve(oldPath)).createAgent : null;
  const rows = output ? fs.readFileSync(output, "utf8").trim().split("\n").map(x => JSON.parse(x)) : [];
  const map = new Map(rows.map(x => [x.id, x]));
  if (map.size !== rows.length) throw Error("重复推理记录");
  const activated = [];
  const decisions = cases.map(({id, turns, interrupted}) => {
    const r = { id, turns, interrupted };
    const arms = { rules: simulate(r, createAgent) };
    if (baseline) arms.base = simulate(r, baseline);
    if (output) arms.hybrid = simulate(r, createAgent, (key, text) => {
      const prediction = map.get(key);
      if (!prediction) throw Error("缺推理记录 " + key);
      // 模型仅分类当前片段，包含前半段的拼接输入不能借用末段标签。
      if (text !== turns[Number(key.split("/").at(-1))]) return null;
      activated.push(key);
      return extract(prediction);
    });
    return arms;
  });
  const results = decisions.map((arms, i) => {
    const {id, group, expected} = cases[i];
    if (!expected?.kind || typeof expected.noCallback !== "boolean") throw Error("缺少评分字段 " + id);
    const record = {id, group};
    for (const [arm, actual] of Object.entries(arms)) record[arm] = score(actual, expected);
    return record;
  });
  const counts = Object.fromEntries(Object.keys(decisions[0]).map(k => [k, results.filter(r => r[k].passed).length]));
  console.log(JSON.stringify({ sha256: crypto.createHash("sha256").update(source).digest("hex"),
    n: results.length, counts, activated, malformed: rows.filter(x => extract(x) === null).length, results }, null, 2));
}
module.exports = { simulate, classify, extract, score };
if (require.main === module) run();
