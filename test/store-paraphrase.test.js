"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createAgent} = require("../src/replay/agent.js");
const {createStoreGuide} = require("../src/replay/store-guide.js");

const stores = [
  {id:"east", city:"武汉", district:"武昌", name:"映月店", address:"武昌区青霄巷七号"},
  {id:"west", city:"武汉", district:"汉阳", name:"流萤店", address:"汉阳区春和街八号"}
];
const lines = {
  askCity:"您想看哪个城市的门店？", askDistrict:"哪个区方便呢？",
  clarify:"能再说一下您的要求吗？", share:"可以去{name}，地址是{address}。"
};
const find = {intent:"find", city:"", district:"", any:false};
const tick = () => new Promise(setImmediate);

function sample() {
  const calls = {partial:[], final:[]}, wording = [];
  let phase, result, speechId = 1;
  const skill = createStoreGuide({
    async lookup(city) {return stores.filter(s => s.city === city);},
    async generate(purpose, system, input) {
      if (purpose === "understand") {
        calls[phase].push(input.text);
        return JSON.stringify(result);
      }
      wording.push(input.mode);
      return lines[input.mode];
    }
  });
  const {dispatch, state} = createAgent({skill});
  async function say(type, text, response = find) {
    phase = type;
    result = response;
    await dispatch({type, text, speechId});
    await tick();
    if (type === "final") speechId++;
  }
  function finish() {
    const id = state.current.id;
    dispatch({type:"play",id});
    dispatch({type:"done",id});
  }
  return {calls, wording, state, finish, partial:say.bind(null,"partial"), final:say.bind(null,"final")};
}

const pairs = [
  ["您好，请问你们门店在哪儿？", "你们的店在哪里呀？"],
  ["嗯，行啊，你说您店在哪？", "嗯，行啊，你这门店在哪里啊？"]
];
for (const [partial, final] of pairs) {
  test("首轮同义问店只理解一次，终稿后仅允许追问城市 · " + final, async () => {
    const a = sample();
    await a.partial(partial);
    assert.deepEqual(a.calls.partial, [partial]);
    assert.equal(a.state.current, null);
    assert.deepEqual(a.state.transcript, []);
    assert.deepEqual(a.state.pending, []);
    await a.final(final);
    assert.deepEqual(a.calls.final, []);
    assert.equal(a.state.current.kind, "clarify");
    assert.equal(a.state.current.phase, "ready");
    assert.equal(a.state.current.text, lines.askCity);
    assert.equal(a.state.pending[0].city, null);
    assert.equal(a.state.transcript[0].text, final);
    a.finish();
    assert.deepEqual(a.state.delivered, []);
  });
}

const [question, equivalent] = pairs[0];
for (const final of [
  "我知道门店在哪里啊", "不是问门店在哪里", "门店在哪里，等一下",
  "我问售后门店在哪里", "门店在哪里，我只要光谷附近的", "门店在哪里啊，几点关门",
  "门店在哪里，不对，我想问价格"
]) {
  test("即便模型都判断为找店，非等价终稿仍须单独理解 · " + final, async () => {
    const a = sample();
    await a.partial(question);
    await a.final(final);
    assert.deepEqual(a.calls, {partial:[question], final:[final]});
    assert.deepEqual(a.state.delivered, []);
  });
}

for (const mistaken of [{intent:"other"}, {intent:"continue"}, {any:true}, {city:"武汉"}]) {
  test("同义问句的临时判断有误时以终稿重判 · " + JSON.stringify(mistaken), async () => {
    const a = sample();
    await a.partial(question, {...find,...mistaken});
    await a.final(equivalent);
    assert.deepEqual(a.calls, {partial:[question], final:[equivalent]});
    assert.equal(a.state.current.text, lines.askCity);
    assert.equal(a.state.pending[0].any, false);
  });
}

for (const final of ["门店在哪里不用说", "算了，不用查了"]) {
  test("终稿明确取消，预备的追问不能进入播放队列 · " + final, async () => {
    const a = sample();
    await a.partial(question);
    assert.deepEqual(a.calls.partial, [question]);
    await a.final(final, {...find,intent:"cancel"});
    assert.equal(a.state.current, null);
    assert.deepEqual(a.state.pending, []);
    assert.equal(a.state.transcript.some(t => t.role === "agent"), false);
  });
}

for (const final of ["除了武昌都行", "武昌区不要", "不是哪里都行", "哪里都行吗？"]) {
  test("第三轮模型误判不限时不能报出已准备的首店 · " + final, async () => {
    const a = sample();
    await a.final(question);
    a.finish();
    await a.final("我在武汉", {...find,intent:"continue",city:"武汉"});
    assert.equal(a.state.current.text, lines.askDistrict);
    assert.ok(a.wording.includes("share"));
    a.finish();
    const any = {...find,intent:"continue",any:true};
    await a.partial("哪里都行", any);
    assert.equal(a.state.current, null);
    await a.final(final, any);
    assert.notEqual(a.state.current?.job?.storeId, stores[0].id);
    assert.doesNotMatch(a.state.current?.text || "", /映月店|青霄巷/);
    assert.deepEqual(a.state.delivered, []);
  });
}
