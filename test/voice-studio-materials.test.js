"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {buildProfile}=require("../src/studio/materials");
const {serverFor}=require("../tools/voice-lab/server");
const {session}=require("../src/session/session");
const {setImmediate:flush}=require("node:timers/promises");
const old={tenant:"示例汽车",name:"原对练",wait:8,max:90,catalogText:"旧车 99 万",rows:[["旧车"]],products:[{name:"旧车",text:"旧车 99 万"}]};
const source={name:"样稿",revision:"rev",original:"不可混入模型的原文"};
const data={revision:"rev",knowledge:"## 云舟\n定位：五座车\n参考价：22万起\n\n## 风岚\n可选深色内饰。",references:"客户着急时少问一句。",policy:"把优惠条件单独讲清楚。"};
test("业务资料只从接通时的 Markdown 建索引，删掉旧报价后模型和本地查价同时失效",()=>{
  const a=buildProfile(old,source,data);
  const b=buildProfile(old,source,{...data,knowledge:"## 云舟\n车价暂时无法确定。"});
  assert.equal(a.products.length,2);
  assert.equal(a.rows[0][2],"22万起");
  assert.equal(b.rows[0][2],"—");
  assert.ok(b.products[0].text.includes("车价暂时无法确定"));
  assert.doesNotMatch(b.catalogText,/22万|旧车|99 万|风岚/);
  assert.equal(old.rows[0][0],"旧车");
  assert.equal(a.studioGuidance.参考话术,data.references);
  assert.doesNotMatch(a.catalogText,/着急|不可混入/);
});
test("允许跨行业整段纯文本与清空，不回填上一版资料，不截断长稿",()=>{
  const knowledge="服务时间为周一至周五，节假日另行通知。\n维修完成后先确认效果。";
  assert.ok(buildProfile(old,source,{...data,knowledge}).catalogText.includes(knowledge));
  const empty=buildProfile(old,source,{...data,knowledge:""});
  assert.equal(empty.products.length,0);
  assert.doesNotMatch(empty.catalogText,/旧车/);
  assert.throws(()=>buildProfile(old,source,{...data,revision:"rev-old"}),/版本/);
  assert.throws(()=>buildProfile(old,source,{...data,knowledge:"文".repeat(6000)}),/资料和示范/);
});
test("资料版本不匹配时拒绝出声，修复后接通，编辑稿和示例分别进入实际请求",async t=>{
  const sent=[],calls=[];
  const lab=session("lead",{profile:old,meter:{estimatedYuan:()=>0},
    fromMaterials:d=>buildProfile(old,source,d),
    speak:async(_text,_sig,emit)=>emit(Buffer.from([1,0])),
    generate:async(...args)=>{calls.push(args);return {next:"答疑",events:"回答",reply:"您主要看重什么呢？"};}
  },e=>sent.push(e));
  t.after(lab.close);
  const brief={goal:"了解意愿",opening:"您好，您有空吗？"};
  lab.receive({type:"dial",brief,materials:{...data,revision:"expired"}});
  assert.equal(sent.at(-1).type,"briefError");
  lab.receive({type:"dial",brief,materials:data});await flush();
  const id=sent.find(e=>e.type==="audio").id;
  lab.receive({type:"play",id});lab.receive({type:"done",id});
  lab.receive({type:"text",text:"我想先了解一下产品。"});await flush();
  assert.equal(calls.length,1);
  assert.ok(calls[0][5].includes(data.knowledge));assert.doesNotMatch(calls[0][5],/旧车 99 万/);
  assert.equal(calls[0][2].工作指导.参考话术,data.references);
  assert.equal(calls[0][2].工作指导.应答要求,data.policy);
});
test("新编辑器仅在工作台入口开启，旧入口不提供运营材料和改写接口",t=>{
  for (const studio of [true,false]) {
    const server=serverFor({},{studio});
    t.mock.method(server,"address",()=>({port:18764}));
    function get(url) {
      const res={writeHead(status){this.code=status;return this;},end(body){this.body=body;}};
      server.emit("request",{url,headers:{host:"127.0.0.1:18764"},method:"GET"},res);
      return res;
    }
    assert.match(get("/").body.toString(),studio?/智能体工作台/:/实时外呼对练/);
    assert.equal(get("/studio").code,studio?200:404);
    assert.equal(get("/outbound-example.local.json").code,404);
    assert.equal(get("/model-config.local.json").code,404);
    assert.equal(get("/coach").code,404);
  }
});
