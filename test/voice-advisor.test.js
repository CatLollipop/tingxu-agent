"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {checkPlan}=require("../src/legacy/advisor");
const {LabError}=require("../src/services/config");
const {session}=require("../src/session/session");

const products=[
  {id:1,name:"枫帆",text:"枫帆（旅行车）\n后排座椅可放平"},
  {id:2,name:"松桨",text:"松桨（旅行车）\n电动侧滑门"}
];
const profile={
  tenant:"示例车行",name:"本机演练",opening:"您好，想了解一下您的用车需求。",wait:10,max:180,
  salesPolicy:"先解决顾虑，适时邀请到店。",products,
  catalogText:["[编号] 车型",...products.map(p=>"["+p.id+"] "+p.text)].join("\n")
};
const base={events:"回答",move:"交流",cue:"关注空间",product:1,invite:"",tone:"自然",focus:""};

// 用虚构的模型输出经过完整决策和完播路径，既检查客户听到的话，也检查通话结束前的业务状态。
async function connect(t) {
  const log=[];
  let plan;
  const {receive,close}=session("visit",{
    profile,meter:{estimatedYuan:()=>0},
    async generate(){return plan;},
    async speak(text,signal,emit){emit(Buffer.from([1,0]));}
  },event=>log.push(event));
  t.after(close);
  const last=type=>log.findLast(e=>e.type===type);
  async function play(msg) {
    const prior=last("audio");
    receive(msg);
    await flush();
    assert.equal(last("error"),undefined);
    const audio=last("audio");
    assert.notEqual(audio,prior);
    assert.equal(last("tail").id,audio.id);
    receive({type:"play",id:audio.id});
    receive({type:"done",id:audio.id});
    return {said:audio.text,...last("state")};
  }
  await play({type:"dial"});
  return (text,answer)=>{
    plan={...base,...answer};
    return play({type:"text",text});
  };
}

test("按用途直接推荐具体车型并邀请客户到店验证，不把选车问题又推给客户",async t=>{
  const say=await connect(t);
  const offer=await say("经常拉露营装备，有合适的车推荐吗？",{
    events:"提问:车型",move:"邀约",reply:"可以看看枫帆，【后排座椅可放平】，装长帐篷方便些。",
    invite:"您愿意带上帐篷来店里试试能不能放下吗？"
  });
  assert.equal(offer.said,"可以看看枫帆，后排座椅可放平，装长帐篷方便些。您愿意带上帐篷来店里试试能不能放下吗？");
  assert.equal(offer.intent,"已邀请到店，待确认");
});

test("客户沿用刚刚完播的邀请原词明确同意，保留意愿并进入问城",async t=>{
  const say=await connect(t);
  const offer=await say("我打算量量后备厢有多宽。",{
    product:0,move:"邀约",reply:"自己量一下更放心。",invite:"您愿意这周末到店量量后备厢吗？"
  });
  assert.equal(offer.intent,"已邀请到店，待确认");
  const accepted=await say("我愿意这周末到店量量后备厢。",{
    events:"接受:到店",product:0,reply:"好呀。"
  });
  assert.equal(accepted.intent,"愿意到店，未办理");
  assert.match(accepted.said,/城市/);
  assert.equal(accepted.ended,false);
});

for (const [name,answer] of [
  ["未给车型编号却宣称配置",{product:0,reply:"枫帆全系标配电动侧滑门。"}],
  ["引用其他车型的配置",{reply:"枫帆有【电动侧滑门】。"}],
  ["无任何资料支持的配置",{reply:"枫帆全系标配八轮驱动。"}],
  ["借邀请带出错误车型的配置",{move:"邀约",reply:"枫帆的【后排座椅可放平】。",invite:"愿意到店试试电动侧滑门吗？"}]
]) test(name+"不能放行",()=>{
  const input={客户本句:"枫帆有什么配置？",通话:[],本轮允许邀请:true,本轮资料:profile.catalogText};
  assert.throws(()=>checkPlan({...base,events:"提问:配置",...answer},profile,"visit",input),LabError);
});

test("客户主动拒绝到店又追问配置，仍回答实际问题并终止邀约",async t=>{
  const say=await connect(t);
  const result=await say("我不去店里了，枫帆后排能放平吗？",{
    events:"拒绝:到店;提问:配置",move:"邀约",reply:"枫帆的【后排座椅可放平】。",
    invite:"方便到店实际试试吗？"
  });
  assert.match(result.said,/后排座椅可放平/);
  assert.doesNotMatch(result.said,/到店|试试/);
  assert.equal(result.intent,"停止推介");
  assert.equal(result.ended,true);
});

test("拒绝原话可与提问同时保留，即便模型主事件只写了咨询也停止推介",async t=>{
  const say=await connect(t);
  const result=await say("门店我就不去了，后排怎么放？",{
    refusal:"门店我就不去了",events:"提问:配置",move:"邀约",reply:"枫帆的【后排座椅可放平】。您平时装什么？",
    invite:"您方便来看实车吗？"
  });
  assert.equal(result.said,"枫帆的后排座椅可放平。");
  assert.equal(result.intent,"停止推介");
  assert.equal(result.ended,true);
});

test("引用真实配置不能把待核的落地价格标成已回答",async t=>{
  const say=await connect(t);
  const result=await say("枫帆落地多少钱？",{
    events:"提问:价格",reply:"枫帆的【后排座椅可放平】，落地价还要销售核实。"
  });
  assert.match(result.pending,/价格/);
});

test("先问用车需求，听到用途后主动推荐并邀约，完播清掉紧邻的一项选车待办",async t=>{
  const say=await connect(t);
  const ask=await say("推荐一辆车吧。",{events:"提问:车型",product:0,reply:"平时要带什么东西呢？"});
  assert.match(ask.pending,/车型/);
  const result=await say("我常装很长的帐篷。",{reply:"那我推荐枫帆，【后排座椅可放平】，长帐篷好放。",
    invite:"您愿意来店里实际量一量吗？"});
  assert.match(result.said,/来店里/);
  assert.equal(result.intent,"已邀请到店，待确认");
  assert.equal(result.pending,"暂无");
});

test("简短附和不能触发首次邀请，也不能把复述的产品介绍当作客户认可",async t=>{
  const say=await connect(t);
  await say("我想看看旅行车。",{reply:"枫帆这款是旅行车。"});
  const result=await say("嗯。",{move:"邀约",reply:"后排放倒能装长件。",
    invite:"周末来店里看看吗？"});
  assert.doesNotMatch(result.said,/来店里/);
  assert.equal(result.intent,"尚未确认");
  const doubt=await say("你就说后排放倒能装长件？",{events:"接受:到店",reply:"抱歉，刚才说得简单了。"});
  assert.equal(doubt.intent,"尚未确认");
});

test("不能只报定位，也不能把同款的另一个版本的配置搬过来",()=>{
  const car={...products[0],text:"枫帆（旅行车）|上架|无|无|无|无|无|无\n轻享版|十八万|织物座椅\n轻享+版|二十万|后排独立空调"};
  const data={...profile,products:[car]};
  const check=reply=>checkPlan({...base,events:"提问:车型",reply},data,"visit",{通话:[],客户本句:"推荐一款适合孩子的吧"});
  assert.throws(()=>check("枫帆是【旅行车】。"),LabError);
  assert.throws(()=>check("推荐枫帆轻享版，有【后排独立空调】，孩子坐后排能单独调节。"),LabError);
  assert.match(check("枫帆轻享+版有【后排独立空调】，孩子坐后排能单独调节。").reply,/后排独立空调/);
  assert.match(check("枫帆【轻享版】有【织物座椅】，【轻享+版】有【后排独立空调】。").reply,/后排独立空调/);
});

test("客户在邀请后先插问再表态，保留意向供核实，不补记成紧邻的同意",async t=>{
  const say=await connect(t);
  await say("我需要装长帐篷。",{reply:"枫帆的【后排座椅可放平】。",invite:"您方便来店里试试吗？"});
  await say("哪个座椅能放平？",{events:"提问:配置",reply:"是【后排座椅可放平】，您可以放长件。"});
  const later=await say("好，那我愿意到店量一下。",{events:"接受:到店",reply:"好呀。"});
  assert.equal(later.intent,"到店意向待核实");
  assert.match(later.said,/城市/);
  const finish=await say("我在武汉。",{product:0,events:"城市=武汉",reply:"好的。"});
  assert.equal(finish.ended,true);
  assert.equal(finish.intent,"到店意向待核实");
  assert.doesNotMatch(finish.said,/预约|联系您/);
});

test("追问不重复已播过的车型定位，保留新问题的解释",async t=>{
  const say=await connect(t);
  await say("枫帆。",{reply:"枫帆是旅行车。您比较关心什么？"});
  const next=await say("后面能睡下人吗？",{events:"提问:配置",
    reply:"嗯，枫帆是旅行车。【后排座椅可放平】，具体长度还需要核实。"});
  assert.equal(next.said,"后排座椅可放平，具体长度还需要核实。");
});
