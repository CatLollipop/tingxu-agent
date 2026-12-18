"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {indexEvidence,checkEvidence,groundedPriceSentence,comparisonCandidates}=require("../src/agent/evidence");

const index=indexEvidence("## 云舟B3\n整套 12-15万元\n优惠五千元\n## 海星T7\n整套 30万元\n## 梧桐\n票价 65元");

test("同章对照车型只选候选，分别保留后缀和重叠车型，不能充当数字证据",()=>{
  const models=indexEvidence("## 云舟\n参考价：混动26.42万起\n对照车型：竞品 A5、竞品 B7\n## 海星\n对照车型：竞品 A5T、竞品 B7");
  assert.deepEqual(comparisonCandidates(models.comparisons,"最近在看竞品的Ａ５。"),[{客户提及:"竞品 A5",自有车型:["云舟"]}]);
  assert.deepEqual(comparisonCandidates(models.comparisons,"只看竞品 A5T。"),[{客户提及:"竞品 A5T",自有车型:["海星"]}]);
  assert.deepEqual(comparisonCandidates(models.comparisons,"竞品 A50 和竞品 A5-2。"),[]);
  assert.deepEqual(comparisonCandidates(models.comparisons,"我在比较竞品 B7。"),[{客户提及:"竞品 B7",自有车型:["云舟","海星"]}]);
  const input={客户本句:"我在看竞品B7。",通话:[],工作指导:{应答要求:""}};
  assert.ok(checkEvidence({text:"竞品 B7 是纯电，海星是 9 座。",sources:["海星"]},input,models));
  assert.ok(checkEvidence({text:"海星有9个座位。",sources:["海星"]},input,models));
  assert.equal(checkEvidence({text:"云舟混动26.42万起。"},input,models),undefined);
  assert.doesNotMatch(models.knowledge,/对照车型|A5|B7/u);
  assert.equal(indexEvidence("## 云舟\n对照车型：竞品 A5").hasNumbers,false);
});
function verify(text,sources=[],customerQuote) {
  return checkEvidence({text,sources,customerQuote},{
    客户本句:"我想问云舟B3。",通话:[["客户","我上一个用了8年。"],["客户","我想12月25日去。"]],
    工作指导:{应答要求:""}
  },index);
}

test("带编号的角色可以自我介绍，后续报价和相似数字仍须独立核对",()=>{
  const input={通话:[],客户本句:"请问怎么称呼？",工作指导:{应答要求:"",
    称谓依据:{角色名称:"小松08",开场原稿:"您好，我是社区的 AI 助手小松08。"}}};
  const check=text=>checkEvidence({text},input,index);
  assert.equal(check("我叫小松08。"),undefined);
  assert.equal(check("您好，我是社区的 AI 助手小松08。"),undefined);
  assert.ok(check("我是小松08。收费08元。"));
  assert.ok(check("我叫小松080。"));
  assert.ok(check("我叫小松08万元。"));
});

test("复述目录名不报数无需引用，报数逐个对照所属章节，不能借用并列来源",()=>{
  const both=["云舟B3","海星T7"];
  assert.equal(verify("云舟Ｂ３还是海星T7？"),undefined);
  assert.equal(verify("云舟B3是12万起，海星T7是30万元。",both),undefined);
  assert.ok(verify("云舟B3是30万元。",["海星T7"]));
  assert.ok(verify("云舟B3是30万元，海星T7是12万元。",both));
  assert.ok(verify("整套30万元。",both,"云舟B3"));
  assert.ok(verify("梧桐的票价是30万元。",["梧桐","海星T7"]));
  assert.ok(verify("云舟B3是12万元。"));
});

test("口语金额要有依据，客户历史使用时长不证明有效年限",()=>{
  for (const text of ["有五千块优惠。","优惠三千块钱。","能减两百。","质保8年。","质保八年。"])
    assert.ok(verify(text),text);
  assert.equal(verify("云舟B3可以优惠五千块钱。",["云舟B3"]),undefined);
  assert.equal(verify("您是想12月25日去吗？"),undefined);
  assert.equal(checkEvidence({text:"服务费99元。"},{客户本句:"怎么收费？",通话:[],工作指导:{应答要求:""}},
    indexEvidence("服务费99元。")),undefined);
});

test("资料日期的排版空格不触发重拟，不得拼接数字、去掉单位或借用另一条目的依据",()=>{
  const data={客户本句:"想了解两条路线",通话:[],工作指导:{应答要求:"资料按 2025 年 09 月参考口径。"}};
  const docs=indexEvidence("## 北线\n票价 30元\n## 南线\n票价 40元\n启航日 9 月 12 日");
  const check=text=>checkEvidence({text,sources:["北线","南线"]},data,docs);
  assert.equal(check("按2025年9月参考口径，北线30元，南线40元。"),undefined);
  assert.equal(check("南线9月12日启航。"),undefined);
  for(const text of ["按2025年8月参考口径，北线30元，南线40元。","北线9月12日启航。","南线12元。","北线40元。"])
    assert.ok(check(text),text);
  const split=indexEvidence("## 东线\n票价 3 0 元");
  assert.ok(checkEvidence({text:"东线30元。",sources:["东线"]},data,split));
});

test("中文公历日期与阿拉伯数字对齐，同时校验完整日期和章节，不能拼接或接受不存在的日期",()=>{
  const idx=indexEvidence("## 首场\n开课时间：2028-11-13\n报名：2028年12月14日\n## 补课\n授课时间：2028-11-14");
  const input={客户本句:"什么时候开课？",通话:[],工作指导:{应答要求:""}};
  const check=(text,chapter="首场")=>checkEvidence({text,sources:[chapter]},input,idx);
  assert.equal(check("首场在二〇二八年十一月十三日。"),undefined);
  assert.equal(check("首场在2028年11月13号。"),undefined);
  assert.equal(check("二零二八年十二月十四日开始报名。"),undefined);
  assert.ok(check("首场在二零二八年十一月十四日。"));
  assert.ok(check("首场在2028年11月13日。","补课"));
  assert.ok(check("二零二八年二月三十一日。"));
  assert.ok(check("活动费用二千元。"));
});

test("漏引资料时只补唯一同名章节明载的原价、版本及起价或完整区间",()=>{
  const docs=indexEvidence("## 青屿L\n定位：轿车\n参考价：混动26.42万起，纯电33.26-36.84万\n购车权益：现金1万\n## 远山\n参考价：纯电26.42万起");
  const input={客户本句:"最近看轿车。",通话:[],工作指导:{应答要求:""}};
  const check=(text,sources=[])=>checkEvidence({text,sources},input,docs);
  const correct="眼光不错。我们这边的青屿L是轿车，混动26.42万起。";
  assert.deepEqual(groundedPriceSentence(correct,docs),{title:"青屿L",quote:"混动26.42万起"});
  assert.equal(check(correct),undefined);
  assert.deepEqual(groundedPriceSentence("我们这边也有青屿L，混动轿车，公开参考价26.42万起。",docs),
    {title:"青屿L",quote:"混动26.42万起"});
  const quoted="您刚才提到的是海松的E7。"+correct;
  assert.equal(checkEvidence({text:quoted},{...input,客户本句:"我在看海松的E7。"},docs),undefined);
  assert.ok(checkEvidence({text:quoted},{...input,客户本句:"我在看别的车。"},docs));
  assert.equal(check("青屿L纯电33.26-36.84万。"),undefined);
  assert.ok(check(correct,["远山"]));
  assert.ok(check(correct,["不存在的章节"]));
  for (const text of ["纯电26.42万起。","青屿L纯电26.42万起。","青屿L旗舰版混动26.42万起。",
    "青屿L混动26.42万。","青屿L混动26.42万元起。","青屿L混动26.42万起是落地价。",
    "青屿L现金1万。","青屿L纯电33.26万。","青屿L和远山混动26.42万起。"]){
    assert.equal(groundedPriceSentence(text,docs),undefined,text);
    assert.ok(check(text),text);
  }
  const duplicate=indexEvidence("## 青屿L\n参考价：混动26.42万起\n## 青屿L\n参考价：混动26.42万起");
  assert.equal(groundedPriceSentence(correct,duplicate),undefined);
});

test("引用正确仍不能把同一车型已公布的混动价套给纯电，独立配置与优惠按原证据规则核对",()=>{
  const docs=indexEvidence("## 青屿L\n定位：轿车\n参考价：混动26.42万起，纯电33.26-36.84万\n纯电现金优惠1万\n上市时间：2031.04.08\n## 远山\n参考价：纯电26.42万起\n## 白岭\n参考价：插混25万，增程29万");
  const input={客户本句:"最近看轿车。",通话:[],工作指导:{应答要求:""}};
  const check=(text,sources=["青屿L"])=>checkEvidence({text,sources},input,docs);
  for (const text of ["青屿L纯电26.42万起。","青屿L纯电轿车，公开参考价26.42万起。","青屿L纯电版的参考价格为26.42万起。","纯电版的青屿L价格26.42万起。","青屿L纯电版：26.42万起。",
    "青屿L混动33.26-36.84万。"])
    assert.ok(check(text),text);
  for (const text of ["青屿L混动26.42万起。","青屿L纯电33.26-36.84万。","青屿L有纯电版，混动官方指导价26.42万起。",
    "青屿L有纯电版，参考价26.42万起。","青屿L不是纯电26.42万起，是混动26.42万起。","青屿L纯电现金优惠1万。","青屿L纯电版1万现金优惠。",
    "青屿L纯电版2031年4月8日上市。"])
    assert.equal(check(text),undefined,text);
  assert.ok(check("青屿L纯电26.42万起。",["青屿L","远山"]));
  assert.ok(check("青屿L纯电26.42万起。",["远山"]));
  assert.ok(check("白岭增程25万。",["白岭"]));
  assert.equal(check("白岭插电混动25万。",["白岭"]),undefined);
});
