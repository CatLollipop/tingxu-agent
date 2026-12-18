"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {LabError}=require("../src/services/config");
const {providers}=require("../src/services/providers");
const {suggestCorrection,adoptCorrection,assessCorrectionTrial}=require("../src/studio/turn-correction");
const {modules}=require("../src/studio/prompt-modules");

const rules=Object.freeze({reply:"缺少资料可以解释原因。需要关键信息就追问。",decision:"先应答客户本轮问题。"});
const turn={
  customer:"你们能发照片吗？",previousAssistant:"您最想了解什么？",receipt:"done",hasOriginalAudio:true,
  reply:{text:"电话里发不了。您想看什么配置？",decisionTrace:{proposed:"reply",selected:"reply"}},
  history:[["我方","您最想了解什么？"]],guidance:{工作目标:"答复客户问题",工作边界:"不虚构资料"},
  result:{status:"fail",reason:"已经回答可否发照片，额外追问偏离了原问题。"}
};
const request={turn,rules,modules,expectation:"先回答能否发图，没有必要时别另外追问。"};
const proposal={kind:"rule",moduleId:"reply",reason:"原来选了答复，额外追问出现在组织话语时。",
  after:"先回答能否提供指定资料。缺少资料时可以解释原因，只有缺少影响本题的关键信息时才追问。",
  counterexample:{text:"你们能发照片吗？我想看第二排座椅的布局。",expected:"答复能否提供照片后承接第二排座椅布局需求。",
    change:"客户额外说出了资料中需要了解的内容。"}};

test("采纳只归类和设计反例，由程序逐字写入评分建议，拒绝改写或重复追加",async()=>{
  const suggestion="先说清资料能否提供，缺少必要信息时只问同题。";
  const input={...request,turn:{...turn,result:{...turn.result,suggestion}}};
  const {after,...location}=proposal;
  const generate=test.mock.fn(async()=>location);
  assert.deepEqual(await adoptCorrection({generate},input),{...location,before:rules.reply,
    after:rules.reply+"\n"+suggestion,adoptedText:suggestion});
  assert.equal(generate.mock.calls[0].arguments[2].suggestion,suggestion);
  assert.match(generate.mock.calls[0].arguments[5],/程序会逐字保存/);
  await assert.rejects(adoptCorrection({generate:async()=>({...location,after})},input),LabError);
  const duplicate=await adoptCorrection({generate},{...input,rules:{reply:suggestion}});
  assert.equal(duplicate.kind,"investigate");
});

test("基于实播和最终动作归因，只返回所选模块完整替换及一个对照反例",async()=>{
  const generate=test.mock.fn(async()=>proposal);
  const result=await suggestCorrection({generate},request);
  assert.deepEqual(result,{...proposal,before:rules.reply});
  const [stage,context,payload,,,instructions]=generate.mock.calls[0].arguments;
  assert.equal(stage,"correction");
  assert.equal(context,"");
  assert.equal(payload.turn.reply.decisionTrace.selected,"reply");
  assert.equal(payload.turn.previousAssistant,turn.previousAssistant);
  assert.equal(payload.modules.find(module=>module.id==="reply").rules,rules.reply);
  assert.match(instructions,/合并重复说明.*保留所有仍有效的岗位规则/);
  assert.ok(!Object.hasOwn(payload.modules[0],"baseline"));
  assert.match(instructions,/只改变客户本轮的一项关键条件/);
  assert.equal(generate.mock.callCount(),1);
});

test("缺少回执、缺少终稿或播放失败时可以直接定位，无需再请求模型",async()=>{
  const generate=test.mock.fn(async()=>proposal);
  for (const [receipt,area] of [["failure","system"],["missed","recognition"],["interrupted","playback"],["pending","insufficient"]]) {
    const result=await suggestCorrection({generate},{...request,turn:{...turn,receipt}});
    assert.equal(result.kind,"investigate");
    assert.equal(result.area,area);
    assert.ok(!Object.hasOwn(result,"after"));
  }
  const response={kind:"investigate",area:"system",reason:"计划和生成都支持就地答复，最终动作由校验拦下，需要核对原因。"};
  assert.deepEqual(await suggestCorrection({generate:async()=>response},request),response);
  assert.equal(generate.mock.callCount(),0);
});

test("拦截后已完整播放的待复核轮可提交话术纠正，其余待复核及原样采纳不开放",async()=>{
  const repairRejected={rule:"repair_number_evidence",reason:"答复含未核实的数字。",required:{action:"reply"},
    actual:{text:"这是未播补稿。"}};
  const guarded={...turn,reply:{...turn.reply,repairRejected},result:{status:"review",suggestion:"请复核。"}};
  const generate=test.mock.fn(async()=>proposal);
  const result=await suggestCorrection({generate},{...request,turn:guarded});
  assert.equal(result.moduleId,"reply");
  const [, ,payload,,,instructions]=generate.mock.calls[0].arguments;
  assert.deepEqual(payload.turn.repairRejected,repairRejected);
  assert.equal(payload.turn.reply.text,turn.reply.text);
  assert.match(instructions,/不能用修改提示词跳过校验/);
  const blocked=[{...guarded,receipt:"interrupted"},{...guarded,reply:turn.reply}];
  for (const testTurn of blocked) await assert.rejects(suggestCorrection({generate},{...request,turn:testTurn}),LabError);
  await assert.rejects(adoptCorrection({generate},{...request,turn:guarded}),LabError);
  assert.equal(generate.mock.callCount(),1);
});

test("不接受不变规则、越过模块范围、无差异反例和额外操作字段",async()=>{
  for (const response of [null,[],{...proposal,moduleId:"__proto__"},{...proposal,moduleId:"guard"},
    {...proposal,after:rules.reply},{...proposal,after:"条".repeat(3001)},{...proposal,after:"修改\x00规则"},
    {...proposal,counterexample:{...proposal.counterexample,text:" 你们能发照片吗 "}},
    {...proposal,counterexample:{...proposal.counterexample,expected:request.expectation}},
    {...proposal,activate:true},{kind:"investigate",area:"other",reason:"不明"}]) {
    await assert.rejects(suggestCorrection({generate:async()=>response},request),LabError);
  }
  const customer="我昨天问过市区门店的朋友能不能看十九英寸的后排座椅图片。";
  await assert.rejects(suggestCorrection({generate:async()=>({...proposal,after:"客户说「"+customer+"」时先回答。"})},
    {...request,turn:{...turn,customer}}),LabError);
});

test("未判偏离、空的期望和已撤销请求不会发送，模型收到有界证据且不带音频",async()=>{
  const generate=test.mock.fn(async()=>proposal);
  await assert.rejects(suggestCorrection({generate},{...request,expectation:" "}),LabError);
  await assert.rejects(suggestCorrection({generate},{...request,turn:{...turn,result:{status:"pass"}}}),LabError);
  await assert.rejects(suggestCorrection({generate},request,AbortSignal.abort()),{name:"AbortError"});
  assert.equal(generate.mock.callCount(),0);
  await suggestCorrection({generate},{...request,turn:{...turn,pcm:Buffer.from("客户音频不发建议模型"),
    work:{facts:"甲".repeat(8000)},history:[...Array.from({length:50},()=>["客户","一些文字"]),...turn.history]}});
  const payload=generate.mock.calls[0].arguments[2];
  assert.equal(payload.turn.history.length,14);
  assert.equal(payload.turn.work.内容截取.length,2100);
  assert.ok(!JSON.stringify(payload).includes("客户音频不发建议模型"));
});

test("真实服务请求装配为独立纠正规则阶段，有足够输出长度并保持原调用配置",async t=>{
  const bodies=[];
  t.mock.method(globalThis,"fetch",async(_url,options)=>{
    bodies.push(JSON.parse(options.body));
    return {ok:true,async json(){return {choices:[{finish_reason:"stop",message:{content:JSON.stringify(proposal)}}]};}};
  });
  const services=providers({deepseek:{provider:"deepseek",model:"fixture",url:"https://test.invalid",key:"fixture"},
    minimax:{model:"fixture"}},{record(){}});
  assert.deepEqual(await suggestCorrection(services,request),{...proposal,before:rules.reply});
  await services.generate("advisor","",{},undefined,null,"原有培养");
  assert.ok(bodies[0].max_tokens>=3000);
  assert.deepEqual(bodies[0].thinking,{type:"disabled"});
  assert.equal(bodies[0].messages.length,2);
  assert.equal(bodies[1].max_tokens,320);
});

const sampleVerdicts={original:{before:"misses",after:"meets",reason:"建议版只回答了能否提供图片。"},
  counterexample:{before:"meets",after:"misses",reason:"建议版漏答客户明确问到的座椅布局。"}};
const sampleReplay={moduleId:"reply",turn,expectation:request.expectation,counterexample:proposal.counterexample,
  original:{before:{text:turn.reply.text,audio:"原版语音文件"},after:{text:"电话里暂时发不了图片。"}},
  contrast:{before:{text:"电话里暂时发不了图片。第二排布局我这里没有资料。"},after:{text:"电话里暂时发不了图片。"}}};

test("两段按各自的期望盲审，复核反例漏掉明确需求时保留失败结论",async()=>{
  const generate=test.mock.fn(async()=>sampleVerdicts);
  assert.deepEqual(await assessCorrectionTrial({generate},sampleReplay),sampleVerdicts);
  const [stage,,input,,,instructions]=generate.mock.calls[0].arguments;
  assert.equal(stage,"correction");
  assert.match(instructions,/必须用本轮答复承接该需求/);
  assert.equal(input.original.expected,request.expectation);
  assert.equal(input.counterexample.expected,proposal.counterexample.expected);
  assert.equal(input.shared.previousAssistant,turn.previousAssistant);
  assert.ok(!Object.hasOwn(input.original.before,"audio"));
  assert.ok(!Object.hasOwn(input,"rules"));
});

test("缺少反例结论、评分证据或可归因的执行结果不能通过评审",async()=>{
  for (const response of [{original:sampleVerdicts.original},
    {...sampleVerdicts,counterexample:{...sampleVerdicts.counterexample,after:"pass"}},
    {...sampleVerdicts,activate:true},{...sampleVerdicts,original:{...sampleVerdicts.original,reason:""}}])
    await assert.rejects(assessCorrectionTrial({generate:async()=>response},sampleReplay),LabError);
  const generate=test.mock.fn(async()=>sampleVerdicts);
  await assert.rejects(assessCorrectionTrial({generate},{...sampleReplay,moduleId:"review"}),/均需生成可核对的评分/);
  await assert.rejects(assessCorrectionTrial({generate},{...sampleReplay,original:{before:{},after:sampleReplay.original.after}}),LabError);
  assert.equal(generate.mock.callCount(),0);
  const grade={status:"fail",reason:"未依据本轮客户原话。"};
  const rated=pair=>({before:{...pair.before,score:grade},after:{...pair.after,score:{...grade,status:"pass"}}});
  await assessCorrectionTrial({generate},{...sampleReplay,moduleId:"review",original:rated(sampleReplay.original),contrast:rated(sampleReplay.contrast)});
  assert.equal(generate.mock.calls[0].arguments[2].original.before.score.status,"fail");
});

test("再提议时保留上次未达标的有界规则和答复，支持定位反例而不覆盖现行规则",async()=>{
  const generate=test.mock.fn(async()=>proposal);
  const previousTrial={rule:"有缺失时只答能否提供。",original:{reply:"现在发不了。",verdict:sampleVerdicts.original,
    audio:"上段试跑音频"},counterexample:{...proposal.counterexample,reply:"现在发不了。",verdict:sampleVerdicts.counterexample}};
  const value=await suggestCorrection({generate},{...request,previousTrial});
  assert.equal(value.before,rules.reply);
  const payload=generate.mock.calls[0].arguments[2];
  assert.equal(payload.previousTrial.counterexample.verdict.after,"misses");
  assert.equal(payload.previousTrial.rule,previousTrial.rule);
  assert.ok(!Object.hasOwn(payload.previousTrial.original,"audio"));
});
