"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgent } = require("../src/replay/agent.js");
const { extract } = require("../tools/benchmark.js");
const { probe } = require("../tools/media.js");
const { replayStream } = require("../tools/stream.js");
const { interpret } = require("../src/replay/interpret.js");

test("分句拒绝回拨后允许补全车型，答完仍记得禁回电", () => {
  for (const denial of ["别再打。", "不用回拨，", "我没同意你们回拨！", "不需要回访，"]) {
    const {state, dispatch} = createAgent();
    dispatch({type:"final", text:denial + "我想问问起售价"});
    assert.equal(state.facts.noCallback, true);
    assert.equal(state.current.kind, "clarify");
    const deliver = () => {
      const id = state.current.id;
      dispatch({type:"play", id});
      dispatch({type:"done", id});
    };
    deliver();
    dispatch({type:"final", text:"云舟"});
    assert.match(state.current.text, /23\.8/);
    deliver();
    assert.equal(state.current.kind, "end");
    assert.equal(state.facts.noCallback, true);
  }
  for (const text of ["别再打折了。", "不需要打包。", "不要打断我。", "我同意你们回拨"]) {
    assert.equal(interpret(text).noCallback, false);
  }
});

test("发包前只依据已经收到的音频，之后的开口只能触发暂停", () => {
  const slots = [{seq:1, firstSoundMs:280, endMs:800}];
  const pcm = Buffer.alloc(16000);
  assert.deepEqual(probe(pcm, slots), [{seq:1, blocked:false, holdMs:null}]);
  pcm.fill(10, 3200);
  assert.deepEqual(probe(pcm, slots), [{seq:1, blocked:false, holdMs:-20}]);
  pcm.fill(10, 0, 3200);
  assert.deepEqual(probe(pcm, slots), [{seq:1, blocked:true, holdMs:null}]);
  assert.throws(() => probe(pcm, slots, 281), RangeError);
});

test("流式回放只统计非空终稿触发的首个动作，不输出原话", () => {
  assert.deepEqual(replayStream([
    {ms:0, kind:"p", text:"云舟几座"},
    {ms:40, kind:"f", text:"稍等一下"},
    {ms:90, kind:"f", text:"星野几座"},
    {ms:100, kind:"f", text:""}
  ]), {partial:1, finals:2, empty:1, kinds:{waiting:1, answer:1}});
});

test("声音段终结以后不再接收同段终稿，稍后的新段仍可纠正", () => {
  const {dispatch, state} = createAgent();
  dispatch({type:"final", speechId:7, text:"武汉哪里有店"});
  const first = state.current;
  dispatch({type:"final", speechId:7, text:"杭州哪里有店"});
  dispatch({type:"partial", speechId:6, text:"云舟几座"});
  assert.equal(state.current, first);
  assert.equal(state.partial, "");
  assert.equal(state.facts.city, "武汉");
  dispatch({type:"final", speechId:8, text:"改成杭州"});
  assert.equal(state.facts.city, "杭州");
  assert.notEqual(state.current.id, first.id);
});

test("语音段标识错误不能污染时钟", () => {
  const {dispatch, state} = createAgent();
  for (const speechId of [-1, 0.1, "1"]) {
    assert.throws(() => dispatch({type:"sound", speechId, at:100}), TypeError);
    assert.equal(state.now, 0);
  }
});

test("主题建议只介入未知问题，不改变拒绝、等待和已知意图", () => {
  let count = 0;
  for (const text of ["稍等一下", "不用回电了", "云舟多少钱", "你好"]) {
    const {dispatch} = createAgent({suggestTopic: () => { count++; return "seats"; }});
    dispatch({type:"final", text});
  }
  assert.equal(count, 0);
  const {dispatch, state} = createAgent({suggestTopic: () => { count++; return "stock"; }});
  dispatch({type:"partial", text:"武汉云舟车库里还有吗"});
  assert.equal(count, 0);
  assert.equal(state.current, null);
  dispatch({type:"final", text:"武汉云舟车库里还有吗"});
  assert.equal(count, 1);
  assert.equal(state.current.kind, "unknown");
  assert.equal(state.delivered.length, 0);
});

test("不接纳截断、越权或多余字段的分类结果", () => {
  const valid = '{"topic":"price"}';
  assert.equal(extract({text:valid}), "price");
  assert.equal(extract({text:valid, truncated:true}), null);
  for (const text of ["非法", "null", '{"topic":"price","price":1}', '{"topic":"call"}', '{"topic":"__proto__"}']) {
    assert.equal(extract({text}), null);
  }
});

test("预备的起售价不能当成落地总价", () => {
  const {dispatch, state} = createAgent();
  dispatch({type:"partial", text:"云舟多少钱"});
  assert.ok(state.draft);
  dispatch({type:"final", text:"云舟落地多少钱"});
  assert.equal(state.current.kind, "unknown");
  assert.equal(state.stats.reused, 0);
});
