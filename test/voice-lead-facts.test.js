"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {LabError}=require("../src/services/config");
const {checkLeadFacts}=require("../src/legacy/lead/facts");
const {checkPlan}=require("../src/legacy/advisor");

// 取材自同一条目的片段也会被误读。这里故意在同款车上同时设置赠品、升级和选装。
const row=["云谷（旅行车）","—","双驱 18.68 万起，长续航 20.68 万（月底前下订且次月开票），尊享 25–29 万",
  "下订赠随车包","本品牌首任车主置换至高 2 万","免费升级 1 万舒适套装；加价选装升降桌","—","—"];
const product={id:1,name:"云谷",text:row.join("|")+"\n版本信息\n长续航|二十万六千八|后排座椅可放平"};
const profile={products:[product],catalogText:"[1] "+product.text};
function check(reply,question="有什么权益？",id=1) {
  const raw={product:id,reply,events:"提问:优惠",move:"交流"};
  const input={通话:[],客户本句:question,本轮资料:profile.catalogText};
  checkLeadFacts(raw,profile,input);
  return checkPlan(raw,profile,"answer",input).reply;
}

test("权益原文命中也要核对取得条件，升级不等于赠送",()=>{
  assert.throws(()=>check("下订赠【1 万舒适套装】。"),/赠送/u);
  assert.throws(()=>check("送【免费升级 1 万舒适套装】。"),/赠送/u);
  assert.throws(()=>check("有【升降桌】。"),/条件/u);
  assert.throws(()=>check("置换就能得【2 万】。"),/条件/u);
  assert.throws(()=>check("赠送豪华床垫。"),LabError);
  assert.throws(()=>check("长续航有【后排座椅可放平】，基础版没有。"),/对比/u);
  assert.match(check("资料写的是【免费升级 1 万舒适套装】。"),/免费升级/u);
  assert.match(check("【下订赠随车包】。"),/赠随车包/u);
  assert.match(check("【本品牌首任车主置换至高 2 万】。"),/至高/u);
  assert.match(check("长续航有【后排座椅可放平】。"),/座椅/u);
});

test("适用版本、起价与时限随金额保留，不能剪成单个数字",()=>{
  assert.throws(()=>check("价格【18.68 万起】。"),LabError);
  assert.throws(()=>check("长续航版【18.68 万起】。"),LabError);
  assert.throws(()=>check("【双驱 18.68 万】。"),LabError);
  assert.throws(()=>check("【长续航 20.68 万】。"),LabError);
  assert.throws(()=>check("尊享【29 万】。"),LabError);
  assert.match(check("尊享【25–29 万】。"),/25–29/u);
  assert.match(check("双驱版是【18.68 万起】。"),/双驱/u);
  assert.match(check("【长续航 20.68 万（月底前下订且次月开票）】。"),/开票/u);
});

test("客户问落地价须明确区分参考价与待核实部分",()=>{
  const q="你们这款落地多少钱？";
  assert.throws(()=>check("【双驱 18.68 万起】。",q),/参考价/u);
  assert.throws(()=>check("双驱落地只要【18.68 万起】。",q),/参考价/u);
  assert.match(check("资料参考价是【双驱 18.68 万起】，落地价还得核实。",q),/还得核实/u);
  assert.match(check("落地价还得核实。",q,0),/落地价/u);
});

test("禁止虚构办理和无条件资格，不阻碍待核、澄清与客户预算",()=>{
  assert.throws(()=>check("我来帮您查库存。","有车吗？",0),LabError);
  assert.throws(()=>check("门店会联系您。","有车吗？",0),LabError);
  assert.throws(()=>check("目前库存充足。","有车吗？",0),LabError);
  assert.throws(()=>check("门店没有现车。","有车吗？",0),LabError);
  assert.throws(()=>check("任何车主都有补贴。","旧车能抵吗？",0),LabError);
  assert.throws(()=>check("双驱是18.68万起。"),LabError);
  assert.throws(()=>check("【双驱 18.68 万起】。","价格呢？",0),LabError);
  assert.doesNotThrow(()=>check("我这边没法查库存，得跟门店核实。","有车吗？",0));
  // 预算确认是对客户表态的复述，在 lead 中不走产品咨询的 checkPlan。
  const repeat=reply=>checkLeadFacts({events:"回答",product:0,reply},profile,{客户本句:"20万以内"});
  assert.doesNotThrow(()=>repeat("您是说预算在20万左右吗？"));
  assert.throws(()=>repeat("那您预算是30万？"),LabError);
  assert.throws(()=>repeat("您的预算是0万？"),LabError);
  assert.throws(()=>repeat("预算在20万，那另一款30万呢？"),LabError);
  assert.doesNotThrow(()=>check("您主要是担心价格，还是后排空间？","太贵了",0));
});

test("整通预算与本句更新都约束推荐，客户硬上限不能按万元取整",()=>{
  const sample={products:[{id:1,name:"晴岚",text:"晴岚（五座）|—|后驱 20.29 万起，四驱 23 万起|现金 2 万|—|全景天窗|—|—"}]};
  const checkOffer=(客户本句,预算,reply="可以看看晴岚，后驱【20.29 万起】。",events="提问:车型")=>
    checkLeadFacts({product:1,events,reply},sample,{客户本句,整通记忆:{有效条件:{预算}}});
  assert.throws(()=>checkOffer("我最多只出二十万，主要想看五座的。"),/预算上限/u);
  assert.throws(()=>checkOffer("怎么选？","上限20万元"),/预算上限/u);
  assert.throws(()=>checkOffer("我顶多出200000元。"),/预算上限/u);
  assert.throws(()=>checkOffer("五座呢？","二十万以内","晴岚后驱【20.29 万起】，没超预算。"),/预算上限/u);
  assert.throws(()=>checkOffer("五座呢？","二十万以内","推荐晴岚，有【全景天窗】。"),/预算上限/u);
  assert.throws(()=>checkOffer("来看看","二十一万以内","可以看晴岚四驱【23 万起】。"),/预算上限/u);
  assert.doesNotThrow(()=>checkOffer("预算改成二十一万以内","上限20万"));
  assert.doesNotThrow(()=>checkOffer("我最多能出20.29万。"));
  assert.doesNotThrow(()=>checkOffer("二十万左右。"));
  assert.doesNotThrow(()=>checkOffer("我预算大约二十万。","不超过十八万"));
  assert.doesNotThrow(()=>checkOffer("首付最多五万。"));
  assert.doesNotThrow(()=>checkOffer("还有别的吗？","二十万以内","晴岚后驱【20.29 万起】，略超您的预算。"));
  assert.doesNotThrow(()=>checkOffer("这个有优惠吗？","二十万以内","晴岚有【现金 2 万】。","提问:优惠"));
  assert.doesNotThrow(()=>checkOffer("晴岚报价多少？","二十万以内","晴岚后驱【20.29 万起】。","提问:价格"));
});

test("车型表查询按日期与含空格金额排序，不能漏条件或把未注明座位的车当作符合",()=>{
  const {catalogAnswer}=require("../src/legacy/lead/catalog");
  const rows=[
    ["山风（五座纯电 SUV）","2024.10.1","后驱 21.28 万起"],
    ["远岚（纯电 SUV）","2024.2.1","进阶版 18.88 万（月底前开票）"],
    ["晓川（六座混动 SUV）","2025.1.2","22.89–26.89 万"],
    ["山风二代（五座）","2999.12.1","23 万起"]
  ];
  const sample={rows,products:rows.map((r,i)=>({name:r[0].split("（")[0],id:i+1}))};
  const lookup=(query,text,facts={},quote=text)=>catalogAnswer({query,queryQuote:quote,events:"提问:车型"},sample,
    {通话:[],客户本句:text,整通记忆:{有效条件:facts}});
  assert.match(lookup("入门价格","哪款最便宜？").reply,/远岚.*18.88 万.*月底前开票/);
  assert.match(lookup("最新上市","哪款最新？").reply,/晓川/);
  assert.equal(lookup("最新上市","有哪些车型？"),undefined);
  assert.equal(lookup("入门价格","我要考虑一下",{},"哪一款便宜"),undefined);
  assert.match(lookup("按座位","有哪些五座？").reply,/山风/);
  assert.match(lookup("车型","有哪些五座？").reply,/山风/);
  assert.equal(lookup("车型","有哪些车？"),undefined);
  const over=lookup("按预算","二十万以内还有合适的吗？",{用途:"五座纯电"});
  assert.equal(over.resolved,false);
  assert.doesNotMatch(over.reply,/远岚|山风/);
  assert.match(lookup("按预算","二十万区间呢？",{用途:"五座纯电"}).reply,/山风.*21.28 万/);
});
