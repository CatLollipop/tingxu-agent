"use strict";
const { createAgent } = require("../src/replay/agent.js");
const fs = require("node:fs");

// 逐段输入真实或合成识别流，单独量出规则覆盖范围。为隔离内容决策，
// 每次终稿后直接模拟完播，不能把这部分结果用于打断、首响或实际交付统计。
function replayStream(events) {
  const {dispatch, state} = createAgent();
  const kinds = {};
  let partial = 0, finals = 0, empty = 0;
  for (const e of events) {
    if (!["p","f"].includes(e.kind) || typeof e.text !== "string" || !Number.isSafeInteger(e.ms))
      throw TypeError("识别事件格式无效");
    if (!e.text.trim()) { empty++; continue; }
    const count = state.transcript.length;
    dispatch({type:e.kind === "p" ? "partial" : "final", speechId:finals, at:e.ms, text:e.text});
    if (e.kind === "p") {
      if (state.transcript.length !== count) throw Error("临时识别产生了正式对话");
      partial++;
      continue;
    }
    finals++;
    const kind = state.ended ? "ended" : state.waiting ? "waiting" : state.current?.kind || "listen";
    kinds[kind] = (kinds[kind] || 0) + 1;
    for (let j = 0; state.current && j < 16; j++) {
      const id = state.current.id;
      dispatch({type:"play", id});
      dispatch({type:"done", id});
    }
    if (state.current) throw Error("未能排空模拟队列");
  }
  dispatch({type:"hangup"});
  return {partial, finals, empty, kinds};
}
module.exports = { replayStream };
if (require.main === module) {
  const files = process.argv.slice(2);
  if (!files.length) throw Error("请指定一个或多个单通识别事件文件");
  for (const file of files) console.log(JSON.stringify(replayStream(JSON.parse(fs.readFileSync(file, "utf8")).events)));
}
