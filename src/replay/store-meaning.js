"use strict";
const {interpret} = require("./interpret.js");

// 只识别可以完整解释的句子。其余内容原样交给正式理解，包括未收录的地名、
// 复合诉求、范围限制、否定、改口和带疑问语气的选区回答。
const locationQuestion = /^(?:[您你]好)?(?:行啊|好的?|可以)?(?:你说|您说|请问(?:一下)?|我想问(?:一下)?)?(?:[你您](?:们|这边|这|家)?的?)?(?:门店|店铺|店|展厅)(?:的?(?:位置|地址))?在(?:哪儿|哪里|哪|什么地方)[呀啊呢嘛]?[?。!]?$/;
const bareAddress = /^(?:请问(?:一下)?)?(?:[你您]们?的?)?(?:门店|店铺|店|展厅)的?地址是什么[呀啊呢]?[?。!]?$/;

function frame(input, ctx, plan) {
  const text = input.normalize("NFKC").replace(/[\s,]/g,"").replace(/^[嗯啊呃唔哎]+/,"");
  if (!ctx.job && !ctx.question && (locationQuestion.test(text) || bareAddress.test(text)))
    return {intent:"find", city:"", district:"", any:false};
  if (!plan || !ctx.job) return null;
  const answer = text.replace(/[。!]$/, "").replace(/[啊呀呢]$/, "");
  const place = answer.replace(/^(?:我现在在|我住在|我在|我这边在|就在)/,"").replace(/这边$/, "");
  if (plan.expect === "city") {
    const city = interpret(answer).city;
    if (city && (place === city || place === city+"市"))
      return {intent:"continue", city, district:"", any:false};
  } else if (plan.expect === "district" && plan.city === ctx.job.city) {
    if (/^(?:(?:哪个区|哪儿|哪里)?都(?:行|可以)|不限(?:区|区域)?)$/.test(answer))
      return {intent:"continue", city:"", district:"", any:true};
    const district = plan.districts.find(d => place === d || place === d+"区");
    if (district && !interpret(answer).city)
      return {intent:"continue", city:"", district, any:false};
  }
  return null;
}

function agrees(a, b) {
  return Boolean(a && b && a.intent === b.intent && a.city === b.city &&
    a.district === b.district && a.any === b.any);
}

// 两段文本分别得到同一组条件，且临时稿模型的实际结果也必须一致。
function equivalent(partial, ctx, plan) {
  const final = frame(ctx.text, ctx, plan);
  return final && agrees(final, frame(partial, ctx, plan)) ? final : null;
}

// 仅在已存在找店任务时解释独立的撤销短答。“不用，我哪里都行”不能被截断。
function withdraws(text) {
  const line = text.normalize("NFKC").replace(/[\s,]/g,"").replace(/^[嗯啊呃哎]+/,"");
  return /^(?:那|现在)?(?:先|暂时)?(?:不用|不需要|不必|别|不想)(?:再)?(?:帮我)?(?:找店|查店|找门店|查门店|查地址|查|找|说地址|告诉我地址)?了?[啊呀吧哈]?[。!]?$/u.test(line)
    || /^(?:算了|取消找店|先不找了|不找了)[。!]?$/u.test(line);
}

// 对新值和从旧任务继承来的条件做相同检查。暂不支持按排除列表查店。
// 如果有明确替代区，可以采用替代区，不能继续使用被否定的那个区。
function conflicts(text, job) {
  const line = text.normalize("NFKC").replace(/\s/g,"");
  const exclusion = /除了|除外|排除|以外|不要|别选|不选|不去|不行|不方便|不考虑|不想去|不想要|不是哪|不是都|并非都/;
  if (job.any && (exclusion.test(line) || /[?吗么嘛]/.test(line))) return true;
  for (const place of [job.city, job.district]) {
    if (!place) continue;
    // 城市、区名已经过 parseIntent 的汉字校验。
    if (new RegExp("(?:除了|排除|不要|不在|别选|不选|不去|不看|不考虑|不想去|不想要)(?:在|去|看)?" + place +
        "|" + place + "(?:市|区)?(?:的|这边|那边)?[,、]?(?:先)?(?:除外|以外|不要|别选|不选|不去|不行|不方便|不考虑|不想去|算了)").test(line))
      return true;
  }
  return !job.district && exclusion.test(line) && /区|除了|除外|排除|以外/.test(line);
}

// 只支持明确的“改到某市”。整句必须能解释，改期、跨城比较和反问走正式理解。
function replacementCity(text) {
  const line=text.normalize("NFKC").replace(/[\s,]/g,"");
  const hit=/^[哎诶啊嗯呃]*(?:不对|说错了|搞错了)*(?:你|您)?(?:还是|在|再|请|麻烦|给我|帮我)*(?:改到|改成|改为|改回|换到|换成|换回)([\u3400-\u9fff]{2,8})[。!]?$/u.exec(line);
  if (!hit) return null;
  const name=hit[1].replace(/[吧啊呀]$/,"").replace(/市$/,"");
  return interpret(name).city===name ? name : null;
}

function localReply(text, ctx, plan) {
  if (!ctx.job || !plan) return null;
  const value=frame(text,ctx,plan);
  if (value) return value;
  const line=text.normalize("NFKC").replace(/[\s,]/g,"").replace(/^[嗯啊呃唔哎]+/,"").replace(/[。!]$/,"");
  if (plan.expect==="city") {
    const city=interpret(line).city;
    if (!city) return null;
    const rest=line.replace(/^[。!]?/,"").replace(/^(?:(?:我+在+)+(?:那个)?|我就在|在)/,"").replace(/这边$/,"");
    if ([city,city+"市",city+"我在"+city].includes(rest))
      return {intent:"continue",city,district:"",any:false};
  }
  if (plan.expect==="district" && plan.city && ctx.job.city===plan.city) {
    // 只接受明确的全城不限。独立说“不用”、城市变化和带限制的短句不能命中。
    const any=/^(?:不用)?(?:我|在|我在)?([\u3400-\u9fff]{2,6}?)(?:哪里|哪儿|哪个区)都(?:行|可以)[啊呀]?$/.exec(line);
    if (any && (any[1]===plan.city || any[1]===plan.city+"市"))
      return {intent:"continue",city:plan.city,district:"",any:true};
  }
  return null;
}

// 客户明确表示不想到店时，停止本轮推荐。不能由此推导出撤销其他业务。
function declinesVisit(text) {
  const line=text.normalize("NFKC").replace(/[\s,]/g,"").replace(/^[嗯啊呃唔哎]+/,"");
  const match=/^(?:(?:我+在+)+(?:那个)?([\u3400-\u9fff]{2,4}?)(?:市)?(?:不过|但是|但))?我*(?:不想|不打算|不愿意|不准备|不方便)(?:再)?(?:去|到)(?:你们的?)?(?:门店|店里|展厅)(?:了|啊|呀)?[。!]?$/.exec(line);
  return Boolean(match && (!match[1] || interpret(match[1]).city===match[1]));
}

// 独立的找店请求只在整句没有待确认的范围、区域或服务类型时使用。
// 拒绝介绍不等于拒绝找店。临时稿和单独出现的“门店”都不能走这里。
function explicitRequest(text, p) {
  if (!p.topics.includes("store") || p.withdrawn.includes("store") || p.uncertain ||
      p.hold || p.goodbye || p.correction || p.changes?.includes("declineVisit")) return null;
  const line=text.normalize("NFKC").replace(/\s/g,"");
  if (/售后|维修|保养|区|县|镇|路|街|公里|仅限|只要|限定|除了|排除|不用找|不要找|不要查|算了|改天|别查|不要了|预约|安排|上门|发给|微信|电话|还是|或者|营业/.test(line)) return null;
  if (frame(text,{},null)) return {intent:"find",city:"",district:"",any:false};
  const clauses=line.split(/[,。!?、]+/).filter(Boolean);
  const last=clauses.pop() || "";
  if (clauses.some(c=>!(/^(?:[嗯啊呃哦哎]+|好的?|行啊|请问|对了|[我您你]*(?:不用|不想|不要|别)(?:再|继续)?(?:介绍|了解|讲解|讲)(?:车型|产品|这款车)?了?|(?:你们)?[这那个]*有+门店吗)$/.test(c)))) return null;
  const q=last.replace(/^[嗯啊呃哦哎]+/,"");
  // 城市必须是整句中唯一的地点。未识别的字不能直接丢掉，例如“北京南站附近”。
  const place = p.city ? q.replace(p.city,"#") : q;
  const inventory = /^(?:那个|那)?(?:你们?|您|我)?(?:这边|附近|们)?(?:给我|请|帮我)?(?:说一下|查一下|找一下)?(?:在?哪(?:里|儿)|在?#市?(?:附+近|这边)?)?有+(?:哪些|没有|几家)?(?:门店|展厅|店)(?:吗|呢|了|啊)?$/;
  if (inventory.test(place) && (!p.city || place.includes("#")))
    return {intent:"find",city:p.city||"",district:"",any:false};
  const recommend=/^(?:那|请|麻烦)?(?:你|您)?(?:帮我|给我|我想)?(?:推|推荐|找|查|看看)(?:一下|下|一家|个|家)?(?:附近|就近|最近|旁边)?的?(?:门店|店|展厅)(?:吧|啊|呀|呢)?$/;
  const location=/^(?:你们|你|请问)?(?:店|门店|展厅)(?:的)?(?:位置|地址|信息)?在(?:哪里|哪儿|哪)[呀啊呢]?$/;
  if (recommend.test(q) || location.test(q) ||
      (/^在哪里[呀啊呢]?$/.test(q) && /有+门店吗$/.test(clauses.at(-1)||"")))
    return {intent:"find",city:"",district:"",any:false};
  return null;
}

module.exports = {frame, equivalent, agrees, withdraws, conflicts, replacementCity, localReply, declinesVisit, explicitRequest};
