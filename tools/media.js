"use strict";
const fs = require("node:fs");
const { createAgent } = require("../src/replay/agent.js");

// 离线测量假设最后一刻仍能撤销播放。每一步只使用当时已到达的客户声道。
// 输入为 8 kHz、单声道、有符号 16 位小端 PCM，时间均以录音开始为零点。
function observe(pcm, threshold = 600) {
  if (!Buffer.isBuffer(pcm) || pcm.length < 320 || pcm.length % 2) throw TypeError("需要完整的 PCM 采样");
  const frames = [{active:false, last:-Infinity}];
  let last = -Infinity, recent = [], active = false;
  for (let offset = 0; offset + 320 <= pcm.length; offset += 320) {
    let sum = 0;
    for (let j = offset; j < offset + 320; j += 2) sum += pcm.readInt16LE(j) ** 2;
    const hit = sum / 160 >= threshold ** 2, at = offset / 16 + 20;
    if (hit) last = at;
    recent.push(hit);
    if (recent.length > 5) recent.shift();
    if (recent.filter(Boolean).length >= 3) active = true;
    if (active && at - last >= 500) { recent = []; active = false; }
    frames.push({active, last});
  }
  return (at, tail) => {
    const frame = frames[Math.floor(at / 20)];
    return Boolean(frame?.active && at - frame.last < tail);
  };
}

function probe(pcm, slots, leadMs = 80, tailMs = 200) {
  if (!Number.isSafeInteger(leadMs) || leadMs < 0 || !Number.isSafeInteger(tailMs) || tailMs < 1 || tailMs > 500)
    throw RangeError("时间参数超出实验范围");
  const detect = observe(pcm);
  return slots.map(({seq, firstSoundMs, endMs}) => {
    const t = firstSoundMs - leadMs;
    if (![seq, firstSoundMs, endMs].every(Number.isSafeInteger) || t < 0 || endMs < firstSoundMs || endMs > pcm.length / 16)
      throw RangeError("声音时标超出录音范围");
    // 用已具备放音条件的虚构回答隔离媒体控制，不能借此推断实际内容正确。
    const {state, dispatch} = createAgent();
    dispatch({type:"final", text:"星野几座"});
    if (detect(t, tailMs)) dispatch({type:"sound", at:t});
    dispatch({type:"play", id:state.current.id, at:t});
    const blocked = state.current.phase === "paused";
    let holdMs = null;
    if (!blocked) {
      for (let at = (Math.floor(t / 20) + 1) * 20; at <= Math.min(endMs, t + 400); at += 20) {
        if (!detect(at, tailMs)) continue;
        dispatch({type:"sound", at});
        if (state.current.phase === "paused") { holdMs = at - firstSoundMs; break; }
      }
    }
    return {seq, blocked, holdMs};
  });
}
module.exports = { observe, probe };
if (require.main === module) {
  const [, , audio, json, lead, tail] = process.argv;
  const rows = probe(fs.readFileSync(audio), JSON.parse(fs.readFileSync(json, "utf8")),
    lead == null ? 80 : Number(lead), tail == null ? 200 : Number(tail));
  console.log(JSON.stringify(rows, null, 2));
}
