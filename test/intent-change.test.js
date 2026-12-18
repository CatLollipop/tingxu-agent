"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {interpret} = require("../src/replay/interpret.js");

test("拒绝继续介绍只作用于讲解，不影响同句主动找店", () => {
  for (const text of [
    "不用再介绍车型了，帮我推荐一家就近的门店吧",
    "我不想听介绍了，但我想问最近门店在哪儿",
    "先不讲解了，旁边有店吗？"
  ]) {
    const p = interpret(text);
    assert.deepEqual(p.changes, ["stopIntro"], text);
    assert.deepEqual(p.topics, ["store"], text);
    assert.deepEqual(p.withdrawn, []);
    assert.equal(p.noCallback, false);
    assert.equal(p.city, null);
  }
});

test("分句顺序决定撤销和重提，只删除被明确撤销的诉求", () => {
  for (const text of ["不要找店了但价格呢", "门店地址就算了，报价多少", "帮我找个店，别查店了，多少钱",
    "不需要给我推荐附近的店了，想问价格", "地址不要了，多少钱"]) {
    const p = interpret(text);
    assert.deepEqual(p.withdrawn, ["store"], text);
    assert.deepEqual(p.topics, ["price"]);
  }
  const again = interpret("不问价格，别找店，想问几座。不过价格也报一下吧。");
  assert.deepEqual(again.withdrawn, ["store"]);
  assert.deepEqual(again.topics, ["seats", "price"]);
  const address = interpret("不是问店在哪，我问几点打烊");
  assert.deepEqual(address.withdrawn, ["store"]);
  assert.deepEqual(address.topics, ["hours"]);
  assert.deepEqual(interpret("附近的门店有现车吗").topics, ["stock"]);
  assert.deepEqual(interpret("最近的门店几点开门").topics, ["hours"]);
  assert.deepEqual(interpret("你现在在哪呀").topics, []);
});

test("拒绝去店、只问地址、区域不限和排除城市互不替代", () => {
  const refusal = interpret("我在南京，不过暂时不方便去门店了。");
  assert.deepEqual(refusal.changes, ["declineVisit"]);
  assert.deepEqual(refusal.topics, []);
  assert.deepEqual(refusal.withdrawn, ["store"]);
  assert.equal(refusal.city, "南京");
  for (const text of ["我不去店里，但地址能说一下吗", "只想问地址，我不想去门店"]) {
    const p = interpret(text);
    assert.deepEqual(p.changes, ["declineVisit"]);
    assert.deepEqual(p.topics, ["store"]);
    assert.deepEqual(p.withdrawn, []);
  }
  const all = interpret("不用，我武汉哪里都行");
  assert.equal(all.city, "武汉");
  assert.deepEqual(all.withdrawn, []);
  assert.equal(all.changes, undefined);
  const reject = interpret("不想去深圳，改到厦门");
  assert.equal(reject.city, "厦门");
  assert.equal(reject.correction, true);
  assert.equal(reject.changes, undefined);
  assert.deepEqual(interpret("我不是不想去门店").withdrawn, []);
  assert.deepEqual(interpret("我不是说不去店里").withdrawn, []);
});

test("改联系方式和拒绝加好友不改变城市、车型或来电偏好", () => {
  for (const text of ["换号了", "哎，不对，我换手机号码了", "用我另一个手机号", "改成新的微信号"]) {
    const p = interpret(text);
    assert.deepEqual(p.changes, ["changeContact"], text);
    assert.equal(p.correction, false);
    assert.equal(p.noCallback, false);
  }
  assert.deepEqual(interpret("别给我加微信").changes, ["declineContact"]);
  assert.equal(interpret("不要加我微信").noCallback, false);
  const both = interpret("别加我，也别再给我打电话，问下库存");
  assert.deepEqual(both.changes, ["declineContact"]);
  assert.equal(both.noCallback, true);
  assert.deepEqual(both.topics, ["stock"]);
  assert.equal(interpret("如果我换号码了要怎么办").changes, undefined);
  assert.equal(interpret("我没有换号").changes, undefined);
});

test("撤回上一句话、换品牌、结束购车兴趣都不擅自替客户选车型", () => {
  for (const [text, change] of [
    ["我收回刚才说的", "retractLast"],
    ["前面说的不算", "retractLast"],
    ["我决定买别的品牌了", "changeBrand"],
    ["那我还是买示例品牌甲吧", "changeBrand"],
    ["我之前看的车不是示例品牌乙的", "changeBrand"],
    ["我现在不打算购车了", "endInterest"],
    ["不好意思，我已经买了车", "endInterest"]
  ]) {
    const p = interpret(text);
    assert.deepEqual(p.changes, [change], text);
    assert.equal(p.model, null);
    assert.equal(p.correction, false);
    assert.equal(p.noCallback, false);
  }
  for (const text of ["我还是买新车吧", "假如我换成别的牌子呢", "我还是买云舟吧", "我不是不买车"]) {
    assert.equal(interpret(text).changes, undefined, text);
  }
  assert.deepEqual(interpret("我已经提车了").topics, []);
});
