"use strict";
const prompt=require("../../shared/prompt").promptFor(__filename);

const {LabError}=require("../../services/config");
const norm=s=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
const fail=message=>{throw new LabError(message);};
const money=/\d+(?:\.\d+)?(?:万|千|百|元)(?!公里|瓦|米)|[一二三四五六七八九十百千]+(?:万|千元)(?!公里|瓦|米)/u;
const settled=/落地|到手|成交价|办齐|办完|全包价/u;
const verify=/核实|待确认|还[得要需]|需.{0,6}确认|没法|不确定|无法|不清楚|不能确定|不能确认|不含|不等于|不是|并非|说不准|查不到/u;
const restricted=/升级|选装|首任|首付|年限|抵扣|二选一|满\d|限[于定时]|最[高多]|至高|下[定订]|开票|仅限|车主/u;
const spokenOffer=s=>s.replaceAll("+","加");

// 同一个数字可能分别来自指导价、置换和选装。只在命中的条目内找限定条件，
// 不能拿另一列的「赠」、另一个版本的「起」给这条报价作证。
function terms(product) {
  const [first,...rest]=product.text.split("\n").map(norm);
  const columns=first.split("|");
  const prices=columns.length>=8?columns.splice(2,1)[0].split(/[,/](?![^()]*\))/u).filter(Boolean):[];
  return {prices,offers:[...columns,...rest].flatMap(s=>s.split(/[;|]/u))};
}

function completePrice(price,line) {
  // 允许「混动版是【价格】」，但不得省略动力、版本、起价、区间或括号里的生效条件。
  const match=price.match(/^(.*?)(\d+(?:\.\d+)?(?:[-~–—至]\d+(?:\.\d+)?)?万.*)$/u);
  if (!match) return line.includes(price);
  const [,label,amount]=match;
  const at=line.indexOf(amount);
  return at>=0 && (!label || line.slice(0,at).endsWith(label) ||
    line.slice(0,at).replace(/(?:版本?|参考价|价格|是|为|,)+$/u,"").endsWith(label));
}

// 金额统一比较到元。只读有单位的整笔车价，不把车款编号、首付或优惠额度算进预算。
function amountOf(text) {
  const n=norm(text).replace(/(\d+(?:\.\d+)?)[-~–—至]\d+(?:\.\d+)?万/u,"$1万")
    .replace(/[零〇一二两三四五六七八九点]/gu,ch=>ch==="点"?".":ch==="两"?"2":ch==="〇"?"0":String("零一二三四五六七八九".indexOf(ch)))
    .replace(/(\d?)百(\d?)十(\d?)/gu,(_,a,b,c)=>(a||"1")+(b||"1")+(c||"0"))
    .replace(/(\d?)十(\d?)/gu,(_,a,b)=>(a||"1")+(b||"0"));
  const found=n.match(/(\d+(?:\.\d+)?)(万|元)(?!公里|米|瓦)/u);
  return found?Math.round(Number(found[1])*(found[2]==="万"?10000:1)):undefined;
}

function budgetLimit(input) {
  const saved=input.整通记忆?.有效条件?.预算;
  for (const source of [input.客户本句,saved]) {
    if (typeof source!=="string") continue;
    for (const part of norm(source).split(/[,。;!?]/u).reverse()) {
      if (/首付|月供|贷款|优惠|补贴|抵扣|保险|置换|降价/u.test(part)) continue;
      const amount=amountOf(part);
      if (!amount) continue;
      if (/左右|上下|大概|差不多|大约|出头|浮动/u.test(part)) return;
      if (/最多|上限|封顶|不(?:能|要|想|可|得)?超|不高于|至多|以内|以下|顶多|只出/u.test(part)) return amount;
      if (/预算/u.test(part)) return;
    }
  }
}

function checkBudget(raw,reply,prices,input) {
  const limit=budgetLimit(input);
  if (!limit) return;
  const quoted=prices.filter(p=>completePrice(p,reply));
  const floors=(quoted.length?quoted:prices).map(amountOf).filter(Boolean);
  if (!floors.length || Math.min(...floors)<=limit) return;
  const presenting=/推荐|可以看|适合|符合|够买|预算内|以内|能拿下|能买到/u.test(reply);
  if (!presenting && !(quoted.length && raw.events==="提问:车型")) return;
  if (/(?:超|高于|高出|超过|高过|超出).{0,6}(?:预算|上限)|预算.{0,3}(?:不够|超了|超出)|超了|贵了|略高/u.test(reply) &&
      !/(?:没|未|不|不会|没有)(?:超|高于)|符合预算|在预算内/u.test(reply)) return;
  fail(prompt("overBudget"));
}

function checkLeadFacts(raw,profile,input={}) {
  const line=norm(raw.reply||"");
  if (!line) return;
  const product=profile.products.find(p=>p.id===Number(raw.product));
  const reply=line.replace(/[【】]/gu,"");
  const plain=line.replace(/【[^【】]*】/gu," ");
  const unquoted=product?plain.replaceAll(norm(product.name),""):plain;
  const quotes=Array.from(line.matchAll(/【([^【】]+)】/gu),m=>m[1]);
  if (quotes.length && !product) fail(prompt("noProduct"));
  const {prices,offers}=product?terms(product):{};
  if (product) checkBudget(raw,reply,prices,input);
  // 复述客户的预算只是在核对需要。报价必须带依据，即便金额恰巧等于他的预算。
  if (money.test(unquoted)) {
    const amounts=s=>norm(s).match(new RegExp(money,"gu"))||[];
    const customer=[...(input.通话||[]).filter(([who])=>who==="客户").map(([,text])=>text),input.客户本句||""];
    const mentioned=customer.flatMap(amounts);
    if (!/预算/u.test(unquoted) || /售价|报价|车价|落地|成交|补贴|优惠/u.test(unquoted) ||
        amounts(unquoted).some(n=>!mentioned.includes(n)))
      fail(prompt("quoteAmount"));
  }
  for (const sentence of unquoted.split(/[。!?;]/u)) {
    if (/(?:我|这边)(?:可以|能|来|先|帮您|给您|为您|替您|这就|马上|会|再){1,5}(?:查|联系门店|核实|预约|办理|安排)|(?:门店|销售|顾问)(?:稍后|会|马上|一定){1,3}.{0,6}(?:联系您|回电|加您)/u.test(sentence))
      fail(prompt("noAction"));
    if (verify.test(sentence) || /是否|能否|有没有|是不是/u.test(sentence)) continue;
    if (/库存充足|售罄|现车充足|有库存|没(?:有)?现车|随时(?:可以|能)提车/u.test(sentence))
      fail(prompt("inventory"));
    if (/不限|一律|均可|都能享|肯定能|全部适用|无条件|都有补贴|任何.{0,8}都/u.test(sentence))
      fail(prompt("policyScope"));
    if (!quotes.length && /赠送|免费升级|下[定订]送|标配|享受补贴|可以叠加/u.test(sentence))
      fail(prompt("missingCitation"));
    if (/(?:版|车型)(?:就|都|也|则)?(?:没(?:有)?|不带|不支持|不配备)(?!有?资料|有?写|有?提)/u.test(sentence))
      fail(prompt("comparison"));
  }
  if (!quotes.length) return;
  if (money.test(reply) && (settled.test(input.客户本句||"") || settled.test(reply)) &&
      (!/参考|指导/u.test(reply) || !reply.split(/[。!?]/u).some(s=>settled.test(s) && verify.test(s)) ||
       /(?:落地|到手|成交|全包)(?:价|总价)?(?:是|为|只要|大概|约|就)?\d/u.test(reply)))
    fail(prompt("finalPrice"));
  for (const quote of quotes) {
    const price=prices.filter(p=>p.includes(quote) || quote.includes(p));
    if (price.length && money.test(quote) && !price.some(p=>completePrice(p,reply)))
      fail(prompt("priceTerms"));
    if (price.length) continue;
    const matches=offers.filter(s=>s.includes(quote));
    if (!matches.length) continue; // 逐字引用与版本归属由 checkPlan 统一核验。
    const benefit=s=>s.split(",").find(part=>part.includes(quote))||s;
    if (/赠|送/u.test(unquoted) && !matches.some(s=>/赠|送/u.test(benefit(s))))
      fail(prompt("benefitType"));
    if (matches.every(s=>restricted.test(s)) && !matches.some(s=>spokenOffer(reply).includes(spokenOffer(s)) ||
        /升级|选装/u.test(s) && reply.includes(benefit(s)) && !/下[定订]|仅限|首任|限时|满\d/u.test(s)))
      fail(prompt("benefitScope"));
  }
}
module.exports={checkLeadFacts,budgetLimit,amountOf};
