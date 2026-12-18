"use strict";
// 仅用于复核已经发生的请求：输入完全一致才能取出对应模型返回。
// 可替换门店数据验证选择过程；若替换改变模型输入则明确中止，不套用旧答。
const fs = require("node:fs");
const {isDeepStrictEqual} = require("node:util");
const {createAgent} = require("../src/replay/agent.js");
const {createStoreGuide} = require("../src/replay/store-guide.js");
const {directory} = require("./guide.js");

async function review(catalog, events, partials = false) {
  const records = events.filter(e => e.action === "llmRequest").map(request => ({
    ...request, answer: events.find(e => e.action === "llmResult" && e.id === request.id)?.text
  }));
  const trace = [];
  const log = (name, data) => trace.push({name, data});
  const skill = createStoreGuide({
    recover:false,
    lookup:directory(catalog, log), trace:log,
    fast:partials && events.some(e=>e.action==="options" && e.fast),
    // 旧附件没有提问计划，不能把今天新增的模型请求强加给历史记录。
    planning:partials && events.some(e=>e.action === "trace" &&
      ["questionPlan","semanticHit","semanticMiss"].includes(e.name)),
    async generate(purpose, system, input) {
      const record = records.find(e => !e.used && e.purpose === purpose && isDeepStrictEqual(e.data, input));
      if (!record?.answer) throw Error("此请求没有相同输入的已存模型结果");
      record.used = true;
      return record.answer;
    }
  });
  const agent = createAgent({skill});
  const answers = [];
  const withReceipts = partials && events.some(e => e.action === "play");
  let segment = 1;
  for (const e of events) {
    if (withReceipts && ["play","done","cut"].includes(e.action)) {
      const row = answers.at(-1);
      if (!row || agent.state.current?.id !== e.id) throw Error("回执与请求编号不一致");
      if (e.action === "cut") agent.dispatch({type:"sound", speechId:segment});
      else agent.dispatch({type:e.action, id:e.id});
      row.playback = e.action;
      row.pending = agent.state.pending.length;
      row.delivered = agent.state.delivered.length;
      continue;
    }
    if (e.action !== "vendor" || !["partial","final"].includes(e.event) || !e.text.trim()) continue;
    if (e.event === "partial") {
      if (partials) await agent.dispatch({type:e.event, at:e.ms, speechId:segment, text:e.text});
      continue;
    }
    await agent.dispatch({type:"final", at:e.ms, speechId:segment++, text:e.text});
    const turn = agent.state.current;
    if (!turn) continue;
    // 旧记录只检查内容。含回执的复核按实际中断和完播更新上一轮上下文。
    if (!withReceipts) {
      agent.dispatch({type:"play", id:turn.id});
      agent.dispatch({type:"done", id:turn.id});
    }
    answers.push({text:turn.text, kind:turn.kind, pending:agent.state.pending.length,
      delivered:agent.state.delivered.length, store:turn.job.storeId || null});
  }
  // 末轮如果是追问，play 触发的下一轮预请求可能仍在微任务队列中。
  await new Promise(setImmediate);
  if (!answers.length) throw Error("没有可复核的门店答复");
  if (partials && (records.some(r=>!r.used) || trace.some(e=>["previewError","prepareError"].includes(e.name))))
    throw Error("提前请求与留存结果不匹配，请检查事件或重新推理");
  return {answers, trace};
}
module.exports = {review};
if (require.main === module) {
  const [, , file, catalog] = process.argv;
  if (!file || !catalog) throw Error("请指定本机事件文件和公开门店目录");
  const events = fs.readFileSync(file, "utf8").trim().split("\n").map(s => JSON.parse(s));
  review(catalog, events, process.argv.includes("--partials")).then(data => console.log(JSON.stringify(data.answers, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
