"use strict";

const {cited,clean,normalize}=require("./context");
const fields={价格:2,优惠:3,置换:4};
const topics={参考价:"价格",落地价:"价格",优惠:"优惠",置换政策:"置换",置换资格:"置换"};
const finalCost=/落地|到手|成交价|办齐|办完|全包价|优惠后/u;
const unsafe=/[【】{}<>@\n|？?]|\d{7}|https?:|加微信|回电|联系您|预约|保证/u;

function topicOf(raw,text) {
  if (!["提问:价格","提问:置换","提问:优惠","回答"].includes(raw.events)) return;
  if (raw.queryQuote && !cited(text,raw.queryQuote)) return;
  const intent=typeof raw.terms==="string" && Object.hasOwn(topics,raw.terms)?topics[raw.terms]:undefined;
  const question=raw.events!=="回答";
  // 服务偶尔将明确问句记为“回答”。须能核对本句提问，不能因模型提及上轮政策就再次播报。
  if (!question && (!cited(text,raw.queryQuote||raw.stageQuote) || !/[?？]/u.test(text))) return;
  if (/(?:不|别|没|不用)(?:再|想|跟我)?(?:问|聊|看|说|提|关心|考虑)(?:的是|的)?(?:价格|置换|优惠)/u.test(text)) return;
  if (/置换|以旧换新/u.test(text)) return "置换";
  if (finalCost.test(text)) return "价格";
  if (intent) return intent;
  if (/优惠|折扣|抵扣/u.test(text)) return "优惠";
  if (question && raw.events!=="提问:价格") return raw.events.slice(3);
  if (/多少钱|售价|报价|价格/u.test(text)) return "价格";
  return question?"价格":undefined;
}

// 版本表与总表分开。只有客户指明某版，且该版能唯一匹配，才使用独立的版本价格。
function trimPrices(product,text) {
  let key=normalize(text);
  const versions=clean(product.text).split("\n").map(line=>line.split("|"))
    .filter(c=>c.length===3 && c[0]!=="版本" && /[万千元]/u.test(c[1])).map(([label,price])=>
      ({label,price,name:normalize(label).replace(/版本?$/u,"")}))
    .filter(v=>v.name.length>=2).sort((a,b)=>b.name.length-a.name.length);
  return versions.filter(v=>{
    if (!key.includes(v.name)) return false;
    key=key.replaceAll(v.name," ");
    return true;
  });
}

// 车型已由调用方结合本次提问和前文消歧。模型只提供问题类型，不从它的 reply、金额或编号取事实。
function termsAnswer(raw,profile,input,product) {
  const text=clean(input.客户本句);
  const field=topicOf(raw,text);
  if (!field || !product || !Number.isInteger(product.id)) return;
  const {id,name}=product;
  const row=profile.rows?.[id-1];
  if (!name || unsafe.test(name) || normalize(clean(row?.[0]).split(/[（(]/u)[0])!==normalize(name)) return;
  if (/首付|月供|贷款|利息|选装|保险费|报废|国补|地补|政府|购置税/u.test(text) ||
      field==="置换" && (/置换后/u.test(text) || finalCost.test(text))) return;
  const cell=clean(row[fields[field]]);
  if (unsafe.test(cell)) return;
  const answer=(reply,resolved,needsDealer=false,evidence=[])=>({
    reply,events:"提问:"+field,id,resolved,needsDealer,evidence
  });
  // 金额表没有完整的车辆资格判定条件。区分泛问政策范围与核实客户自己的旧车。
  if (field==="置换") {
    const any=/什么车|哪些车|不限|任何|都(?:可以|能|行|有)/u.test(text);
    const own=/我的|我能|我可以|名下|这辆旧车|我家|我这/u.test(text) && /资格|符合|能|可以|算|享受|适用/u.test(text);
    if (raw.terms==="置换资格" || any || own || /资格|符合|适用|能不能|可以置换/u.test(text)) {
      if (any && !own) return answer("没法确定每辆车都能参加，得看您的旧车是否符合门店的置换条件。",false);
      return answer("旧车能不能享受置换补贴，要由门店核实。",false,true);
    }
  }
  if (!cell || /^[-—/]+$/u.test(cell)) return answer("资料里没列出"+name+"的"+field+"信息。",false);
  if (field==="价格") {
    const local=raw.terms==="落地价" || finalCost.test(text);
    const [trim,other]=trimPrices(product,text);
    // 表内给出时限、门槛或适用动力的报价保持完整。不拼装优惠后的价格。
    if (other || trim && /限时|下订|开票|大定|仅限/u.test(cell)) return;
    const value=trim?trim.label+" "+trim.price:cell;
    if (unsafe.test(value) || !/[万千元]/u.test(value) || value.length>50) return;
    if (!trim && /版本|顶配|低配|高配|旗舰版/u.test(text)) return;
    const power=normalize(text).match(/纯电|混动|后驱|四驱/u)?.[0];
    if (power && !normalize(name+row[0]+value.replace(/（.*?）/gu,"")).includes(power)) return;
    return answer(name+"的参考价是"+value+"。"+(local?"落地总价还得门店核算。":""),!local,local,[trim?.price||cell]);
  }
  if (cell.length>50) return;
  if (field==="置换") return answer(name+"的置换补贴标准是"+cell+"。",true,false,[cell]);
  if (/现金|直降/u.test(text) && !/现金|直降/u.test(cell))
    return answer("资料没写明"+name+"的现金优惠。",false);
  if (/其他|别的|另外/u.test(text) && input.通话?.some(([role,s])=>role==="听序" && s.includes(name) && s.includes(cell))) {
    const replacement=clean(row[fields.置换]);
    if (replacement && !unsafe.test(replacement) && replacement.length<=46 && !/^[-—/]+$/u.test(replacement) &&
        !cell.includes(replacement) && !input.通话.some(([role,s])=>role==="听序" && s.includes(replacement)))
      return answer(name+"另列了置换政策，"+replacement+"。能否享受还要核实。",false);
    return answer("其他优惠我还没法确认，也不能直接把几项活动加在一起。",false);
  }
  return answer(name+"的活动是"+cell+"。",true,false,[cell]);
}

module.exports={termsAnswer};
