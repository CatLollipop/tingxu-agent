"use strict";
const {ReferenceConfigError}=require("../studio/reference-config-error");

const heading="## 联系许可范围";
const scopes=["顾问电话","门店微信"];
const adviser="(?:门店(?:的?(?:销售(?:顾问|人员)?|顾问|工作人员|人员|人))?|店里(?:的?(?:销售|顾问|人))?|销售(?:顾问|人员)?|顾问)";
const customer="(?:我|咱|本人)";
const permission="(?:可以|行|好|好的|愿意|同意|接受|请|麻烦|劳烦|让|叫|找|要|能不能|能|帮我|你让|您让|你叫|您叫|你帮我让|您帮我让|那就|那|就让)";
const number="(?:(?:现在|稍后|回头|先|晚点|再|直接|改天|随后|方便时|有空时|用这个号码|用本号|用当前号码))*";
const mobile="(?:(?:联系|给)(?:一下)?(?:我|本人|咱)?(?:打|来|回)?(?:个)?电话|(?:给(?:我|本人))?(?:打|来|回)(?:个)?电话|(?:打|回)给我|回电|(?:用)?电话联系(?:我|本人)?)";
const wechat="(?:(?:加(?:一下|个|一下我的)?(?:我|本人的?|我用的)?(?:的)?微信)|(?:通过|用)微信联系(?:我|本人)?|微信上加我|微信联系我)";
const particle="(?:吧|啊|呀|呗|啦|了|吗|么|就行|也行|都行|就好|就可以|可以的)*";
const direct=(action)=>new RegExp(
  "^(?:"+customer+")?(?:"+permission+")+"+adviser+"(?:来|来给|帮我|给我)?"+number+action+particle+"$","u");
const firstPerson="^(?:"+permission+")*"+customer+"(?:可以|愿意|接受|会|就|先|能)*";
const wait="等(?:着|一下|候)?";
const receive="(?:接听|接)";
const incoming="(?:电话|回电|来电|打电话)";
const phoneSubject=new RegExp(firstPerson+"(?:"+wait+adviser+"(?:来|的|给我)?"+incoming+
  "|"+receive+adviser+"(?:的|打来的)?(?:电话|来电))"+particle+"$","u");
const phoneReference=new RegExp(firstPerson+wait+"(?:他|她|他们|那位)(?:来|的)?"+incoming+particle+"$","u");
const directPhone=direct(mobile),directWechat=direct(wechat);
const offeredContact=new RegExp(adviser+"(?:来|会|帮|先|稍后|按[^。！？!?，,；;]{1,20}){0,3}(?:(?:给您|给你)(?:打电话|回电)|联系您|联系你|给您来电|回电|电话联系)","u");
const stopWords=/(?:但|不过|算了|不用|不要|不必|别|不想|不愿|不接受|不能|不会|暂不|没必要|不联系|不加)/u;
const courtesy=/^(?:谢谢(?:您|你)?|麻烦(?:您|你)?了|好的?|嗯|行|可以)$/u;
const refusedPhone=/(?:别|不要|不用|不接受|拒绝|别再|不必|不能再|不想)(?:让|接|再|给我|让他|让销售|让顾问|让门店)*(?:打(?:个)?电话|回电|来电|电话联系|电话)|(?:电话|回电)(?:的话)?(?:就|先|暂时)?(?:别|不要|不用|不必)(?:打|联系|回|了)?/u;
const refusedWechat=/(?:别|不要|不用|不接受|拒绝|不必|不想)(?:再|给我|让他|让销售|让顾问|让门店)*(?:加(?:我)?微信|用微信联系|微信联系)|微信(?:就)?(?:别|不要|不用|不必)(?:再)?加/u;
const assent=/^(?:我)?(?:(?:可以|同意|愿意|行|好|没问题)(?:的|啊|呀|吧|哦|了)?)+$/u;
const filler=/^[嗯啊呃哎]+$/u;
const byPhone=/(?:给[您你](?:打|回)(?:个)?电话|给[您你]来电|(?:用)?电话联系[您你]|打给[您你]|给[您你]回电)/u;
const byWechat=/(?:加(?:一下)?[您你](?:的)?微信|把[^，。！？；,!?]{1,22}(?:发|发送)(?:到|给)?[您你](?:的)?微信|(?:用|通过)微信联系[您你])/u;
const consentOffer=new RegExp("^(?:(?:好|好的|行|明白了)[，,]\\s*)?(?:(?:请问)?[您你]?(?:方便|愿意|可以|能不能|是否愿意)(?:让|请|由)?|(?:那|那就)?我(?:可以|先|这边)?(?:请|让|安排))"+
  "(?:(?:当地|本地|附近|对应)(?:的)?)?"+adviser,"u");
const contactCheck=/(?:核实|确认|测试|看看)[^，。！？；,!?]{0,12}(?:号码|本号|微信号)[^，。！？；,!?]{0,8}(?:能|可以|正确|对不对|可用)/u;
const personalWechat=/^(?:请问)?(?:(?:要不(?:然)?|那(?:就)?|我可以)(?:我)?|我)(?:先|来)?加(?:一下|下)?[您你](?:的|个)?微信(?:可以吗|行吗|好吗|方便吗|吗|吧)?[?？]$/u;
const materialVerb=/(?:转发|发送|寄送|发给|寄给)/u;
const limitedMaterial=/^[\p{Script=Han}A-Za-z0-9+·]{2,22}$/u;
const unrelatedContact=/(?:电话|来电|回电|另(?:外|发|加)|顺便|同时|或者|(?:持续|长期|定期)|联系|邀约|营销)/u;

function configuredContactScopes(references,forms) {
  const lines=references.split(/\r?\n/u);
  const i=lines.findIndex(line=>line.trim()===heading);
  if (i<0) return new Map();
  const map=new Map();
  for (let j=i+1;j<lines.length;j++) {
    const line=lines[j];
    if (/^##\s/u.test(line)) break;
    if (!line.trim()) continue;
    const [name,action,...rest]=line.trim().split(/[：:]/u).map(part=>part.trim());
    if (rest.length || !scopes.includes(name) || !forms.has(action) || map.has(name))
      throw new ReferenceConfigError("请核对联系许可范围和岗位征询名称。","联系许可范围",j+1);
    map.set(name,action);
  }
  if (!map.size) throw new ReferenceConfigError("联系许可范围至少需要配置一个渠道。","联系许可范围",i+1);
  return map;
}

const split=text=>text.normalize("NFKC").split(/[，,。！？!?；;、]/u).map(part=>part.replace(/\s+/gu,"")).filter(Boolean);
const compact=text=>text.normalize("NFKC").replace(/[\s，,。！!；;、]/gu,"");

// 只确认双方完整听到的文字一致，问句与否定保留，绝不通过相似词放宽许可。
function sameContactAudio(differences,speech) {
  if (!differences.length) return true;
  if (typeof speech!=="string" || !speech.trim()) return false;
  const literal=compact(speech);
  return differences.every(({正式片段,复听片段})=>typeof 正式片段==="string" && typeof 复听片段==="string" &&
    compact(正式片段)===compact(复听片段) && compact(正式片段).includes(literal));
}

// 词形校验只为已选择许可的模型判断提供额外的主体、动作和渠道证据，不自己从对话推定许可。
function directContact(scopes,utterance,conversation) {
  if (!scopes.size || typeof utterance!=="string" || !utterance.trim()) return;
  const splitWords=split(utterance);
  const last=conversation.at(-1);
  const referred=last?.[0]==="我方" && split(last[1]).findLast(part=>!courtesy.test(part));
  for (let i=splitWords.length-1;i>=0;i--) {
    const phrase=splitWords[i];
    if (stopWords.test(phrase)) return;
    if (courtesy.test(phrase)) continue;
    if (scopes.has("门店微信") && directWechat.test(phrase)) return "门店微信";
    if (scopes.has("顾问电话") && (directPhone.test(phrase) || phoneSubject.test(phrase) ||
        phoneReference.test(phrase) && referred && offeredContact.test(referred) &&
        !stopWords.test(referred))) return "顾问电话";
    // 仅略过常见礼貌成分，授权之后的新话不能被截掉。
    return;
  }
}

function clearAssent(utterance) {
  if (typeof utterance!=="string" || /[?？]/u.test(utterance)) return false;
  const parts=split(utterance);
  return parts.some(part=>assent.test(part)) && parts.every(part=>assent.test(part) || filler.test(part));
}

function sameConsentAudio(differences,speech) {
  // 仅比较已绑定唯一完播问句的简答。两份都是纯肯定时，重复次数和语气词不改变许可。
  return clearAssent(speech) && differences.every(({正式片段,复听片段})=>
    clearAssent(正式片段) && clearAssent(复听片段));
}

function playedContactOffer(scopes,played) {
  if (!scopes.size || typeof played!=="string" || !/^[^?？]+[?？]$/u.test(played.trim())) return;
  const question=played.trim().split(/[。！!；;]/u).at(-1).trim();
  const lastClause=question.split(/[，,]/u).at(-1).trim();
  if ((!consentOffer.test(question) && !consentOffer.test(lastClause)) ||
      stopWords.test(question) || contactCheck.test(question) ||
      /(?:还是|或是|或者|顺便|同时|另外)/u.test(question)) return;
  const phone=byPhone.test(question),wechat=byWechat.test(question);
  if (phone===wechat) return;
  const channel=phone?"顾问电话":"门店微信";
  if (scopes.has(channel)) return {channel,question,played};
}

// 摘要缺失时也须核对原声实际完播的单问。只识别明确渠道及直接肯定。
function contactConsent(scopes,utterance,played) {
  if (clearAssent(utterance)) return playedContactOffer(scopes,played);
}

// 有些实播征询分两句说。资料用途必须来自同一段完播原文，短应声不能替代接收请求。
function materialConsent(scopes,utterance,played) {
  if (!scopes.has("门店微信") || typeof played!=="string" || typeof utterance!=="string" ||
      /[?？]/u.test(utterance) || unrelatedContact.test(played)) return;
  const parts=/^([^?？]+[?？])([^?？]*)$/u.exec(played.trim());
  if (!parts) return;
  const question=parts[1].split(/[。！!；;]/u).at(-1).trim();
  const body=parts[2].trim();
  const scoped=playedContactOffer(scopes,question)?.channel==="门店微信";
  if (!scoped && !personalWechat.test(question)) return;
  const purpose=body?
    /^(?:(?:后面|之后|回头|稍后)(?:有)?|(?:我)?(?:先|就)?把)?([^，,。！？!?；;]{2,22}?)(?:我)?(?:先|就|再|只)?(?:发|发送)(?:给|到)?[您你](?:先)?(?:看(?:一?下|看)?|参考(?:一?下)?)?[。！!]$/u.exec(body)?.[1]:
    /[，,](?:只|仅)(?:给[您你])?(?:发|发送)([^，,。！？!?；;]{2,22}?)(?:给[您你])?(?:可以)?吗[?？]$/u.exec(question)?.[1];
  if (!purpose || !limitedMaterial.test(purpose) || stopWords.test(purpose) || materialVerb.test(purpose) ||
      /(?:微信|以上|其他|其它|顺带|和|以及|还有|都|全部|一并)/u.test(purpose)) return;
  const missed=/^(?:请|麻烦|您|你|那就|就|可以|先|只)*(?:发|发送)(?:给)?我(?:先)?(?:看(?:一?下|看)?|参考(?:一?下)?|就行)?$/u;
  const clauses=split(utterance);
  const request=clauses.at(-1);
  const takesMaterial=request && (missed.test(request) || request.includes(purpose) && missed.test(request.replace(purpose,""))) &&
    clauses.slice(0,-1).every(part=>assent.test(part) || filler.test(part));
  if (takesMaterial || !body && clearAssent(utterance)) return {channel:"门店微信",question,played,purpose};
}

function allContactRefusal(value) {
  if (typeof value!=="string" || /[?？]/u.test(value)) return false;
  return split(value).some(part=>/^(?:请|麻烦|以后|今后|今后一律)*(?:别|不要|不用|不必)(?:再|用任何方式|以任何方式)*(?:联系|打扰)(?:我|我们)(?:了|吧|谢谢)?$/u.test(part));
}

function declinedContact(scopes,value) {
  if (!scopes.size || typeof value!=="string" || !value.trim()) return;
  const text=compact(value);
  const phone=refusedPhone.test(text),wechat=refusedWechat.test(text);
  if (phone && !wechat && scopes.has("顾问电话")) return "顾问电话";
  if (wechat && !phone && scopes.has("门店微信")) return "门店微信";
}

// 省略宾语的拒绝只能回指近期确实播出的电话安排。该证据不用于推定答允。
function contextualPhoneRefusal(scopes,value,conversation) {
  if (!scopes.has("顾问电话") || typeof value!=="string" ||
      !/^(?:现在|暂时|这会儿|今天|先)?(?:不用|不要|不必|别)(?:再|先)?(?:给我)?(?:打|回)(?:了|吧)?$/u.test(compact(value))) return;
  const recent=conversation.filter(([speaker])=>speaker==="我方" || speaker.startsWith("我方·") &&
    !speaker.endsWith("（被打断）") && !speaker.endsWith("（无响应提醒）")).slice(-4);
  const phone=/(?:打电话给[您你]|给[您你]打(?:个)?电话|接(?:顾问|销售)?电话|给[您你]回电)/u;
  const prior=recent.findLast(([,text])=>phone.test(text) || /(?:视频通话|打字|打款|打折|用微信联系)/u.test(text));
  if (prior && phone.test(prior[1])) return "顾问电话";
}

// 现有确认问句只有核对本次号码能否添加微信时才可保留。
function contactQuestion(source) {
  const question=source.split(/[。！!；;]/u).at(-1)?.trim().replace(/^(?:好(?:的|嘞)?|行|明白了)[，,]\s*/u,"");
  const current="(?:您|你)?(?:(?:本次|当前|这个|这次|刚才|现在|目前)(?:接听|接电话)?的?(?:手机号|号码|手机)|本号|本机号)";
  const add="(?:加|添加)(?:到|上)?(?:您的?|你的?)?微信";
  const confirm=new RegExp("^(?:请问)?(?:"+current+"(?:能|可以)"+add+"|(?:能|可以)用"+current+add+
    ")(?:吗|么)?[？?]$","u");
  if (question && confirm.test(question)) return question;
}

module.exports={configuredContactScopes,directContact,contactConsent,materialConsent,playedContactOffer,declinedContact,allContactRefusal,
  contextualPhoneRefusal,contactQuestion,clearAssent,sameContactAudio,sameConsentAudio};
