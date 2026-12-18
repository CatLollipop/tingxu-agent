"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createMaterials}=require("../src/replay/materials.js");

// 只用虚构车型与经审核的演示文案，不把测试价格当作真实报价。
const scope={vehicle:"云棠",variant:"标准版",city:"溪城"};
const basic={id:"demo1",field:"优惠",kind:"基础权益",online:true,from:100,until:200,
  question:"有哪些基础购车权益？",answer:"基础权益含一次首保。",scope:{vehicle:"云棠"}};
const finalPrice={...basic,id:"demo2",field:"价格",kind:"落地价",scope,
  question:"溪城云棠标准版的公开落地价是多少？",answer:"溪城云棠标准版在资料有效期内的落地价为十万元。"};
const local={...basic,id:"demo3",kind:"地方补贴",scope:{city:"溪城"},
  question:"溪城地方补贴的上限是多少？",answer:"溪城地方补贴上限为一千元，最终以审核为准。"};

function setup(materials,kind,pick="1",now=()=>100) {
  const calls=[];
  const lookup=createMaterials({materials,now,generate:async(stage,system,input,grammar)=>{
    calls.push({stage,input,grammar});
    assert.match(grammar,/^root ::=/);
    return stage==="materialKind"?kind:pick;
  }});
  return {lookup,calls};
}
const ask=(item,confirmed=scope)=>({field:item.field,text:item.question,scope:confirmed});
const paraphrase={...ask(basic),text:"买这款车有什么基础权益呢？"};

test("唯一已审问题全句逐字命中才直达，模型不改写原文",async()=>{
  const national={...local,id:"national",kind:"国家补贴",scope:{},
    question:"全国购车补贴的上限是多少？",answer:"国家购车补贴上限为两千元，最终以审核为准。"};
  const guide={...finalPrice,id:"guide",kind:"指导价",question:"官方指导价呢？",answer:"官方指导价为九万元。"};
  const official={...basic,id:"spec",kind:"官方说明",field:"配置",question:"云棠有几个座位？",answer:"云棠共五座。"};
  const items=[basic,guide,finalPrice,local,national,official];
  const {lookup,calls}=setup(items,"待核");
  for (const item of items)
    assert.deepEqual(await lookup(ask(item)),{id:item.id,answer:item.answer});
  assert.equal(calls.length,0);
});

test("近似措辞、加条件、同题存在其他版本、口径含混时不能直接照读",async()=>{
  for (const text of [basic.question.replace("？","?"),basic.question+" ",basic.question+"我能领到补贴吗？"]) {
    const {lookup,calls}=setup([basic],"待核");
    assert.equal(await lookup({...ask(basic),text}),null);
    assert.equal(calls.length,1);
  }
  for (const change of [{online:false},{from:1,until:90},{scope:{city:"南城"}},{scope:{}},
    {question:local.question.replace("？","?")}]) {
    const {lookup,calls}=setup([local,{...local,id:"other",...change}],"待核");
    assert.equal(await lookup(ask(local)),null);
    assert.equal(calls.length,1);
  }
  for (const item of [{...finalPrice,answer:"指导价为九万元。"},{...finalPrice,question:"一共多少钱？"},
    {...local,answer:"地方补贴、全国补贴的上限各为一千元。"}]) {
    const {lookup,calls}=setup([item],"待核");
    assert.equal(await lookup(ask(item)),null);
    assert.equal(calls.length,1);
  }
});

test("两条同时适用的资料同题不同口径，即使模型选中其中之一也不发出答案",async()=>{
  for (const change of [{kind:"国家补贴"},{field:"价格"}]) {
    const {lookup}=setup([local,{...local,id:"other",...change}],"地方补贴");
    assert.equal(await lookup(ask(local)),null);
  }
});

test("只选择审批文案编号，原文和有效范围按本通建立时的副本存放",async()=>{
  const copy=structuredClone(basic);
  const {lookup,calls}=setup([copy],"基础权益");
  copy.answer="原文已被替换";
  copy.scope.vehicle="另一个型号";
  assert.deepEqual(await lookup(paraphrase),{id:basic.id,answer:basic.answer});
  assert.deepEqual(calls.map(c=>c.stage),["materialKind","material"]);
  assert.ok(!Object.hasOwn(calls[0].input,"资料"));
  assert.equal(calls[1].input.资料[0][2],basic.answer);
});

test("没有已授权且适用的资料不花模型调用，不允许猜配置、越地区或用相似名称",async()=>{
  const incomplete={...finalPrice,scope:{city:scope.city}};
  for (const [materials,query] of [
    [[],ask(basic)],[[{...basic,online:false}],ask(basic)],[[{...basic,online:1}],ask(basic)],
    [[basic],ask(finalPrice)],[[basic],ask(basic,{...scope,vehicle:"云棠S"})],
    [[finalPrice],ask(finalPrice,{vehicle:scope.vehicle,city:scope.city})],
    [[incomplete],ask(finalPrice)],[[local],ask(local,{city:"南城"})],
    [[{...local,scope:{}}],ask(local)],[[{...local,from:101}],ask(local)],
    [[{...local,from:10,until:100}],ask(local)]
  ]) {
    const {lookup,calls}=setup(materials,"基础权益");
    assert.equal(await lookup(query),null);
    assert.equal(calls.length,0);
  }
});

test("同一主题下的不同口径不能互代，模型第一步看不到可套用的数字",async()=>{
  const guide={...finalPrice,kind:"指导价",scope:{vehicle:scope.vehicle},answer:"指导价为九万元。"};
  const national={...local,kind:"国家补贴",scope:{},answer:"全国政策上限为两千元。"};
  for(const [material,query,kind] of [[guide,finalPrice,"落地价"],[national,local,"地方补贴"],
    [local,{...national,question:"国家补贴的上限是多少？"},"国家补贴"],[basic,local,"地方补贴"],
    [finalPrice,{...finalPrice,question:"你估计我自己最终落地多少钱？"},"待核"]]) {
    const {lookup,calls}=setup([material],kind);
    assert.equal(await lookup(ask(query)),null);
    assert.equal(calls.length,1);
  }
});

test("落地价和地方政策有确切适用资料才可照读，补贴上限不推断为客户实得",async()=>{
  for (const item of [finalPrice,local]) {
    const {lookup}=setup([basic,local,finalPrice],item.kind);
    assert.deepEqual(await lookup(ask(item)),{id:item.id,answer:item.answer});
  }
  const {lookup}=setup([local],"地方补贴","无");
  assert.equal(await lookup({...ask(local),text:"你能保证我领到最高档补贴吗？"}),null);
});

test("同题有冲突、等待期间过期或新冲突生效，都不能发出旧答案",async()=>{
  const other={...basic,id:"other",answer:"基础权益含三次首保。"};
  const conflict=setup([basic,other],"基础权益");
  assert.equal(await conflict.lookup(ask(basic)),null);
  assert.equal(conflict.calls.length,1);
  for (const [items,end] of [[[basic],200],[[basic,{...other,from:120}],130]]) {
    const samples=[110,end];
    const {lookup}=setup(items,"基础权益","1",()=>samples.shift());
    assert.equal(await lookup(ask(basic)),null);
  }
});

test("重复资料编号、时间配置错误及越界结果不得作为业务回答",async()=>{
  assert.throws(()=>setup([basic,basic]),TypeError);
  assert.throws(()=>setup([{...basic,until:basic.from}]),TypeError);
  for (const pick of ["2","01","一共八万元。"]) {
    const {lookup}=setup([basic],"基础权益",pick);
    await assert.rejects(lookup(paraphrase),error=>error.stage==="material");
  }
});

const selection=item=>({...ask(item),kind:item.kind,id:item.id});
test("话轮可选列表不给答案，变更列表或伪造答复都不能污染审批原文，核对全程同步且不调模型",()=>{
  const spec={...basic,id:"spec",kind:"官方说明",field:"配置",question:"有几个座位？",answer:"五个座位。"};
  const {lookup,calls}=setup([basic,spec,local]);
  const options=lookup.options({scope});
  assert.deepEqual(options,[basic,spec,local].map(({id,field,kind,question,scope})=>({id,field,kind,question,scope})));
  options[0].scope.vehicle="另一个型号";
  options[0].question="任意新题";
  assert.deepEqual(lookup.options({scope})[0].scope,basic.scope);
  assert.deepEqual(lookup.match({...selection(basic),text:paraphrase.text,answer:"任意新答"}),
    {id:basic.id,answer:basic.answer});
  assert.deepEqual(lookup.match({...selection(spec),text:"这车能坐几个人？"}),{id:spec.id,answer:spec.answer});
  for (const change of [{id:"错误编号"},{id:1},{kind:"待核"},{kind:"地方补贴"},{field:"配置"},
    {scope:null},{scope:{vehicle:"另一个型号"}},{text:""},{text:local.question}])
    assert.equal(lookup.match({...selection(basic),...change}),null);
  assert.deepEqual(calls,[]);
});

test("整题原文和金额口径必须同时匹配，不把上限当个人实得，不把指导价当落地价",()=>{
  const national={...local,id:"national",kind:"国家补贴",scope:{},
    question:"全国购车补贴的上限是多少？",answer:"国家购车补贴上限为两千元，最终以审核为准。"};
  const guide={...finalPrice,id:"guide",kind:"指导价",question:"官方指导价呢？",answer:"官方指导价为九万元。"};
  const items=[guide,finalPrice,national,local];
  const lookup=createMaterials({materials:items,now:()=>100});
  for (const item of items) {
    const query=selection(item);
    assert.deepEqual(lookup.match(query),{id:item.id,answer:item.answer});
    assert.equal(lookup.match({...query,text:item.question.replace("？","?")}),null);
    assert.equal(lookup.match({...query,text:item.question+"能保证我拿到吗？"}),null);
  }
  assert.equal(lookup.match({...selection(guide),text:finalPrice.question}),null);
  assert.equal(lookup.match({...selection(local),text:national.question}),null);
  assert.equal(lookup.match({...selection(finalPrice),scope:{vehicle:scope.vehicle,city:scope.city}}),null);
});

test("库存与其他需办理主题、未授权、金额错标、失效或范围不适用的资料均不可供单次话轮选择",()=>{
  for (const item of [
    {...basic,online:false},{...basic,until:99,from:1},{...local,from:101},
    {...local,scope:{}},{...local,scope:{city:"南城"}},
    {...finalPrice,answer:"指导价为九万元。"},{...finalPrice,question:"到底卖多少钱？"},
    {...local,kind:"国家补贴"},{...local,answer:"地方补贴、国家补贴均有上限。"},
    ...["库存","试驾","交期","联系","价格"].map(field=>({...basic,field,kind:"官方说明"}))
  ]) {
    const {lookup,calls}=setup([item]);
    assert.deepEqual(lookup.options({scope}),[]);
    assert.equal(lookup.match(selection(item)),null);
    assert.deepEqual(calls,[]);
  }
});

test("候选产生后生效的新冲突、过期或已确认条件变化，立即阻止原编号照读",()=>{
  for (const change of [{answer:"三次首保。"},{kind:"官方说明",field:"配置"},{kind:"地方补贴"}]) {
    let time=100;
    const other={...basic,id:"other",scope:{},from:120,question:basic.question.replace("？","?"),...change};
    if (other.kind==="地方补贴") other.scope={city:scope.city};
    const lookup=createMaterials({materials:[basic,other],now:()=>time});
    assert.deepEqual(lookup.options({scope}).map(o=>o.id),[basic.id]);
    assert.equal(lookup.match({...selection(basic),scope:{}}),null);
    time=120;
    assert.deepEqual(lookup.options({scope}),[]);
    assert.equal(lookup.match(selection(basic)),null);
  }
  const times=[199,200];
  const lookup=createMaterials({materials:[local],now:()=>times.shift()});
  assert.equal(lookup.options({scope}).length,1);
  assert.equal(lookup.match(selection(local)),null);
});
