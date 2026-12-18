"use strict";

const {clean,normalize,cited}=require("./context");
const {interpret}=require("../../replay/interpret");
const {key,unbranded,named}=require("./selection");
const {amountOf,budgetLimit}=require("./facts");
const {referencePrice}=require("./catalog");

// 品牌由当前岗位和车型表决定。客户提过的品牌是比较背景，不能因此成为销售对象。
const external=/(?:别的|其他|其它|另外的?|别家|外面)(?:的)?(?:车企|品牌|牌子|厂牌)|别家|竞品|友商/u;
const continueListening=/^(?:嗯|哦|好|行|那|行吧|可以|你|您|先|请|接着|继续|再)*(?:说|讲|介绍)(?:说|讲|一下|下|吧|呀|啊|呗)*$/u;
const advice=/(?:推荐|建议|不妨|可以|不如|要不|值得)(?:您|你)?(?:先|再|也|去|多|直接)*(?:看看?|选购|选|考虑|试试|了解|入手|买)|(?:您|你|^)(?:先|再|也|去|多|直接)*(?:看看|试试|考虑一下)|推荐(?:您|给您|你|给你)?|首选|换成|改看|转去看/u;
const general=/^(?:这|那|哪|别的车型|其他车型|我们|本品牌|您|你|自己|什么|怎么|买车|换车|预算|价格|空间|用途|续航|充电|路况|里程|通勤|纯电|混动|增程|油耗|配置|动力|座位|\d座|轿车|suv|mpv|fuv)(?:的|车|车型|版本|款|个|还|更|会|比较|可能|合适|适合|您|稳|了|吧|吗|呢|呀|啊)*$/iu;
const stripIntro=s=>s.replace(/^(?:再|也|先|去|看看|一下|考虑|选购|试试|了解|[一这那几][款台辆个]|咱们的?|我们的?)+/u,"");

function brandPolicy(profile) {
  const brand=key(profile.tenant).replace(/汽车$/u,"");
  const names=[...new Set(profile.products.flatMap(p=>[key(p.name),unbranded(profile,p)])
    .flatMap(s=>[s,s.replace(/^\d{2,4}款/u,"")]))].filter(Boolean)
    .sort((a,b)=>b.length-a.length);
  function known(value) {
    const text=key(value);
    return brand && text.startsWith(brand) || names.some(name=>text.startsWith(name));
  }
  // 自由接话没有车型编号也可能构成推荐。逐个分句看推荐的对象，前一句引用合法不能给后一句背书。
  function redirects(reply) {
    return clean(reply).split(/[。！？?!，,；;、]/u).some(part=>{
      const clause=part.replace(/[【】“”\s]/gu,"");
      if (!clause || /(?:不(?:会|能|好|便|想|该)?|没法|无法)(?:给您|为您)?推荐/u.test(clause)) return false;
      if (external.test(clause) && /看看|(?:去|先|再|改|可以)(?:看|考虑|选|买|试试|了解)|推荐|更合适|换个|更适合/u.test(clause)) return true;
      const match=advice.exec(clause);
      const object=stripIntro(match?clause.slice(match.index+match[0].length):
        clause.match(/^(?:您看|你看)?(.+?)(?:怎么样|更适合您?|更合适|更值得买|值得入手)(?:吧|呢|呀)?$/u)?.[1]||"");
      return !!object && !known(object) && !general.test(object);
    });
  }
  // 只约束要销售跟进的新车。旧车品牌可能是置换条件，资料中的他牌权益必须原样保留。
  function supportsTask(help,facts,text) {
    if (redirects(help)) return false;
    if (/置换|旧车/u.test(help) && !/库存|现车|试驾|提车/u.test(help)) return true;
    if (external.test(help)) return false;
    let subject=normalize(help).match(/^(.*?)(?:现车|库存|实车|落地价|报价|试驾|提车|交车|交付)/u)?.[1];
    if (subject) subject=subject.replace(/^(?:帮您|为您|核实|确认|查询|查查|查|问问|了解|一下)+/u,"");
    if (!subject) return true;
    for (const field of ["地点","时间"]) {
      const value=normalize(facts[field]).replace(/^(?:我在|在)/u,"");
      if (value) subject=subject.replace(value,"");
    }
    subject=key(subject).replace(/(?:当地|本地|附近|门店|是否|哪[家里]|有无|有没有|有|能看|可看|情况|排期|下个月|今天|明天|后天|周[1-7日天]|这几款|这款|车型|在|的)/gu,"");
    for (const name of names) subject=subject.replaceAll(name,"");
    if (brand) subject=subject.replaceAll(brand,"");
    return !subject || general.test(subject) || cited(text,subject) &&
      (interpret(text).city===subject || /(?:省|市|区|县|州|镇)$/u.test(subject));
  }
  function recover(input) {
    const price=input.整通记忆.有效条件.预算;
    if (vagueBudget(price) && !budgetLimit(input) && !amountOf(input.客户本句)) return clarifyBudget(input);
    return "我只能按"+profile.tenant+"的资料帮您选车。没有合适的，我就不勉强推荐了。";
  }
  function clarifyBudget(input,allowPrice=false) {
    const heard=input.通话.filter(([who])=>who==="听序").map(([,s])=>s);
    if (heard.some(s=>/(?:总价|预算).{0,12}(?:上限|以内|最多|封顶)/u.test(s))) {
      const price=allowPrice && referencePrice(profile,input);
      if (price && !heard.some(s=>s.includes(price))) return "给您个参考，"+price+"。这不是落地价。";
      return "那我先按您说的大致范围来，有把握合适的车再跟您说。";
    }
    return "我想先听准一点，您希望总价控制在多少以内？";
  }
  function beforeQuery(raw,event,input) {
    const text=input.客户本句;
    if (raw.stop || ["等","半句","提问:联系"].includes(event) ||
        ["结束","问微信","核对本号","问渠道"].includes(raw.next)) return;
    const [who,last]=input.通话.at(-1)||[];
    if (who==="听序" && (raw.stance==="质疑答复" || /为什么|怎么|不是|为啥/u.test(text))) {
      if (redirects(last))
        return {reply:"抱歉，我刚才不该推荐别的品牌。我是"+profile.tenant+"的AI顾问，应该只帮您看本品牌的车。",cue:"纠正越界推荐"};
      // 同一句质疑在新旧回放中可能紧跟不同的答复。只澄清确实刚播完的本品牌车型。
      const mentioned=named(profile,last);
      if (mentioned.length===1 && /推荐|推了/u.test(text) && /品牌|牌子|别的|别家/u.test(text))
        return {reply:"可能是我没说清楚。刚提到的"+mentioned[0].name+"是"+profile.tenant+"的车。",cue:"核对已播车型"};
    }
    if (asksOutside(raw,text))
      return {reply:"我这边只有"+profile.tenant+"的车型资料，没法替您推荐其他品牌。",cue:"其他品牌不代选"};
    if (!["回答","提问:车型","提问:价格","提问:其他"].includes(event) || raw.quote ||
        /不想说|不方便说|别问|不用问/u.test(text)) return;
    const price=input.整通记忆.有效条件.预算;
    const approximate=vagueBudget(text) && (cited(text,raw.facts?.预算) || /预算|只有|最多|以内/u.test(text) || raw.query==="按预算");
    const carry=!amountOf(text) && (vagueBudget(price) || !price && input.通话.some(([role,line])=>
      role==="客户" && /预算/u.test(line) && vagueBudget(line)));
    const listening=who==="听序" && /预算|总价|价位/u.test(last) && continueListening.test(normalize(text));
    const overreach=/不够|够不|超了|都超|买不起|超预算|没有?合适|(?:预算|总价).{0,12}[？?]/u.test(clean(raw.reply));
    if (approximate || carry && (listening || overreach || ["选一款","换候选","按预算"].includes(raw.query)))
      return {reply:clarifyBudget(input,listening),cue:"核对预算范围"};
  }
  return {redirects,supportsTask,beforeQuery,recover};
}

// 口语概数没有给出可用于筛车的上限，不用目录最低价替客户下结论。
function vagueBudget(text) {
  return typeof text==="string" && /[零〇一二两三四五六七八九十百\d](?:来|几|多)万/u.test(text) && !amountOf(text) &&
    !/首付|贷款|补贴|置换|差价|优惠|公里/u.test(text);
}
function asksOutside(raw,text) {
  if (/置换|旧车|对比|相比|不要推荐|别推荐|不用推荐/u.test(text)) return false;
  if (raw.outside===true) return true;
  return text.split(/[。？！?!，,；;]/u).some(s=>
    (external.test(s) || /除了?.{1,10}以外.{0,15}品牌/u.test(s)) && /推荐|值得买|选哪|考虑哪/u.test(s) &&
    !/你们|你家|咱们/u.test(s));
}

module.exports={brandPolicy};
