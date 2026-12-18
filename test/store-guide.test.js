"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgent } = require("../src/replay/agent.js");
const { createStoreGuide, parseIntent, verbalize } = require("../src/replay/store-guide.js");
const { directory } = require("../tools/guide.js");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

// 这里注入可控模型和虚构店，分别检查工具、记忆和交付。真实录音不随测试入库。
const rows = [
  {id:"n", city:"青岛", district:"市北", name:"青岛蓝湾店", address:"白帆街七号"},
  {id:"s", city:"青岛", district:"市南", name:"青岛晴海店", address:"白帆街六号"},
  {id:"h", city:"杭州", district:"西湖", name:"杭州风荷店", address:"晴空巷五号"}
];
function demo({search, prepare = true, speak} = {}) {
  const queries = [], trace = [], interpretations = [];
  const skill = createStoreGuide({
    prepare,
    async generate(purpose, _, input) {
      if (purpose === "understand") return JSON.stringify(interpretations.shift());
      if (speak) return speak(input);
      return input.mode === "share" ? "可以去{name}，在{address}。" : input.mode;
    },
    trace(name, data) { trace.push({name, data}); },
    async lookup(city) {
      queries.push(city);
      return search ? search(city) : rows.filter(r => r.city === city);
    }
  });
  const {dispatch, state} = createAgent({skill});
  let id = 0;
  const tell = (text, intent, data = {}) => {
    interpretations.push({intent, city:"", district:"", any:false, ...data});
    return dispatch({type:"final", speechId:++id, text});
  };
  const play = () => {
    const id = state.current.id;
    dispatch({type:"play", id});
    dispatch({type:"done", id});
  };
  return {queries, trace, dispatch, state, tell, play};
}

test("查店任务跨过两轮澄清，查询在客户选择之前执行，完整播放后才交付", async () => {
  const d = demo();
  await d.tell("哪儿能看实车", "find");
  assert.equal(d.state.current.text, "askCity");
  d.play();
  assert.equal(d.state.pending.length, 1);
  assert.equal(d.queries.length, 0);
  await d.tell("青岛", "continue", {city:"青岛"});
  assert.deepEqual(d.queries, ["青岛"]);
  assert.equal(d.state.current.text, "askDistrict");
  d.play();
  d.dispatch({type:"partial", speechId:3, text:"不需要"});
  assert.equal(d.state.current, null);
  assert.equal(d.state.pending[0].city, "青岛");
  await d.tell("都挺好", "continue", {any:true});
  assert.match(d.state.current.text, /青岛蓝湾店.*七号/);
  assert.equal(d.trace.find(r => r.name === "select").data.reusedText, true);
  assert.equal(d.queries.length, 1);
  assert.equal(d.state.delivered.length, 0);
  d.dispatch({type:"done", id:d.state.current.id});
  assert.equal(d.state.pending.length, 1);
  d.play();
  assert.equal(d.state.pending.length, 0);
  assert.equal(d.state.delivered[0].storeId, "n");
});

test("指定区域必须替换预备门店，换城重新查询，旧完播不能清除新任务", async () => {
  const d = demo();
  await d.tell("青岛去哪看车", "find", {city:"青岛"});
  d.play();
  await d.tell("只看市南区", "continue", {district:"市南"});
  assert.match(d.state.current.text, /晴海店/);
  const old = d.state.current.id;
  d.dispatch({type:"play", id:old});
  await d.tell("改杭州", "continue", {city:"杭州"});
  d.dispatch({type:"done", id:old});
  assert.deepEqual(d.queries, ["青岛","杭州"]);
  assert.match(d.state.current.text, /杭州风荷店/);
  assert.equal(d.state.pending[0].district, null);
  assert.equal(d.state.delivered.length, 0);
});

test("查不到不能套用演练地址或自动扩大区域，未查到仍待复核", async () => {
  const d = demo();
  await d.tell("只查青岛崂山", "find", {city:"青岛",district:"崂山"});
  assert.equal(d.state.current.kind, "unknown");
  d.play();
  assert.equal(d.state.unresolved.length, 1);
  assert.equal(d.state.delivered.length, 0);
});

test("新终稿撤回后，即便旧查询迟到也不能放音", async () => {
  let resolve;
  const d = demo({search:() => new Promise(r => {resolve=r;})});
  const first = d.tell("杭州的店在哪", "find", {city:"杭州"});
  await new Promise(setImmediate);
  await d.tell("算了，不用找了", "cancel");
  resolve([rows[2]]);
  await first;
  assert.equal(d.state.current, null);
  assert.equal(d.state.pending.length, 0);
});

test("Hangup 作废正在生成的回复；没有完播的事项保留", async () => {
  let resolve;
  const d = demo({speak:() => new Promise(r => {resolve=r;})});
  const first = d.tell("杭州门店", "find", {city:"杭州"});
  await new Promise(setImmediate);
  d.dispatch({type:"hangup"});
  resolve("{name}，{address}。");
  await first;
  assert.equal(d.state.current, null);
  assert.equal(d.state.delivered.length, 0);
  assert.equal(d.state.pending.length, 1);
});

test("断言地名与原话一致，拒绝伪造地址和未经授权的联系承诺", () => {
  assert.equal(parseIntent('{"intent":"find","city":"天津","district":"","any":false}', "看看店").intent, "unsure");
  assert.throws(() => verbalize("建议去新建路8号。",rows[1]));
  assert.throws(() => verbalize("{name}在{address}，稍后联系您。", rows[1]));
  assert.throws(() => verbalize("可以去{name}。",rows[0]));
});

test("同段对话切换目录，回答必须随资料变化。通话内固定快照", async t => {
  const dir = await mkdtemp(join(tmpdir(),"tx-catalog-"));
  t.after(() => rm(dir,{recursive:true, force:true}));
  const file = join(dir,"locations.json");
  const initial = directory(file, () => {});
  await assert.rejects(initial("杭州"),{code:"ENOENT"});
  await writeFile(file, JSON.stringify(rows));
  const d = demo({search:initial});
  await d.tell("杭州地址", "find", {city:"杭州"});
  const changed = {...rows[2], address:"新港街十二号"};
  await writeFile(file, JSON.stringify([changed]));
  assert.deepEqual(await initial("杭州"), [rows[2]]);
  const fresh = demo({search:directory(file, () => {})});
  await fresh.tell("杭州地址", "find", {city:"杭州"});
  assert.notEqual(d.state.current.text, fresh.state.current.text);
  assert.match(fresh.state.current.text, /新港街十二号/);
});
