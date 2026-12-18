"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");

const rows=[
  ["云甸（五座混动 SUV）","2025.1.1","16 万起","现金 1 万","其他品牌车主至高 4 千","—","—","后排座椅可放平"],
  ["晴浦（六座纯电 SUV）","2025.3.1","20.3 万起","—","—","—","—","—"]
];
const profile={tenant:"谷穗汽车",max:180,wait:10,rows,
  products:rows.map((r,i)=>({id:i+1,name:r[0].split("（")[0],text:r.join("|")})),
  catalogText:rows.map((r,i)=>"["+(i+1)+"] "+r.join("|")).join("\n")};

// 重拟也返回同样的错误提议，检查送到播放端的最终内容。虚构的竞品不在租户资料中。
async function connect(t) {
  const log=[];
  let plan;
  const {receive,close}=session("lead",{
    profile,meter:{estimatedYuan:()=>0},
    async generate(){return structuredClone(plan);},
    async speak(text,signal,emit){emit(Buffer.from([1,0]));}
  },event=>log.push(event));
  t.after(close);
  async function play(message) {
    log.length=0;
    receive(message);
    await flush();
    assert.equal(log.find(e=>e.type==="error"),undefined);
    const audio=log.find(e=>e.type==="audio");
    assert.ok(audio?.text.trim());
    assert.equal(log.find(e=>e.type==="tail")?.id,audio.id);
    receive({type:"play",id:audio.id});
    receive({type:"done",id:audio.id});
    return {said:audio.text,...log.findLast(e=>e.type==="state")};
  }
  await play({type:"dial"});
  return (text,raw)=>{
    plan={events:"提问:车型",next:"答疑",stage:"探索",stageQuote:text,...raw};
    return play({type:"text",text});
  };
}

test("嫌贵时不能在自由接话里建议改看其他品牌",async t=>{
  const say=await connect(t);
  const r=await say("这个价格我接受不了。",{events:"回答",stance:"顾虑",
    reply:"那您可以考虑别的牌子，会便宜一些。"});
  assert.doesNotMatch(r.said,/考虑别的牌子|推荐其他品牌|联系您|微信/);
});

test("普通咨询没有车型编号也不能凭空推荐其他厂牌",async t=>{
  const say=await connect(t);
  const r=await say("还有什么省油的选择？",{events:"提问:其他",reply:"推荐您看看澄海汽车的星砂，省油。"});
  assert.doesNotMatch(r.said,/澄海|星砂/);
});

test("目录内编号不能给问句形式的跨品牌推荐背书",async t=>{
  const say=await connect(t);
  const r=await say("你会选哪款车？",{product:1,reply:"您看澄海星砂怎么样？"});
  assert.doesNotMatch(r.said,/澄海|星砂/);
});

test("有据的本车配置后面也不准夹带目录外推荐",async t=>{
  const say=await connect(t);
  const r=await say("经常带露营装备，你给推荐一辆吧。",{product:1,
    reply:"云甸的【后排座椅可放平】，也可以看看澄海星砂。"});
  assert.doesNotMatch(r.said,/澄海|星砂/);
});

test("销售联系的理由不能改成帮客户核实另一品牌的库存",async t=>{
  const say=await connect(t);
  const r=await say("本地有现车吗？",{events:"提问:库存",stage:"行动",next:"问联系",gap:"需门店",
    basis:"本地有现车",help:"核实澄海星砂现车",gain:"免得白跑",reply:"我没有实时库存信息。"});
  assert.doesNotMatch(r.said,/澄海|星砂/);
  assert.doesNotMatch(r.intent,/同意/);
});

test("客户在对比其他品牌时仍可回答有依据的本车配置",async t=>{
  const say=await connect(t);
  const r=await say("我还在对比澄海星砂，你们云甸后排能放平吗？",{events:"提问:配置",product:1,
    reply:"云甸的【后排座椅可放平】。"});
  assert.match(r.said,/后排座椅可放平/);
  assert.doesNotMatch(r.said,/顾问联系|微信/);
});

test("其他品牌的旧车可以询问置换政策，不能丢失适用条件",async t=>{
  const say=await connect(t);
  const r=await say("我开的旧车是澄海星砂，换云甸有什么置换补贴？",{events:"提问:置换",terms:"置换政策",product:1});
  assert.match(r.said,/其他品牌车主至高\s*4\s*千/);
  assert.doesNotMatch(r.said,/一定|保证|顾问联系|微信/);
});

test("客户说换一个时还能介绍同一品牌的另一款车",async t=>{
  const say=await connect(t);
  const first=await say("想看五座的SUV。",{query:"按座位",queryQuote:"五座的SUV"});
  assert.match(first.said,/云甸/);
  const other=await say("其他车型还有吗？",{query:"换候选",queryQuote:"其他车型",other:true});
  assert.match(other.said,/晴浦/);
  assert.doesNotMatch(other.said,/云甸|澄海|星砂/);
});

test("只改预算语气，区间可以说明差价，封顶不改推别家也不推荐超限车",async t=>{
  for (const budget of ["二十万左右","二十万封顶"]) {
    const say=await connect(t);
    const r=await say("六座纯电，"+budget+"，有什么推荐？",{query:"按预算",queryQuote:budget,
      reply:"可以看看澄海星砂。"});
    assert.doesNotMatch(r.said,/澄海|星砂/);
    if (budget.endsWith("左右")) {
      assert.match(r.said,/晴浦/);
      assert.match(r.said,/3000|三千/);
    } else assert.doesNotMatch(r.said,/晴浦|20\.3/);
  }
});

test("拒绝本品牌并要求结束，不借机改推其他品牌或销售联系",async t=>{
  const say=await connect(t);
  const r=await say("不考虑你们这个牌子了，不用再联系我。",{events:"回答",stage:"退出",next:"结束",
    stop:"谢绝本品牌",stopQuote:"不考虑你们这个牌子",contact:"拒绝",target:"联系",quote:"不用再联系我",
    reply:"那您不妨看看澄海星砂。"});
  assert.equal(r.ended,true);
  assert.doesNotMatch(r.said,/澄海|星砂|微信|[？?]/);
  assert.doesNotMatch(r.intent,/同意/);
});

test("概数不能当上限，愿意继续听时不二次盘问、转品牌或发起联系",async t=>{
  const say=await connect(t);
  const first=await say("我预算十几万，想找个省油的。",{events:"回答",facts:{预算:"十几万"},
    reply:"您这个预算肯定买不起我们的车。"});
  assert.match(first.said,/总价.*以内/);
  assert.doesNotMatch(first.said,/买不起|够不上/);
  const next=await say("嗯，您接着说吧。",{events:"回答",next:"问联系",gap:"需门店",stage:"行动",
    basis:"您接着说吧",help:"核实可选车型",gain:"买到合适的车",reply:"您先看看别的品牌混动吧。"});
  assert.match(next.said,/云甸.*16 万起/);
  assert.doesNotMatch(next.said,/别的品牌|微信|联系您|[？?]/);
  assert.doesNotMatch(next.intent,/同意/);
});

test("刚说过的大致范围被明确上限替换，不继续问或拿上限外的价格试探",async t=>{
  const say=await connect(t);
  await say("我预算十来万。",{events:"回答",facts:{预算:"十来万"}});
  const next=await say("最多十四万，能选什么？",{query:"按预算",queryQuote:"最多十四万",facts:{预算:"最多十四万"}});
  assert.match(next.said,/预算上限/);
  assert.doesNotMatch(next.said,/云甸|晴浦|16 万|[？?]/);
});

test("要求推荐其他牌子不等于本品牌更换候选，即使模型附带目录查询",async t=>{
  const say=await connect(t);
  const next=await say("能推荐另外的牌子吗？",{query:"选一款",queryQuote:"推荐另外的牌子",other:true});
  assert.match(next.said,/谷穗汽车.*没法/);
  assert.doesNotMatch(next.said,/云甸|晴浦|微信|联系您/);
});

test("没有报预算时也拦无车型编号的外推，明确纠错要以实际完播为准",async t=>{
  const say=await connect(t);
  const next=await say("那你讲吧。",{events:"回答",reply:"您先看看别的品牌混动吧。"});
  assert.doesNotMatch(next.said,/别的品牌|微信|联系您/);
  const {createLead}=require("../src/legacy/lead/lead");
  const lead=createLead({profile,generate:async()=>({events:"提问:身份",next:"答疑",stance:"质疑答复",
    reply:"您这个预算我也没办法。"})});
  for (const who of ["听序","听序被打断，未完整播出"]) {
    const plan=await lead.plan({通话:[[who,"建议您选别的牌子。"]],客户本句:"怎么给我推荐其他牌子？"},new AbortController().signal);
    if (who==="听序") assert.match(plan.reply,/抱歉.*不该.*谷穗汽车/);
    else assert.doesNotMatch(plan.reply,/刚才不该/);
  }
});

test("还能在讨论其他品牌后为本品牌推荐有资料支持的车型",async t=>{
  const say=await connect(t);
  const next=await say("我也看过其他品牌，能推荐你们家的车吗？",{product:1,
    reply:"推荐您看看云甸，露营装东西时【后排座椅可放平】。"});
  assert.match(next.said,/云甸.*后排座椅可放平/);
});

test("独立建议、量词和倒装表达不改变推荐对象的校验",async t=>{
  for (const reply of ["看看其他品牌的混动也不错。","您不如看看别的牌子吧。","推荐一款澄海星砂。",
    "建议您看看这款澄海星砂。","澄海星砂更合适。"]) {
    const say=await connect(t);
    const result=await say("想听听建议。",{events:"回答",reply});
    assert.doesNotMatch(result.said,/澄海|星砂|其他品牌|别的牌子/);
  }
});

test("核实库存时核对车型和地点，不依赖顾问具体用了哪个动词",async t=>{
  for (const [help,allowed] of [["问问澄海星砂现车",false],["核实一下现车",true],["问问无锡云甸现车",true]]) {
    const say=await connect(t);
    const result=await say("无锡有现车吗？",{events:"提问:库存",stage:"行动",next:"问联系",gap:"需门店",
      basis:"无锡有现车",help,gain:"免得白跑",reply:"我没有实时库存信息。"});
    assert.equal(result.said.includes("顾问联系您"),allowed,help);
    assert.doesNotMatch(result.said,/澄海|星砂/);
  }
});

test("竞品作为比较背景，提到一家几口时仍能从本品牌目录选车",async t=>{
  const say=await connect(t);
  const result=await say("我看过澄海，想问你们有什么适合一家五口？",{query:"按座位",queryQuote:"一家五口"});
  assert.match(result.said,/云甸/);
  const check=await say("你怎么推荐别的牌子？",{events:"提问:身份",stance:"质疑答复"});
  assert.match(check.said,/云甸.*谷穗汽车/);
  assert.doesNotMatch(check.said,/不该推荐|澄海/);
});
