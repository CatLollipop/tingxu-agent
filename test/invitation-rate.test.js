"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const {score} = require("../tools/invitation-rate.js");

const batch = {goal:"到店", definition:"接通的有效客户中，按业务复核的到店邀约结果统计"};
const hit = {callId:"A", included:true, verified:{goal:"到店", result:"成功"}};
const miss = {callId:"B", included:true, verified:{goal:"到店", result:"失败"}};
const pending = {callId:"C", included:true, verified:null};

test("业务核实结果不变，改变候选、播放、意向与成交数据不影响邀约率", () => {
  const calls = [hit, miss, {...hit, callId:"D", included:false}];
  const baseline = score({...batch, calls});
  assert.deepEqual(baseline, {...batch, included:2, excluded:1, success:1, failure:1, unverified:0,
    rate:0.5, lower:0.5, upper:0.5});
  const extra = {invitation:true, played:true, interest:"愿意", converted:true};
  assert.deepEqual(score({...batch, calls:calls.map(c => ({...c, ...extra}))}), baseline);
});

test("未核仍在分母，全部核实前仅给上下界，空分母不报零", () => {
  assert.deepEqual(score({...batch, calls:[hit, miss, pending]}),
    {...batch, included:3, excluded:0, success:1, failure:1, unverified:1,
      rate:null, lower:1/3, upper:2/3});
  const empty = score({...batch, calls:[{...hit, included:false}]});
  assert.deepEqual([empty.rate, empty.lower, empty.upper], [null, null, null]);
});

test("试驾与到店分别核实，拒绝跨目标、重复编号和字段缺失", () => {
  const drive = {...hit, verified:{goal:"试驾", result:"成功"}};
  assert.equal(score({goal:"试驾", definition:"有效接通中成功邀约试驾", calls:[drive]}).rate, 1);
  assert.throws(() => score({...batch, calls:[drive]}), /同一邀约目标/);
  assert.throws(() => score({...batch, calls:[hit, {...pending, included:false, callId:" A "}]}), /重复/);
  assert.throws(() => score({...batch, definition:" ", calls:[]}));
  for (const bad of [{callId:" "}, {included:1}, {verified:{goal:"到店", result:"有兴趣"}}])
    assert.throws(() => score({...batch, calls:[{...hit, ...bad}]}));
  assert.throws(() => score({...batch, calls:[{callId:"C", included:true}]}));
});

test("命令行读标准输入，未核不伪造结论，错误输入返回非零", () => {
  const cli = input => spawnSync(process.execPath, [require.resolve("../tools/invitation-rate.js"), "-"],
    {input:JSON.stringify(input), encoding:"utf8"});
  const data = {...batch, calls:[pending]};
  const run = cli(data);
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(run.stdout), score(data));
  assert.equal(cli({}).status, 1);
});
