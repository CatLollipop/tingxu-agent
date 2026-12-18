"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {profileFor,factLine}=require("../src/services/profile");

// 用不同名称和内容复刻租户导出结构，避免将客户快照带进仓库。
function sample() {
  return {
    name:"本地演练",tenant:"示例汽车",opening:"您好。",max:300,wait:5,
    asr:"阿里云 / 实时语音识别",llm:"DeepSeek / V4",
    prompt:[
      "## 系统沟通要求","客户明确拒绝时，不继续推进相关目标。",
      "## 人设与角色描述","角色：一线顾问","沟通风格：耐心、克制",
      "## 业务流程","[条件：已留资] → 告知已登记，会联系客户",
      "[条件：客户问到配置] → 根据知识回答 → 下一流程：询问地址信息",
      "[条件：同意加微信] → 询问手机号","[条件：客户拒绝] → 挽留客户并送车上门",
      "## 任务目标","了解关心的车型，引导到店试驾。",
      "## 业务背景","| 车型（定位） | 上市 | 价格 | 现金 | 置换 | 配置 | 金融 | 保养 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| 青松（六座） | 明年 | 21 万 | — | / | 选装脚踏 | — | — |",
      "| 青松 Y2（五座） | 明年 | 19 万 | — | / | 选装车顶架 | — | — |",
      "| 新款青松（六座） | 明年 | 25 万 | — | / | 选装车窗 | — | — |通用权益（全系通用）：首年送保养",
      "青松Y2 版本信息","可升降的后排隔板",
      "| 版本 | 价格 | 配置差异 |","| --- | --- | --- |","| 长途版 | 十九万 | 双层行李架 |",
      "**青松基础版版本信息（按此表介绍配置）**","续航：六百公里",
      "| 版本 | 价格 | 亮点配置 |","|---|---|---|","| 舒适版 | 二十一万 | 旋转后排座椅 |",
      "## 禁止与边界","不可以给客户承诺优惠，详情引导客户添加微信。",
      "不要重复询问已确认的城市。","输出对话内容，不要解释",
      "## 参考话术","客户：我是某某，刚买了示范车，电话示例号码占位符。"
    ].join("\n")
  };
}

test("主表、车型说明、版本表与全系权益保持各自的适用范围",()=>{
  const p=profileFor(sample());
  assert.deepEqual(p.products.map(({id,name})=>[id,name]),[[1,"青松"],[2,"青松 Y2"],[3,"新款青松"]]);
  const [base,variant,latest]=p.products;
  assert.match(base.text,/续航：六百公里/);
  assert.match(base.text,/舒适版\|二十一万\|旋转后排座椅/);
  assert.doesNotMatch(base.text,/行李架|隔板|选装车窗/);
  assert.match(variant.text,/可升降的后排隔板/);
  assert.match(variant.text,/长途版\|十九万\|双层行李架/);
  assert.doesNotMatch(variant.text,/六百公里|旋转后排座椅|选装脚踏/);
  assert.doesNotMatch(latest.text,/行李架|隔板|旋转后排座椅|六百公里/);
  for (const item of p.products) assert.match(item.text,/首年送保养/);
  assert.equal(p.catalogText.split("首年送保养").length,2);
  assert.match(p.catalogText,/\[2\] 青松 Y2（五座）/);
  assert.match(p.catalogText,/双层行李架/);
  assert.match(p.catalogText,/旋转后排座椅/);
  assert.equal(p.rows.length,3);
  assert.match(factLine(p,{product:2,field:"价格"}),/19 万/);
});

test("本机保留目标、风格与边界，不引入示范客户经历和无法兑现的流程",()=>{
  const p=profileFor(sample());
  assert.match(p.salesPolicy,/耐心、克制/);
  assert.match(p.salesPolicy,/引导到店试驾/);
  assert.match(p.salesPolicy,/根据知识回答/);
  assert.match(p.salesPolicy,/不可以给客户承诺优惠/);
  assert.match(p.salesPolicy,/不要重复询问已确认的城市/);
  assert.doesNotMatch(p.salesPolicy,/已登记|会联系|微信|手机号|上门|输出对话内容|询问地址信息/);
  assert.doesNotMatch(JSON.stringify(p),/示范车|示例号码占位符/);
});

test("未知版本标题与同名车型不能把资料误配给名称相似的车型",()=>{
  const snapshot=sample();
  const alter=(from,to)=>profileFor({...snapshot,prompt:snapshot.prompt.replace(from,to)});
  assert.throws(()=>alter("青松Y2 版本信息","青松 Y3 版本信息"),/没有匹配/);
  assert.throws(()=>alter("新款青松（六座）","青松Y2（六座）"),/车型名称重复/);
});
