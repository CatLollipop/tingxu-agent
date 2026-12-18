"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createLead}=require("../src/legacy/lead/lead");
const {named}=require("../src/legacy/lead/selection");
const {catalogAnswer}=require("../src/legacy/lead/catalog");
const {continueWork}=require("../src/legacy/lead/context");
const {createConsent}=require("../src/legacy/lead/consent");

const rows=[
  ["溪岸（五座 SUV）","2024.10.1","混动 18 万起，纯电 22 万起","现金 1 万","3 千"],
  ["溪岸 S（六座混动 SUV）","2025.3.1","20.35 万起","选装升级","本品牌至高 3 万"],
  ["26 款远山溪岸（纯电六座 SUV）","2025.12.1","24.99 万","赠遮阳帘","—"],
  ["风笛（七座 MPV）","2024.1.2","17 万起（当月签约）","选装","2 千"],
  ["沐雪（轿车）","2023.4.7","13 万起（老款有纯电，询门店）","—","—"]
];
const profile={tenant:"远山汽车",rows,catalogText:rows.map((r,i)=>"["+(i+1)+"] "+r.join("|")).join("\n"),
  products:rows.map((row,i)=>({name:row[0].split("（")[0],id:i+1,text:row.join("|")}))};
const lookup=(text,facts={},extra={})=>catalogAnswer({events:"提问:车型",query:"选一款",queryQuote:text,...extra},
  profile,{整通记忆:{有效条件:facts},通话:[],客户本句:text});
function call() {
  const inputs=[],actions=[],history=[];
  let raw;
  const lead=createLead({profile,async generate(_stage,_instruction,input){
    inputs.push(input);return structuredClone(raw);
  },audit:a=>actions.push(a)});
  function said(role,text) {lead.heard(role,text);history.push([role,text]);}
  said("听序",lead.opening);
  async function ask(text,value,mode="done"){
    raw={events:"提问:车型",next:"答疑",stage:"探索",stageQuote:text,queryQuote:text,...value};
    const previous=lead.previous();
    const plan=await lead.plan({客户本句:text,通话:history.slice(),未完事项:[]},new AbortController().signal,mode==="preview");
    if (mode==="preview") return plan;
    said("客户",text);
    const result=lead.compose(plan,text,previous,plan.reply);
    said(mode==="done"?"听序":"听序被打断，未完整播出",result.text);
    return {...result,plan};
  }
  return {ask,actions,inputs,lead};
}

test("人数是下限，座位是具体偏好，否定条件不应成为推荐目标",()=>{
  assert.equal(lookup("五口人想看SUV").id,1);
  assert.equal(lookup("五个人，优先六座的SUV。").id,2);
  assert.equal(lookup("想要五座，六座不要。",{座位:"五座",排除:"六座"}).id,1);
  assert.equal(lookup("不要SUV，帮我挑一款。",{偏好:"MPV"}).id,4);
  assert.equal(lookup("七口人看SUV。").resolved,false);
});

test("不能拿混动起价匹配纯电预算，老款仅供门店查询也不能当作有车",()=>{
  assert.equal(lookup("纯电二十万以内选一款").resolved,false);
  const car=lookup("我只看纯电，二十三万以内。");
  assert.match(car.reply,/纯电 22 万起/);
  assert.doesNotMatch(car.reply,/18 万/);
  assert.equal(lookup("混动的我不考虑。",{动力:"纯电",预算:"二十万封顶"}).resolved,false);
});

test("概览查询仍根据家庭需求选择，换一款要给另一款及理由，追问价格跟随最新介绍",async()=>{
  const {ask,inputs}=call();
  const first=await ask("我们一家五口人，帮我选一款SUV？",{facts:{人数:"五口人",车身:"SUV"},query:"车型概览"});
  assert.match(first.text,/溪岸，.*5个人/);
  const next=await ask("我想看看其他车型。",{need:"换车型",query:"车型概览"});
  assert.match(next.text,/溪岸 S.*空1个座位/);
  assert.doesNotMatch(next.text,/微信|联系/);
  const price=await ask("刚才那款多少钱？",{events:"提问:价格",product:1,terms:"参考价"});
  assert.match(price.text,/溪岸 S.*20.35 万起/);
  assert.equal(inputs.length,3);
  assert.equal(price.plan.recommendation,true);
});

test("比较仅限刚才的候选，不能拿其他更便宜的车型代替",()=>{
  const text="这两款哪款比较便宜？";
  const r=catalogAnswer({events:"提问:车型",query:"按预算",queryQuote:text},profile,
    {客户本句:text,通话:[],整通记忆:{有效条件:{}},选车进度:{当前:["溪岸 S","风笛"]}});
  assert.match(r.reply,/风笛.*17 万起.*当月签约/);
  assert.doesNotMatch(r.reply,/沐雪/);
});

test("被打断的候选不能当作已听完，但明确换款时仍可以避开",async()=>{
  const {ask,inputs}=call();
  await ask("看看五座的SUV。",{query:"按座位"},"cut");
  const pronoun=await ask("这个多少钱？",{events:"提问:价格",product:1});
  assert.equal(pronoun.plan.clarify,true);
  assert.doesNotMatch(pronoun.text,/万/);
  assert.deepEqual(inputs[1].选车进度.未完整介绍,["溪岸"]);
  assert.deepEqual(inputs[1].选车进度.已介绍,[]);
  const next=await ask("换一款SUV呢？",{query:"换候选",other:true});
  assert.match(next.text,/溪岸 S/);
});

test("临时稿不会把未说出口的候选标成已介绍",async()=>{
  const {ask,inputs}=call();
  await ask("五座的有什么选择？",{query:{type:"按座位"}},"preview");
  await ask("实际是六座。",{query:"按座位"});
  assert.deepEqual(inputs[1].选车进度.已介绍,[]);
  assert.deepEqual(inputs[1].选车进度.当前,[]);
});

test("同名车系精确到年款和后缀，提到两台车也不能合并为一台",()=>{
  const ids=s=>named(profile,s).map(p=>p.id).sort();
  assert.deepEqual(ids("26款溪岸"),[3]);
  assert.deepEqual(ids("溪岸和溪岸 S"),[1,2]);
  assert.deepEqual(ids("溪岸S"),[2]);
});

test("未确认的口语车名带前提答，不能把政策当成客户个人资格",async()=>{
  const {ask}=call();
  await ask("我是说西岸思。",{events:"回答",facts:{车型:"西岸思"},product:2,reply:"您想了解哪一点？"});
  const p=await ask("有置换补贴吗？",{events:"提问:置换",terms:"置换政策",product:2});
  assert.match(p.text,/如果.*溪岸 S.*至高 3 万/);
  assert.equal(p.plan.recommendation,false);
  const q=await ask("什么车都能置换吗？",{events:"提问:置换",terms:"置换资格",product:2});
  assert.doesNotMatch(q.text,/至高 3 万|联系您/);
  assert.equal(q.plan.recommendation,false);
});

test("补充地点要和未完成的问题对应，不能凭城市重新编一个转销售理由",()=>{
  const request={events:"回答",next:"答疑",stageQuote:"在无锡",facts:{地点:"无锡"},gap:"待澄清",need:"确认置换资格"};
  const merge=未完事项=>continueWork(request,{客户本句:"在无锡",未完事项,整通记忆:{有效条件:{}}});
  assert.equal(merge([]).gap,"待澄清");
  assert.equal(merge([["置换","补贴多少？"]]).gap,"待澄清");
  assert.equal(merge([["库存","有实车吗？"]]).gap,"待澄清");
  assert.match(merge([["置换","哪些旧车能参与置换？"]]).help,/无锡.*置换/);
});

test("看资料不等于同意跟进。拒绝别人联系与只拒电话分开",()=>{
  const apply=(quote,target)=>{
    const {state,apply}=createConsent();
    apply({events:"回答",next:"结束",target,contact:"拒绝",quote,continueInterest:"想收资料",continueQuote:"看看资料"},
      "我就看看资料，"+quote+"。","");
    return state;
  };
  assert.equal(apply("先别让人联系我","无").contact,"拒绝");
  assert.equal(apply("不要打电话","电话").wechat,"未知");
});

test("点名后只查本车动力，年款可缩写，同系列不同后缀不能混报",async()=>{
  const {ask}=call();
  const intro=await ask("溪岸。",{query:"车型概览"});
  assert.match(intro.text,/溪岸是五座 SUV/);
  const variants=await ask("除了混动，还有别的动力版本吗？",{query:"车型概览",product:4});
  assert.match(variants.text,/26 款远山溪岸.*纯电/);
  assert.doesNotMatch(variants.text,/溪岸 S|风笛|门店联系/);
  const challenge=await ask("你说二六款溪岸不是纯电吗？",{events:"回答",stance:"质疑答复",facts:{车型:"溪岸"}});
  assert.match(challenge.text,/26 款远山溪岸有纯电/);
  assert.doesNotMatch(challenge.text,/混动/);
  const cost=await ask("这款车的参考价呢？",{events:"提问:价格",terms:"参考价",product:1});
  assert.match(cost.text,/24.99 万/);
  const missing=await ask("二四款溪岸多少钱？",{events:"提问:价格",product:1});
  assert.equal(missing.plan.clarify,true);
  assert.doesNotMatch(missing.text,/万/);
  const full={...profile,products:[{name:"2026 款远山溪岸",id:3},profile.products[0]]};
  assert.deepEqual(named(full,"二六款溪岸").map(p=>p.id),[3]);
});

test("问上市日期能给证据，模糊的时间追问不能直接变成销售征询",async()=>{
  const {ask,actions}=call();
  const latest=await ask("最新的是哪款？",{query:"最新上市"});
  assert.match(latest.text,/26 款远山溪岸/);
  const date=await ask("它哪天上市的？",{query:"上市日期",need:"询问上市时间"});
  assert.match(date.text,/2025年12月1日/);
  const ambiguous=await ask("什么时候开？",{events:"提问:提车时间",gap:"需门店",next:"问联系",
    basis:"什么时候开",help:"核实交车排期",gain:"避免空等"});
  assert.match(ambiguous.text,/上市时间.*提车/);
  assert.equal(actions.at(-1).question,"");
  const days=await ask("上市了多久？",{events:"提问:其他",query:"上市日期"});
  assert.match(days.text,/2025年12月1日/);
  assert.doesNotMatch(days.text,/\d+天|联系/);
  assert.equal(lookup("新区的车",{},{query:"最新上市",facts:{地点:"新区"}}),undefined);
});

test("追问别的先辨认是权益还是车，被打断的权益不当作已问完",async()=>{
  for (const cut of [false,true]) {
    const {ask}=call();
    const first=await ask("溪岸有什么活动？",{events:"提问:优惠",terms:"优惠"},cut?"cut":"done");
    assert.match(first.text,/现金 1 万/);
    const further=await ask("还有另外的吗？",{events:"提问:车型",query:"换候选",other:true});
    if (cut) assert.doesNotMatch(further.text,/其他车型？/);
    else {
      assert.match(further.text,/优惠.*其他车型/);
      assert.doesNotMatch(further.text,/现金|联系/);
    }
  }
});

test("只有报价完播、已有预算且再次嫌贵时才选更便宜的车型",async()=>{
  const {ask}=call();
  const offer=await ask("预算二十万左右，帮我挑个SUV",{query:"按预算",facts:{预算:"二十万左右",车身:"SUV"}});
  assert.match(offer.text,/20.35 万/);
  const cheaper=await ask("还是太贵了。",{events:"回答",need:"找更便宜的车",stance:"顾虑",facts:{顾虑:"太贵了"}});
  assert.match(cheaper.text,/溪岸，混动 18 万起/);
  const enough=await ask("我觉得并不贵。",{events:"回答",need:"确认价格",reply:"明白了。"});
  assert.doesNotMatch(enough.text,/万|换一款/);
});

test("听序猜测的译名没有被客户确认时，后续引用必须保留前提",async()=>{
  const {ask,inputs}=call();
  await ask("那个西岸思。",{events:"回答",product:2,reply:"您说的是溪岸 S 吧？"});
  const offer=await ask("有补贴吗？",{events:"提问:置换",terms:"置换政策",product:2});
  assert.equal(inputs[1].选车进度.待辨认,true);
  assert.deepEqual(inputs[1].选车进度.已介绍,[]);
  assert.match(offer.text,/如果您指的是溪岸 S/);
  assert.equal(offer.plan.recommendation,false);
});

test("明确现在不方便优先结束，不把没了解过品牌当作结束理由",async()=>{
  const {ask}=call();
  const first=await ask("我没了解过。",{events:"回答",stance:"暂不了解",stage:"退出",next:"结束",
    stop:"无购车计划",stopQuote:"没了解过"});
  assert.equal(first.ending,false);
  const end=await ask("我正准备开会，先这样。",{events:"回答",stage:"退出",stance:"暂不了解",next:"结束",
    stop:"暂不方便",stopQuote:"正准备开会，先这样"});
  assert.equal(end.ending,true);
  assert.doesNotMatch(end.text,/购车|看车|联系|微信/);
});

test("质疑号码来源时单独回答，不套用自我介绍或客户留资经历",async()=>{
  const {ask}=call();
  const r=await ask("你们怎么有我电话？",{events:"提问:身份",need:"说明号码来源",reply:"您以前留过号码。"});
  assert.equal(r.plan.events,"提问:其他");
  assert.match(r.text,/查不到.*号码/);
  assert.doesNotMatch(r.text,/留过|AI|微信|顾问/);
});

test("辨认译名优先于全系推荐，门店核实前对清车型，不靠短答拿授权",async()=>{
  const {ask,actions,lead}=call();
  const q=await ask("我说西岸思。",{facts:{车型:"西岸思"},need:"确认提到哪款车",query:"选一款",product:2,
    reply:"您说的是溪岸 S 吧？这辆车卖二十多万。"});
  assert.equal(q.text,"您说的是溪岸 S吗？");
  const offer=await ask("有置换补贴吗？",{events:"提问:置换",terms:"置换政策",product:4});
  assert.match(offer.text,/如果您指的是溪岸 S/);
  const request={events:"提问:库存",next:"问联系",stage:"行动",basis:"无锡有现车吗",gap:"需门店",
    help:"核实无锡溪岸 S现车",gain:"避免白跑",product:2};
  const check=await ask("无锡有现车吗？",request);
  assert.doesNotMatch(check.text,/您说的是|顾问联系/);
  assert.equal(actions.at(-1).question,"");
  const repeated=await ask("是的。",{events:"回答",contact:"同意",target:"联系",quote:"是的"});
  assert.doesNotMatch(repeated.text,/微信|电话/);
  assert.doesNotMatch(lead.progress(),/联系同意|电话同意|微信同意/);
  const inquiry=await ask("溪岸 S 在无锡有现车吗？",request);
  assert.match(inquiry.text,/顾问联系您/,inquiry.plan.warning);
});

test("只确认车型的回答可以继续问库存，但不等同于确认顾问联系",async()=>{
  const {ask,lead}=call();
  const request={events:"提问:库存",next:"问联系",stage:"行动",basis:"无锡有现车吗",gap:"需门店",
    help:"核实无锡溪岸 S现车",gain:"避免白跑",product:2};
  await ask("我说西岸思。",{facts:{车型:"西岸思"},need:"确认提到哪款车",query:"选一款",product:2});
  await ask("是的。",{events:"回答",contact:"同意",target:"联系",quote:"是的",reply:"好的，车型清楚了。"});
  assert.doesNotMatch(lead.progress(),/联系同意|电话同意|微信同意/);
  const inquiry=await ask("无锡有现车吗？",request);
  assert.match(inquiry.text,/顾问联系您/,inquiry.plan.warning);
});

test("未完成事项允许按原话接续，不允许把闲聊、错位的任务转成征询理由",()=>{
  const r={events:"提问:库存",stage:"行动",next:"问联系",gap:"需门店",stageQuote:"那我到无锡行吗",
    facts:{地点:"无锡"},basis:"能看到实车吗？那我到无锡行吗？",help:"核实无锡实车情况"};
  const run=(topic,source)=>continueWork(r,{客户本句:"那我到无锡行吗？",未完事项:[[topic,source]]});
  assert.equal(run("库存","能看到实车吗？").basis,r.stageQuote);
  assert.equal(run("置换","能看到实车吗？").basis,r.basis);
  assert.equal(run("库存","想先问问。").basis,r.basis);
});

test("分段说完的最新款问题可查表，不代替门店对外保证",async()=>{
  const {ask}=call();
  const a=createLead({profile,generate:async()=>({events:"提问:价格",next:"答疑",need:"确认最新款价格",stageQuote:"它多少钱"})});
  const p=await a.plan({客户本句:"它多少钱？",通话:[["客户","最新的那一"]],未完事项:[]},new AbortController().signal);
  assert.match(p.reply,/24.99 万/);
  const response=await ask("超出门店的范围呢？",{events:"提问:其他",reply:"门店一定会负责，您放心。"});
  assert.doesNotMatch(response.text,/一定会负责/);
});

test("前文已有具体车型，模型误填概览也优先接住单车追问",async()=>{
  const {ask}=call();
  await ask("最新上市是哪一款？",{query:"最新上市"});
  const next=await ask("这款车怎么样？",{query:"车型概览",product:3});
  assert.match(next.text,/26 款远山溪岸.*纯电六座 SUV/);
  assert.doesNotMatch(next.text,/风笛|MPV/);
});

test("客户补问同一个地点能否去看实车，旧依据必须同时命中上一阶段和未答问题",()=>{
  const raw={events:"提问:库存",next:"问联系",stage:"行动",stageQuote:"那去绍兴行吗",gap:"需门店",
    facts:{地点:"绍兴"},basis:"绍兴能看到实车吗",help:"确认绍兴现车"};
  const check=(依据,客户本句)=>continueWork(raw,{客户本句,整通记忆:{依据},未完事项:[["库存","绍兴能看到实车吗？"]]});
  assert.equal(check(raw.basis,"那去绍兴行吗？").basis,raw.stageQuote);
  assert.equal(check("我在别的地方","那去绍兴行吗？").basis,raw.basis);
  assert.equal(check(raw.basis,"那去绍兴行吗？不去了。").basis,raw.basis);
});

test("重复短拒绝只针对最后完播的单一问题，不消掉反问、转述和改口",()=>{
  const reject=(text,previous)=>{
    const {state,apply}=createConsent();
    apply({events:"回答",next:"结束",target:"联系",contact:"拒绝",quote:text},text,previous);
    return state;
  };
  for (const text of ["不行，不行。","不用了不用了。","不要，不要，不要。"]) {
    assert.equal(reject(text,"问联系").contact,"拒绝");
    assert.equal(reject(text,"问微信").wechat,"拒绝");
    assert.equal(reject(text,"").contact,"未知");
    assert.equal(reject(text,"问渠道").contact,"未知");
  }
  for (const text of ["不行不行？","他说不行不行。","不行不行，我说错了。"])
    assert.equal(reject(text,"问联系").contact,"未知");
});

test("账号信息不写入选车条件，客户主动提问不可变成没有行动依据的门店邀约",async()=>{
  const {ask,inputs}=call();
  const r=await ask("手机验证码没收到。",{events:"提问:其他",need:"确认验证码",facts:{顾虑:"验证码没收到"},reply:"您是哪个账号？"});
  assert.doesNotMatch(r.text,/[?？]/);
  const q=await ask("试驾范围有什么规定？",{events:"提问:其他",stage:"探索",next:"答疑",gap:"需门店",
    basis:"试驾范围",help:"核实具体范围",gain:"了解试驾范围",reply:"这个还要看门店的规定。"});
  assert.doesNotMatch(q.text,/联系|微信/);
  assert.equal(inputs[1].整通记忆.有效条件.顾虑,undefined);
});
