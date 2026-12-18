"use strict";

const prompt=require("../../shared/prompt").promptFor(__filename);
const {LabError}=require("../../services/config");
const {checkPlan}=require("../advisor");
const {interpret}=require("../../replay/interpret");
const {catalogAnswer,subjectAnswer}=require("./catalog");
const {termsAnswer}=require("./terms");
const {createSelection,choiceRequest,named,key:modelName}=require("./selection");
const {checkLeadFacts}=require("./facts");
const {createContext,storeOffer,continueWork,clean,normalize,cited}=require("./context");
const {createConsent,requestsHangup}=require("./consent");
const {brandPolicy}=require("./brand");

const questions={
  问微信:prompt("wechat"),
  问渠道:prompt("channel"),
  核对本号:prompt("number")
};
const allowed=new Set([...Object.keys(questions),"问意向","问联系","答疑","结束","等待"]);
const validTopic=/^(?:回答|等|半句|提问:(?:车型|配置|价格|优惠|金融|置换|库存|提车时间|门店|身份|联系|其他))$/u;
const unsafe=/(?:已|稍后|马上|这就|我会|我让|我帮|会有|会让|一定|保证).{0,14}(?:发|预约|安排|登记|转交|通知|备注|添加|加您|加你|联系|回电|打电话)|(?:留|告诉|报|提供|说一下|发给我).{0,6}(?:号码|手机号|微信号|地址)|(?:邀|来|到|去|进).{0,2}店.{0,6}(?:体验|看车|试驾|看看)|[<>{}@\n]|\d{6,}/u;
const purposes={问联系:"征询门店联系许可",问微信:"征询顾问加微信",问渠道:"确认联系渠道",核对本号:"核对微信能否用本号",答疑:"回应当前问题",结束:"礼貌结束",等待:"等客户继续说"};
const fallbackProfile={tenant:"云港汽车",products:[],catalogText:"暂无产品资料"};

function topicOf(value) {
  // 兼容模型用数组表示「回答并提问」，不能把两个不同的问题当成一个已经答过。
  const parts=Array.isArray(value)?value:[value];
  if (!parts.every(x=>typeof x==="string")) return;
  const events=parts.flatMap(x=>x.split(/[;；]/u)).map(x=>x.trim().replace("：",":"));
  if (events[0]==="回答" && events[1]?.startsWith("提问:")) events.shift();
  if (events.length===1 && validTopic.test(events[0])) return events[0];
}

// 目录有时只有带年款或后缀的车型。用户只说共用车系名时，不能替客户挑第一条报价。
function ambiguousSeries(profile,input) {
  const line=modelName(input.客户本句);
  const names=profile.products.map(p=>modelName(p.name));
  if (named(profile,input.客户本句).length) return;
  for (const name of names) {
    const family=name.replace(/^\d{2,4}款/u,"").match(/^[\p{Script=Han}]{2,}/u)?.[0];
    if (!family || !line.includes(family) || profile.tenant.includes(family)) continue;
    const choices=profile.products.filter((_,i)=>names[i].includes(family));
    if (choices.length<2) continue;
    if (input.通话.some(([who,text])=>who==="客户" &&
        choices.some(p=>modelName(text).includes(modelName(p.name))))) continue;
    return choices.length===2?"您想了解的是"+choices.map(p=>p.name).join("，还是")+"？":
      "这个系列有好几款，您想了解的是哪一款？";
  }
}

function createLead(services) {
  const profile=services.profile||fallbackProfile;
  const opening=prompt("opening").replaceAll("{{品牌}}",()=>profile.tenant);
  // 旧脚本的进店、试驾、城市采集和办理流程不再作为这个岗位的目标注入。
  const policy=profile.salesPolicy||"";
  const style=policy.includes("## 业务流程")?policy.split("## 业务流程")[0].trim():"";
  const brief=[style,prompt("system").replaceAll("{{品牌}}",()=>profile.tenant),prompt("catalog"),profile.catalogText,
    prompt("check")].join("\n");
  const journey=createContext(),selection=createSelection(profile),brand=brandPolicy(profile);
  const {state,apply}=createConsent();
  // 仅在接通前接收一次。示范与真实客户发言分开，开场白由既有播放回执进入历史。
  // 只有默认开场能确定问的是购车意向，自定义开场后的裸短答不能替客户确认任何许可。
  let guidance;
  function guide({goal,style,boundary,examples}) {
    guidance=Object.freeze({工作目标:goal,沟通风格:style,工作边界:boundary,示范:examples,...profile.studioGuidance});
  }
  let buy="未知",lastQuestion="",lastTopic="",sent=null,customerTurns=0,proposedWork="",followUp="";
  const asked=new Set(),modelChecks=new Set();
  function heard(who,text) {
    // 未开始播放、被打断、未收回执的拟答都不能给下一句短答提供授权依据。
    selection.observe(who,text,sent);
    if (who==="听序" && sent?.text===text && sent.confirmModel) modelChecks.add(sent.product);
    lastTopic=who==="听序" && sent?.text===text?sent.topic:"";
    lastQuestion=who==="听序"?(text===opening?"问意向":sent?.text===text?sent.action:""):"";
    if (lastQuestion) asked.add(lastQuestion);
    if (lastQuestion==="问联系") proposedWork=sent.work;
    if (who==="客户") customerTurns++;
    sent=null;
  }
  function progress() {
    const values=["购车"+buy];
    if (state.contact!=="未知" || state.wechat==="未知" && state.phone==="未知")
      values.push(state.contact==="未知"?"顾问联系待确认":"顾问联系"+state.contact);
    if (state.wechat!=="未知" || state.phone==="拒绝") values.push("微信"+state.wechat);
    if (state.phone!=="未知") values.push("电话"+state.phone);
    if (state.sameNumber!=="未知") values.push(state.sameNumber==="是"?"微信本号已确认":"微信非本号");
    if (state.scope==="资料") values.push("仅限资料");
    return values.join(" · ");
  }
  async function plan(input,signal,preview) {
    if (requestsHangup(input.客户本句)) return {move:"交流",events:"回答",cue:"要求挂断",reply:"",
      lead:{events:"回答",next:"结束"}};
    if (!customerTurns && interpret(input.客户本句).greeting)
      return {move:"交流",events:"回答",cue:"接续开场",reply:"这次来电，想了解您最近有没有看车的打算。",
        lead:{events:"回答",next:"答疑"}};
    const request={整通记忆:journey.snapshot(),选车进度:selection.snapshot(),本通进度:progress(),已完整问过:[...asked],上个完播问题:lastQuestion||"无",
      未完事项:input.未完事项,通话:input.通话,本句声音:input.本句声音,客户本句:input.客户本句};
    let instructions=brief;
    if (guidance) {
      request.工作指导=guidance;
      instructions+="\n"+prompt("guidance");
    }
    const ask=payload=>services.generate("advisor","",payload,signal,null,instructions);
    const parse=value=>{
      let event=topicOf(value?.events);
      // 模型有时把查询类型放在对象或单元素列表里。只恢复类型，金额和选项仍取自目录。
      if (value?.query && typeof value.query==="object")
        value={...value,query:value.query.query||value.query.type};
      if (Array.isArray(value?.terms) && value.terms.length===1) value={...value,terms:value.terms[0]};
      if (!event && typeof value?.events==="string" && !value.reply && /^[^{}<>\n]{4,80}[。？?！]$/u.test(value.events)
          && ["等待","答疑"].includes(value.next) && cited(input.客户本句,value.stageQuote) &&
          ![value.contact,value.phone,value.wechat].some(x=>x==="同意" || x==="拒绝")) {
        // 个别服务把接话正文填入了事件字段。只恢复成普通交流，不赋予收尾或许可权限，正文照常校验。
        const {stageQuote,stance,facts,need,events,stage}=value;
        value={events:"回答",next:"答疑",reply:events,stageQuote,stance,facts,need,stage};
        event="回答";
      }
      // 有效目录查询即使缺少动作也能回答。保留有原话支持的购车意向，不从不完整结果恢复渠道授权。
      if (event?.startsWith("提问:") && !value.next && (value.query || value.terms) && cited(input.客户本句,value.queryQuote || value.stageQuote))
        value={events:event,next:"答疑",terms:value.terms,query:value.query,queryQuote:value.queryQuote,other:value.other,
          unsupported:value.unsupported,stage:value.stage,stageQuote:value.stageQuote,need:value.need,facts:value.facts,
          stance:value.stance,buy:value.buy,buyQuote:value.buyQuote};
      if (!allowed.has(value?.next) || !event)
        throw new LabError(prompt("invalidAction"));
      if (event==="提问:身份" && /加.{0,4}微信|微信|联系我/u.test(input.客户本句)) event="提问:联系";
      const text=input.客户本句;
      // 服务有时把主动选渠道也标为咨询。反问、疑问和转述不能按主动许可处理。
      const contactStatement=event==="提问:联系" && cited(text,value.quote) &&
        !/[?？]|谁|为什么|哪位|怎么|能不能|是不是|请问|你是说|你说的/u.test(text) &&
        [value.contact,value.wechat,value.phone].some(v=>v==="拒绝" || v==="同意");
      if (contactStatement) event="回答";
      if (event==="回答" && value.query && cited(text,value.queryQuote)) event="提问:车型";
      // 资料能解决的问题先确定询问对象。话题不清时不能让模型代填一个门店需求。
      const clarifyScope=(reply,cue)=>({events:"提问:其他",lead:{...value,events:"提问:其他",gap:"待澄清"},
        move:"交流",reply,clarify:true,cue,tone:"认真",product:0,invite:""});
      if (!value.stop && !value.quote && value.next==="答疑" && !/不打扰|打电话|联系|微信|挂断/u.test(text) &&
          /密码|验证码|支付口令/u.test(text) && /账号|帐户|账户|密码|验证码|口令/u.test(clean(value.need)+clean(value.reply))) {
        // 旁人说话也可能进入终稿。凭证与购车无关，不追问，也不把它写入客户的选车条件。
        return {events:"回答",lead:{events:"回答",next:"答疑"},move:"交流",tone:"认真",cue:"不采集账号信息",
          reply:"账号的事情我这里处理不了，您不用在电话里提供这些信息。"};
      }
      if (event.startsWith("提问:") && lastTopic==="提问:优惠" &&
          /其他|别的|另外|还有/u.test(text) && !/优惠|补贴|车|换一|版本|权益|配置|置换|价格|SUV|MPV|现货|联系|门店|其他问题/iu.test(text))
        return clarifyScope("您是想问这款车还有哪些优惠，还是想再看看其他车型？","核对追问范围");
      if (event==="提问:提车时间" && /上市/u.test(request.整通记忆.当前需要) &&
          !interpret(text).topics.includes("delivery") && !/交付|到货|能拿到|能开走/u.test(text))
        return clarifyScope("您问的是上市时间，还是多久能提车？","核对时间含义");
      if (["提问:身份","提问:其他","提问:联系"].includes(event) &&
          /号码|手机号|电话/u.test(text) && /来源|哪.{0,6}(拿|得|知|来|有)|怎么.{0,5}(拿|得|知|来|有)/u.test(text+clean(value.need)))
        return {events:"提问:其他",lead:{...value,events:"提问:身份",gap:"仅了解"},move:"交流",
          reply:"抱歉，我这里查不到您的号码是从哪里来的。",cue:"号码来源未知",tone:"认真",product:0,invite:""};
      // 先辨明客户要看的是谁家的车，避免把“其他品牌”改写成“本品牌换一款”。
      const scoped=(line,cue)=>({...clarifyScope(line,cue),events:event==="提问:身份"?"提问:其他":event,
        lead:{...value,events:event,gap:"仅了解"}});
      const scope=brand.beforeQuery(value,event,request);
      if (scope) return scoped(scope.reply,scope.cue);
      const alternative=choiceRequest({...value,events:event},request);
      if (alternative) {
        value=alternative;
        event=value.events;
      }
      if (event==="回答" && value.gap==="需门店" && cited(text,value.basis)) {
        const single=interpret(text).topics;
        const field=single.length===1 && {stock:"库存",delivery:"提车时间",store:"门店",price:"价格"}[single[0]];
        if (field) event="提问:"+field;
      }
      // 只有客户说要等或话没说完才静默。模型也可能在「回答」之后建议等客户表态。
      const raw=continueWork({...value,events:event,next:value.next==="等待" && event==="回答"?"答疑":value.next},request);
      let reply=clean(raw.reply);
      const inquiry=raw.events.startsWith("提问:");
      let subject=selection.resolve(raw,text);
      // 上句停在“最新的……”时没有完播的车型。只有相邻两段都是客户说的、
      // 明确指向最近上市且本句继续问资料时，才沿用同一个目录查询。
      const [speaker,fragment]=input.通话.at(-1)||[];
      if (!subject.product && !subject.multiple && speaker==="客户" && /最新/u.test(fragment) &&
          /最新/u.test(clean(raw.need)) && !raw.other && !raw.stop &&
          ["提问:配置","提问:优惠","提问:价格"].includes(event) && /这|那|它/u.test(text)) {
        const latest=catalogAnswer({events:"提问:车型",query:"最新上市",queryQuote:fragment},profile,
          {...request,客户本句:fragment});
        if (latest?.resolved) subject={product:profile.products.find(p=>p.id===latest.id)};
      }
      // 客户说了一个目录没有直接命中的名字。模型同时给出猜测和全系查询时，先核对名字。
      // 单独的问题才有后续确认资格，不能把“您说的是某款吧”当成客户已经确认过。
      const spokenModel=clean(raw.facts?.车型);
      const inferred=profile.products.find(p=>p.id===Number(raw.product));
      const identify=(p,prefix="")=>{
        if (modelChecks.has(p.id)) return clarifyScope(prefix+"车型还没对上，先不按猜测的车来判断。","车型仍待核对");
        const check=clarifyScope(prefix+"您说的是"+p.name+"吗？","核对车型");
        return {...check,events:inquiry?event:check.events,product:p.id,clarify:false,conditional:true,confirmModel:true};
      };
      if (["提问:车型","回答"].includes(event) && raw.next==="答疑" && !raw.stop && !raw.other &&
          inferred && cited(text,spokenModel) && !named(profile,text).length &&
          !/^(?:这|那|该|它|他|SUV|MPV|FUV|轿车|混动|纯电)/iu.test(spokenModel) &&
          (raw.gap==="待澄清" || /确认|辨认|哪款|哪一款/u.test(clean(raw.need))) &&
          (raw.query==="选一款" || /[?？]/u.test(reply))) return identify(inferred);
      if (subject.conditional && raw.gap==="需门店" && !raw.stop &&
          (["提问:库存","提问:提车时间"].includes(event) || named(profile,raw.help).includes(subject.product))) {
        if (inquiry || cited(text,raw.basis) && normalize(raw.basis).length>=3)
          return identify(subject.product,event==="提问:库存"?"我这里查不到实时库存。":"");
        // 旧回包沿用之前的问题时，不再拿它追问车名或推进联系人。
        if (value.next==="等待") return {events:"半句",lead:{...raw,events:"半句",gap:"待澄清"},
          move:"交流",reply:"",cue:"等客户继续",tone:"自然",invite:""};
        return clarifyScope("好，实车情况还得等车型对上才能确定。","保留核实事项");
      }
      // 目录中没有客户点名的年款时，不能退回同名基础款报价。
      const year=modelName(text).match(/(?:^|\D)(?:20)?(\d{2})款/u)?.[1];
      if (year && inquiry && subject.product && /车型|配置|优惠|置换|价格/u.test(event) &&
          !modelName(subject.product.name).includes(year+"款") && !raw.other)
        return clarifyScope("我还没对上您说的年款，您方便说一下完整的车型吗？","年款需要确认");
      // 客户在问具体车型时，单车属性优先于模型顺带生成的全系查询。
      const answer=subjectAnswer(raw,profile,request,subject)||catalogAnswer(raw,profile,request);
      if (answer) return {events:answer.events||event,lead:{...raw,events:answer.events||event,gap:"仅了解"},move:"交流",reply:answer.reply,
        product:answer.id||0,recommendation:answer.resolved,evidence:answer.evidence,cue:"核对车型资料",tone:"自然",invite:""};
      const terms=!ambiguousSeries(profile,input) && termsAnswer(raw,profile,request,subject.product);
      if (terms) {
        const question=terms.events,conditional=subject.conditional && terms.reply.includes(subject.product.name);
        // 客户刚听过参考价又追问落地总价时，只说还缺的核算，避免把同一串数字念第二遍。
        let line=conditional?"如果您指的是"+subject.product.name+"，"+terms.reply.replace(subject.product.name+"的",""):terms.reply;
        if (terms.needsDealer && question==="提问:价格" && !conditional &&
            input.通话.some(([who,s])=>who==="听序" && s.includes(subject.product.name) &&
              terms.evidence.some(q=>s.includes(q)))) line="落地总价还得门店核算。";
        const lead={...raw,events:question,gap:terms.needsDealer && !conditional?raw.gap:"仅了解"};
        return {events:question,lead,move:"交流",reply:line,product:terms.id,conditional,needsDealer:terms.needsDealer,
          recommendation:terms.resolved && !conditional,evidence:terms.evidence,cue:"核对车型政策",tone:"自然",invite:""};
      }
      if (subject.multiple && (["提问:价格","提问:置换","提问:优惠"].includes(event) ||
          event==="回答" && /多少钱|价格|优惠|置换/u.test(text) && /[?？]/u.test(text)) &&
          !raw.query && !/哪个|哪款|比较|区别|分别|都/u.test(text))
        return {events:event,lead:raw,move:"交流",reply:"您想先问哪一款呢？",clarify:true,
          cue:"核对所指车型",tone:"认真",product:0,invite:""};
      if (event==="回答" && /[?？]$/u.test(text) && value.stageQuote && cited(text,value.stageQuote) &&
          !value.quote && (Number(value.product) || /【/u.test(clean(value.reply))))
        throw new LabError(prompt("question"));
      if (raw.query && !reply && inquiry)
        throw new LabError(prompt("query"));
      const product=inquiry?Number(raw.product)||0:0;
      // 本岗位没有实时库存来源。客户只问现车时，避免先肯定车型存在、后否定能查库存造成歧义。
      if (event==="提问:库存" && raw.gap==="需门店" && !/【/u.test(reply) &&
          !/[？?]/u.test(reply) && interpret(text).topics.length<=1)
        reply="我这里查不到实时库存。";
      // 本岗位只有车型资料，不能以门店名义承诺服务或自行推测异常情况下门店会如何处置。
      if (/(?:我们|门店|店里|销售|顾问)(?:肯定|一定|绝对|一般|通常)?(?:不会|会|允许|同意|保证|负责)(?!需要|有可能)/u.test(reply.replace(/【[^】]*】/gu,"")))
        reply="门店具体会怎么处理，我这里没有依据，不能替他们答应。";
      if (raw.gap==="需门店" && !/【/u.test(reply) && /接待|到店|试驾|排期/u.test(clean(raw.help)))
        reply=reply.replace(/^(?:没问题|可以的?|当然可以|行的?)[，,。！!](?:不过|但是)?/u,"");
      // 通道问题必须与送入播放队列的动作一一对应，不能让自由回答夹带第二份征询或办理承诺。
      if (!inquiry && ["结束","问渠道","核对本号","问微信"].includes(raw.next) &&
          (raw.quote || raw.next==="结束")) reply="";
      reply=reply.split(/(?<=[。！？?!])/u).filter(s=>{
        if (!/[？?]/u.test(s)) return true;
        return event!=="提问:联系" && !/顾问|销售|对接|联系|加您|加我|微信|手机号|回电|打电话|让门店/u.test(s);
      }).join("");
      const clarify=inquiry && !["提问:联系","提问:身份","提问:其他","提问:门店"].includes(event) &&
        ambiguousSeries(profile,input);
      if (clarify) return {events:event,lead:raw,move:"交流",reply:clarify,clarify:true,
        cue:"车系对应多个版本",tone:"认真",product:0,invite:""};
      if (brand.redirects(reply)) return scoped(brand.recover(request),"限定本品牌推荐");
      // 顾问提问单列，在许可检查之后才合成。针对明确咨询复用车型、版本与数字核查。
      if (/转写|转译|ASR|识别(?:稿|结果|出入)|提示词|模型判断|我(?:可以|会|来|这就|帮您|给您){1,3}(?:查|预约|安排|核实|确认门店)/iu.test(reply) ||
          /(?:联系您|加您|加微信|给您打|顾问跟您|销售跟您)[^。！？]*[？?]/u.test(reply))
        throw new LabError(prompt("irrelevant"));
      if (unsafe.test(reply) || /(?:加您|加我|加个|加下|加一下).{0,3}微信|电话联系|微信联系/u.test(reply) && /[?？]/u.test(reply))
        throw new LabError(prompt("unauthorized"));
      if (!inquiry && (Number(raw.product) || /【|】|[0-9]+万/u.test(reply) ||
          profile.products.some(p=>reply.includes(p.name)))) {
        // 去掉客户没问的产品介绍，但保留中间已提出的需求澄清，不要求它恰好在最后一句。
        reply=reply.split(/(?<=[。！？?!])/u).findLast(s=>/[?？]$/u.test(s) &&
          !/[【】]|[0-9]+万|标配/u.test(s))||"";
      }
      if (!reply && !inquiry && raw.next==="答疑" && raw.stance==="顾虑" &&
          request.整通记忆.有效条件.预算 && cited(text,raw.facts?.顾虑) && /贵|预算/u.test(raw.facts.顾虑))
        reply="明白，刚才那款还是贵了，咱们先不考虑它。";
      checkLeadFacts({...raw,product,reply},profile,{...request,本轮资料:profile.catalogText});
      if (inquiry && !reply && raw.gap==="需门店" && ["提问:库存","提问:提车时间","提问:门店"].includes(event))
        reply="这个得由当地门店核实。";
      if (inquiry && !reply) throw new LabError(prompt("noAnswer"));
      const base=reply && inquiry && (product || !["提问:其他","提问:联系"].includes(raw.events))?
        checkPlan({...raw,product,reply,invite:"",move:"交流"},profile,"answer",{...input,本轮资料:profile.catalogText}):
        // 解释联系流程不创建「办理联系」的待办，仍由原始语义决定是否可以提问。
        {reply,events:raw.events==="提问:联系"?"回答":raw.events,product:0,move:"交流",invite:""};
      return {...base,lead:raw,cue:clean(raw.cue).slice(0,16),tone:["温和","认真","轻快"].includes(raw.tone)?raw.tone:"自然"};
    };
    const raw=await ask(request);
    try {return parse(raw);}
    catch (err) {
      if (preview || signal.aborted || !(err instanceof LabError)) throw err;
      const retry=await ask({...request,重拟要求:err.message+
        " "+prompt("retry")});
      // 重拟只修答复，不能无意间把客户的提问改写成普通回答或为其补出许可。
      const prior=topicOf(raw?.events);
      const corrected={...retry};
      if (prior?.startsWith("提问:") && topicOf(retry?.events)==="回答") corrected.events=prior;
      for (const field of ["phone","wechat","contact","sameNumber","scope","quote","target","retract","stop","stopQuote"]) {
        if (prior) corrected[field]=raw[field];
      }
      try {return parse(corrected);}
      catch (error) {
        if (!(error instanceof LabError)) throw error;
        // 资料被拦截不应让客户重说需求；有疑问的授权不接受，只保留可核对的限制。
        const events=topicOf(raw?.events)||"回答";
        const safe={...raw,events,next:"答疑",sameNumber:"未知"};
        for (const key of ["contact","wechat","phone"]) if (safe[key]==="同意") delete safe[key];
        return {move:"交流",events,cue:"答复待核",tone:"认真",
          reply:"这点我还没法确认，得以门店核实的结果为准。",warning:error.message,lead:safe};
      }
    }
  }
  function compose(plan,text,previous,answer) {
    const raw=plan.lead;
    const prior=journey.snapshot();
    const stop=journey.update(raw,text);
    selection.commit(raw,text);
    const {short,tentative,uncertain,continuation,goodbye,revoked}=apply(raw,text,previous);
    const purchase=raw.buyQuote || (previous==="问意向" && !/微信|联系|电话|顾问|销售/u.test(clean(raw.quote))?raw.quote:"");
    if (cited(text,purchase) && (!short || previous==="问意向") && raw.stance!=="暂不了解" &&
        !/微信|联系|电话|顾问|销售/u.test(purchase) &&
        (["初看","有意"].includes(raw.buy) || raw.buy==="无意" && stop==="无购车计划")) buy=raw.buy;
    const context=journey.snapshot();
    const candidate=storeOffer(raw,text,context,prior);
    const offer=candidate && brand.supportsTask(candidate.可协助,context.有效条件,text)?candidate:undefined;
    const inquiry=raw.events.startsWith("提问:");
    const channelChosen=state.wechat==="同意" || state.phone==="同意";
    const declined=state.contact==="拒绝" || state.wechat==="拒绝" && state.phone==="拒绝";
    const open=Object.values(state).every(v=>v==="未知");
    const scopedWechat=state.phone==="拒绝" && state.wechat==="未知" && continuation &&
      !asked.has("问微信") && !declined;
    const complete=state.phone==="同意" || state.sameNumber!=="未知";
    if (previous==="问联系" && (state.contact==="同意" || channelChosen)) followUp=proposedWork;
    if (declined || revoked || state.scope==="资料" || state.sameNumber==="否") followUp="";
    let action="答疑",line=clean(answer);
    if (goodbye || declined || stop && !scopedWechat && !(short && previous==="核对本号")) action="结束";
    else if (plan.clarify || plan.warning || ["提问:身份","提问:联系"].includes(raw.events)) action="答疑";
    else if (complete) action="结束";
    else if (state.wechat==="同意" && !asked.has("核对本号")) action="核对本号";
    else if (scopedWechat) action="问微信";
    else if (state.phone==="拒绝" && !channelChosen) {
      if (!inquiry && (!line || raw.next==="结束")) line="明白，您不希望再接到电话。";
    } else if (state.wechat==="拒绝") action="结束";
    else if (state.contact==="同意" && !channelChosen && !asked.has("问渠道")) action="问渠道";
    else if (open && offer && !asked.has("问联系") && !tentative) action="问联系";
    else if (raw.next==="结束" && revoked) action="结束";
    if (action==="问微信" && raw.continueInterest==="想收资料") state.scope="资料";
    const ending=action==="结束";
    let question=action==="问联系"?offer.ask:questions[action];
    if (action==="问微信" && state.scope==="资料") question="方便让门店顾问用微信只发您要的资料吗？";
    if (ending) {
      const limit=declined?"明白，那就不打扰您了。":
        state.phone==="拒绝" && !channelChosen?"明白，您不希望再接到电话。":
        state.sameNumber==="否"?"明白，这个号码加不上微信。":
        state.wechat==="同意" && state.scope==="资料"?"明白，只用微信发资料。":
        state.wechat==="同意"?"明白，您选的是微信。":
        state.phone==="同意"?"好，您选的是电话。":"好的，";
      const detail=inquiry && !goodbye?line.replace(/[^。！？?]*[?？]/gu,""):"";
      line=(detail||limit)+"谢谢您接听，再见。";
    } else if (question) {
      if (action==="问联系" && plan.needsDealer) {
        if (raw.events==="提问:置换") line="这还要看旧车的情况。";
        if (raw.events==="提问:价格" && line==="落地总价还得门店核算。") line="落地总价我没法直接确定。";
      } else if (action==="问联系" && !plan.evidence?.length) {
        // 已经在问句里讲清核实事项，避免正文再讲几遍同一限制。
        const first=line.split(/(?<=[。！？?!])/u)[0];
        if (/查不到|无法|没有实时|不确定|没法/u.test(first)) line=first;
        else if (!inquiry) line="";
        else if (line.length>20 && /核实|门店确认|当地确认|需要确认/u.test(line)) line="";
      }
      if (!inquiry && (action!=="问联系" || /[？?]|微信|联系|顾问|再见/u.test(line))) line="";
      if (line.length+question.length<=85 && !/[？?]/u.test(line)) line+=question;
      else action="答疑";
    }
    if (!ending && !question)
      line=line.split(/(?<=[。！？?!])/u).filter(s=>!/再见|先不打扰|不打扰您/u.test(s)).join("");
    if (!line && !ending && !question) {
      if (offer && asked.has("问联系") && !tentative)
        line="明白，还需要"+offer.可协助+"，这件事现在还没确认。";
      else if (raw.stance==="暂不了解" || customerTurns===1 && !asked.size)
        line="这次来电，是想了解您近期有没有看车的打算。";
      else if (raw.gap==="暂缓" && !short) line="好，您先考虑。";
      else if (raw.stance==="顾虑" && !context.有效条件.预算 && context.有效条件.顾虑)
        line="您觉得怎样比较合适呢？";
      else if (raw.facts?.预算 && context.有效条件.预算) line="好，选车时我会把您说的预算考虑进去。";
    }
    if (!line) line=previous==="问渠道" && short?"您更方便用哪种方式呢？":
      short || uncertain?"您接着说，我在听。":"您想先弄清楚哪一点呢？";
    sent={text:line,topic:plan.events,product:plan.product,clarify:plan.clarify,conditional:plan.conditional,confirmModel:plan.confirmModel,
      action:question && line.endsWith(question)?action:"",work:offer?.可协助};
    services.audit?.({journey:context,offer,previous,action,question:sent.action,state:{...state,buy},ending});
    return {text:line,ending,info:purposes[action]+(plan.cue?" · "+plan.cue:"")};
  }
  return {opening,guide,plan,heard,progress,compose,previous:()=>lastQuestion,followUp:()=>followUp};
}
module.exports={createLead};
