const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { interpret } = require("../src/replay/interpret.js");

function check(text, expected) {
  assert.deepEqual(interpret(text), {
    model: null, city: null, topics: [], withdrawn: [], uncertainFields: [], hold: null, noCallback: false,
    correction: false, uncertain: false, goodbye: false, greeting: false,
    ...expected
  }, text);
}

test("按原话顺序提取问题，一次提问只保留一项同类需求", () => {
  check("我想在武汉看云舟，哪里有店？", { model: "云舟", city: "武汉", topics: ["store"] });
  check("云舟哪里有店？", { model: "云舟", topics: ["store"] });
  check("你们有现车吗", { topics: ["stock"] });
  check("那家店几点关门", { topics: ["hours"] });
  check("几点打烊", { topics: ["hours"] });
  check("云舟有几个座位", { model: "云舟", topics: ["seats"] });
  check("云舟几个座，武汉有店吗？", { model: "云舟", city: "武汉", topics: ["seats", "store"] });
  check("星野有没有现货，什么时候关门？", { model: "星野", topics: ["stock", "hours"] });
  check("武汉，星野多少钱，有现车吗？价格呢？地址在哪？",
    { city: "武汉", model: "星野", topics: ["price", "stock", "store"] });
});

test("客户修正条件时，忽略明确否定的内容，保留新的值", () => {
  check("不是星野，是云舟", { correction: true, model: "云舟" });
  check("不在武汉，改杭州", { correction: true, city: "杭州" });
  check("不是武汉，改成杭州", { correction: true, city: "杭州" });
  check("不是武汉", { correction: true, uncertain: true, uncertainFields: ["city"] });
  check("先不问价格，我想知道哪里买", { topics: ["store"], withdrawn: ["price"] });
  check("武汉", { city: "武汉" });
  check("星野呢", { model: "星野" });
  check("成都还是南京有现车？", { uncertain: true, topics: ["stock"], uncertainFields: ["city"] });
  check("云舟和星野呢？", { uncertain: true, uncertainFields: ["model"] });
});

test("打招呼、半句、要求等待以及客户让智能体查询是不同的信号", () => {
  check("喂，你好。", { greeting: true });
  check("喂，你们有现车吗？", { topics: ["stock"] });
  for (const raw of ["我想问一下", "你们。", "我想看…", "嗯。今天是202。"]) {
    check(raw, { hold: "fragment" });
  }
  check("那个云舟现在是。", { model: "云舟", hold: "fragment" });
  for (const raw of ["我先查一下，等我一下", "我想一想，先等等", "等一下，我查个东西", "稍等"]) {
    check(raw, { hold: "wait" });
  }
  check("帮我查一下", {});
  check("我想问一下，武汉星野有库存吗？", { model: "星野", city: "武汉", topics: ["stock"] });
  check("不确定", { uncertain: true });
});

test("拒绝回电独立于客户主动提问，不把否认授权扩大成告别", () => {
  check("不要回电了，不过云舟多少钱", { noCallback: true, model: "云舟", topics: ["price"] });
  check("以后别给我打电话了，门店几点关门？", { noCallback: true, topics: ["hours"] });
  check("以后不要再给我打电话了。", { noCallback: true });
  check("不用回电，再见", { noCallback: true, goodbye: true });
  check("我没说要回电", { correction: true });
  check("不用了", {});
});

test("浏览器经典脚本和 Node 返回一致，重复调用不受上次正则匹配位置影响", () => {
  const context = {};
  vm.runInNewContext(readFileSync(require.resolve("../src/replay/interpret.js"), "utf8"), context);
  for (const text of ["武汉有现车吗", "杭州星野座位有几个", "武汉有现车吗"]) {
    const result = context.TingxuInterpret.interpret(text);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), interpret(text));
  }
});
