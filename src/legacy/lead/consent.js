"use strict";
const {interpret}=require("../../replay/interpret");
const {normalize,cited}=require("./context");
const channels={contact:/联系|销售|顾问|对接/u,phone:/电话|来电|回电|打给|打我|打这|打现在|回拨/u,wechat:/微信|加我|加好友/u};
const single={问联系:"contact",问微信:"wechat",核对本号:"sameNumber"};
const label={contact:"联系",phone:"电话",wechat:"微信"};
const yes=/^(?:可以|好|行|没问题|同意|是|对|愿意|能|没错)(?:啊|的|呀|吧)?$/u;
const no=/^(?:不|不行|不可以|不能|不是|不愿意|不要|算了|不用|不方便|不需要)(?:了|吧|啊)?$/u;
const vague=/^(?:嗯+|哦+|啊|唔|好吧|行吧|随便|再说)$/u;
const own=/本机|接听|接电话|这个号|这个手机|当前号|这个电话|本号/u;
const allRefusal=/(?:别|不要|不用|不想|不愿|拒绝|不需要)(?:你们|再|以后|任何人|让(?:门店)?(?:销售|顾问|人|任何人)|被)*(?:联系我|联系了|联系$|回访|跟进|打扰)/u;
const refusal=/不|别|没|算了|拒绝|免了|取消|撤回|停止/u;
function requestsHangup(text) {
  // 只处理独立且明确的要求。询问、转述、条件句、同句补充均由正常理解路径处理。
  return /^(?:那|好|好的|行|嗯|请|就|你|先|赶紧)*(?:挂断|挂电话|挂了|挂)(?:电话|了|吧|啊|哈)*$/u.test(normalize(text)) && !/[?？]/u.test(text);
}

function createConsent() {
  const state={contact:"未知",phone:"未知",wechat:"未知",sameNumber:"未知",scope:"未知"};
  function apply(raw,text,previous) {
    const local=interpret(text),spoken=normalize(text);
    // 漏填许可摘录时，只接受对本句的完整复述，并继续按渠道、主动表达和反问逐项核对。
    const exact=!normalize(raw.quote) && normalize(raw.stageQuote)===spoken &&
      ["微信","电话","联系"].includes(raw.target) && !refusal.test(spoken);
    const quote=cited(text,raw.quote)?normalize(raw.quote):exact?spoken:"";
    const changing=local.changes?.includes("changeContact");
    const reported=/^(?:如果|假如|要是|你(?:们)?是说|我没说|不是说|他(?:们)?说|谁说|凭什么|为什么|为啥|难道)/u.test(spoken);
    const questioning=/[?？]$/u.test(text.trim()) && !(raw.events==="回答" && /[，,。](?:可以|行|好)吗[?？]$/u.test(text));
    const uncertain=reported || questioning || vague.test(spoken) || local.uncertain || local.hold ||
      ["提问:身份","提问:联系","半句","等"].includes(raw.events);
    // 口语会连说两三次相同的短拒绝。只折叠整句完全重复的否定，不把附和或后续改口改成授权。
    const repeated=spoken.match(/^(.+?)\1{1,2}$/u);
    const negative=no.test(spoken) || !!repeated && no.test(repeated[1]);
    const short=!uncertain && (yes.test(spoken) || negative);
    const tentative=reported || vague.test(spoken) || local.uncertain || local.hold || short;
    // 拒绝之后仍可主动问业务问题。尾部问号不能撤销前半句已经明确说出的限制。
    const statement=text.split(/[，。！；,;!]/u).slice(0,-1).map(normalize).join("");
    if (!reported && questioning && !/不是不|并非不/u.test(statement)) {
      if (allRefusal.test(statement)) state.contact="拒绝";
      else if (interpret(statement).noCallback) state.phone="拒绝";
    }
    let revoked=false;
    const target=Object.hasOwn(single,previous)?single[previous]:"";
    // “不能”只否定客户真正听到的单个问题。选择题、普通答疑及被打断的问题没有这个资格。
    if (short) {
      if (target==="sameNumber" && state.wechat==="同意") state.sameNumber=negative?"否":"是";
      else if (target==="contact" || target==="wechat") {
        if (negative) state[target]="拒绝";
        else if (raw[target]==="同意" && raw.target===label[target]) state[target]="同意";
      }
    } else if (!uncertain) {
      const retract=local.changes?.includes("retractLast") && !["纠正","质疑答复"].includes(raw.stance) ||
        raw.retract===true && quote && refusal.test(spoken);
      if (retract) {
        revoked=true;
        for (const field of Object.keys(channels)) if (state[field]==="同意") state[field]="未知";
        state.sameNumber=state.scope="未知";
      }
      const denyAll=(allRefusal.test(spoken) || raw.contact==="拒绝" && !["电话","微信"].includes(raw.target) &&
        refusal.test(quote) && /联系|打扰|跟进/u.test(quote) && !channels.phone.test(quote) && !channels.wechat.test(quote)) &&
        !/不是不|并非不/u.test(spoken);
      const denyPhone=local.noCallback && !denyAll && !/不是不|不是说不|并非不/u.test(spoken) || raw.phone==="拒绝" && channels.phone.test(quote) && refusal.test(spoken);
      const denyWechat=local.changes?.includes("declineContact") && channels.wechat.test(spoken) && !/短信/u.test(spoken) ||
        raw.wechat==="拒绝" && channels.wechat.test(quote) && refusal.test(spoken);
      if (denyPhone) state.phone="拒绝";
      if (denyWechat) state.wechat="拒绝";
      if (denyAll || raw.contact==="拒绝" && raw.target==="联系" && refusal.test(quote) &&
          channels.contact.test(quote) && !denyPhone && !denyWechat) state.contact="拒绝";
      // 有手机、复述原问题或只说明号码可用都不是要求顾问联系。
      const numberOnly=target==="sameNumber" && own.test(spoken) && !changing;
      for (const [field,pattern] of Object.entries(channels)) {
        // 有些回复只给总许可和指定对象。必须另有明确选择的原文，不能从号码可用或提及渠道反推许可。
        const direct=field==="wechat" && /用微信联系|加我微信|加我的微信/u.test(quote) ||
          field==="phone" && /用电话联系|给我打电话|打我电话/u.test(quote);
        const choice=(previous==="问渠道" || direct) && raw.target===label[field] &&
          field!=="contact" && raw.contact==="同意" && raw[field]!=="拒绝" && !refusal.test(spoken);
        if (!choice && raw[field]!=="同意" || !pattern.test(quote) || numberOnly || denyAll ||
            field==="phone" && denyPhone || field==="wechat" && denyWechat ||
            field==="contact" && (denyPhone || denyWechat) ||
            raw.target && raw.target!==label[field] ||
            /(?:有个?|装了|用过|知道|是不是)(?:手机|微信|电话)|[能可]不能|可不可以/u.test(spoken)) continue;
        if (previous!=="问渠道" && !/可以|联系|加我|加个|加下|打给|打我|给我打|回电|愿意|同意|发我|用微信|用电话|就打|打这|回拨|让.{0,5}(?:顾问|销售)/u.test(quote)) continue;
        state[field]="同意";
      }
      if (raw.scope==="资料" && quote && /资料|材料|清单|发我|发给我|配置表/u.test(quote)) state.scope="资料";
      if (state.wechat==="同意" && !changing && ["是","否"].includes(raw.sameNumber) && quote &&
          (own.test(quote) || target==="sameNumber" && raw.target==="本号")) state.sameNumber=raw.sameNumber;
    }
    if (state.contact==="拒绝" && allRefusal.test(spoken)) state.wechat=state.phone="拒绝";
    if (state.wechat!=="同意" || changing) state.sameNumber="未知";
    if (state.wechat==="拒绝" && state.phone==="拒绝") state.scope="未知";
    const continuation=["继续咨询","想收资料"].includes(raw.continueInterest) &&
      cited(text,raw.continueQuote) && normalize(raw.continueQuote).length>=3;
    return {uncertain,tentative,short,continuation,revoked,goodbye:requestsHangup(text) ||
      local.goodbye && !questioning && !reported && !/(?:别|不要|不想|不用)挂/u.test(text)};
  }
  return {state,apply};
}
module.exports={createConsent,requestsHangup};
