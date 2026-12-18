"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {termsAnswer}=require("../src/legacy/lead/terms");

const rows=[
  ["云舟（六座旅行车）","2025.11.22","四驱 23.5 万起，后驱 20 万起","现金 1 万，可叠加置换 5 千","5 千"],
  ["28 款云舟（五座旅行车）","2026.01.01","29.8 万","升级 1 万舒适包","本品牌首任车主至高 2 万，其他品牌 5 千"],
  ["星洲（纯电 SUV）","2025.10.20","长续航 18.69 万（月底前下订且次月开票）","首付 0 息与 2 万现金二选一","/"]
];
const products=rows.map((row,i)=>({name:row[0].split("（")[0],id:i+1,text:row.join("|")}));
products[0].text+="\n版本|价格|配置\n甲子 版本|二十万九千|天窗\n甲子 + 版本|二十三万九千|电动天窗";
const profile={rows,products};
const ask=(text,event,id,extra={})=>termsAnswer({events:event,stageQuote:text,...extra},profile,
  {客户本句:text,通话:[]},products[id-1]);

test("同名车系采用已确认的完整年款，覆盖错误的模型编号和金额，不能自行补起价",()=>{
  const r=ask("那这个车多少钱呀？","回答",2,{product:1,reply:"这款【20 万起】。"});
  assert.equal(r.events,"提问:价格");
  assert.equal(r.id,2);
  assert.equal(r.resolved,true);
  assert.equal(r.needsDealer,false);
  assert.match(r.reply,/28 款云舟.*参考价.*29.8 万/u);
  assert.doesNotMatch(r.reply,/起|20 万|【|】/u);
  assert.deepEqual(r.evidence,["29.8 万"]);
});

test("报价保留版本、起价和时限，落地价保留待核，不替客户减掉权益",()=>{
  const price=ask("多少钱？","提问:价格",1);
  assert.ok(price.reply.includes(rows[0][2]));
  const settled=ask("全部落地多少钱？","提问:价格",3);
  assert.ok(settled.reply.includes(rows[2][2]));
  assert.match(settled.reply,/参考价.*落地总价还得门店/u);
  assert.equal(settled.needsDealer,true);
  assert.equal(settled.resolved,false);
  assert.deepEqual(settled.evidence,[rows[2][2]]);
  assert.doesNotMatch(settled.reply,/16.69|二选一/u);
});

test("指定版本读取单独价格列，相似版本不能取短名称的金额",()=>{
  const variant=ask("甲子+版本多少钱？","提问:价格",1);
  assert.match(variant.reply,/甲子 \+ 版本.*二十三万九千/u);
  assert.doesNotMatch(variant.reply,/二十万九千|20 万|23.5 万/u);
  assert.equal(ask("那个旗舰版要多少钱？","提问:价格",1),undefined);
  assert.equal(ask("甲子和甲子+两个版本差多少钱？","提问:价格",1),undefined);
  assert.equal(ask("纯电的价格呢？","提问:价格",1),undefined);
});

test("同一车型的置换金额、所有旧车的资格、客户自己的资格分别处理",()=>{
  const r=ask("有置换补贴吗？","回答",1,{reply:"都有置换【9 万】。"});
  assert.equal(r.events,"提问:置换");
  assert.match(r.reply,/云舟.*置换.*5 千/u);
  assert.doesNotMatch(r.reply,/现金|叠加|都有|9 万/u);
  assert.deepEqual(r.evidence,["5 千"]);
  assert.equal(r.resolved,true);
  assert.equal(r.needsDealer,false);
  const any=ask("那任何牌子都能置换吗？","回答",1);
  assert.equal(any.resolved,false);
  assert.equal(any.needsDealer,false);
  assert.match(any.reply,/没法确定/u);
  const own=ask("我的车是二手的也能换吗？","提问:置换",1,{terms:"置换资格"});
  assert.equal(own.resolved,false);
  assert.equal(own.needsDealer,true);
  assert.deepEqual(own.evidence,[]);
  assert.doesNotMatch(own.reply,/5 千|肯定|微信|联系/u);
});

test("优惠不能被折算成现金，补贴条件不能省略，缺数据不等于无政策",()=>{
  assert.ok(ask("有补贴吗？","提问:置换",2).reply.includes(rows[1][4]));
  assert.ok(ask("有什么优惠？","提问:优惠",2).reply.includes(rows[1][3]));
  assert.ok(ask("现金优惠多少？","提问:优惠",3).reply.includes(rows[2][3]));
  const cash=ask("有现金直降吗？","提问:优惠",2);
  assert.doesNotMatch(cash.reply,/1 万/u);
  assert.equal(cash.resolved,false);
  assert.equal(ask("还有置换补贴吗？","提问:置换",3).resolved,false);
  assert.equal(ask("这里政府的置换补贴多少钱？","提问:置换",1),undefined);
  assert.equal(ask("这车置换后落地多少钱？","提问:价格",1),undefined);
});

test("不从未消歧车型、错位资料、过时摘录、单独地点或财务问题推导价格",()=>{
  assert.equal(ask("这款多少钱？","提问:价格",0),undefined);
  assert.equal(termsAnswer({events:"提问:价格"},profile,{客户本句:"什么价？"},{id:2,name:"云舟"}),undefined);
  assert.equal(ask("多少？","提问:价格",2,{queryQuote:"我想买"}),undefined);
  assert.equal(ask("我在杭州。","回答",1,{terms:"置换政策"}),undefined);
  assert.equal(ask("我不想问价格。","回答",1),undefined);
  assert.equal(ask("先别说价格，你是哪个门店的？","回答",1),undefined);
  assert.equal(ask("月供多少钱？","提问:价格",1),undefined);
  assert.equal(ask("什么时候能交车？","提问:提车时间",2),undefined);
});
