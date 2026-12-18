"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const fields={"定位":0,"价格":2,"优惠":3,"置换":4,"配置":5,"金融":6,"保养":7};
const norm=s=>s.normalize("NFKC").replace(/\s+/g,"").toLowerCase();

// 本机没有加好友、下单、登记、派单或上门能力。原流程里这些分支和参考示范不能当成本机授权。
function localPolicy(business) {
  return business.split("\n").map(raw=>raw.trim().replace(/\*\*|\[!important\]/gu,"")
    .replace(/[^。]*【对话(?:示例|样例)】[^。]*。/gu,"")
    .replace(/，(?:详情)?引导客户(?:添加|加)微信.*$/u,"。")
    .replace(/\s*→\s*(?:判断|下一流程)：.*$/u,"").trim())
    .filter(line=>line && !/^(判断：|当前流程：|下一流程：|输出对话内容|\[条件：客户表示肯定\])/u.test(line) &&
      !/^\[条件：.*\]$/u.test(line) &&
      !/微信|手机号|预约|登记|上门|会联系|转为大定|挽留|询问地址信息|地址信息收集/u.test(line))
    .join("\n");
}

// 车型总表和下方的版本说明是两种结构。仅按完整车型名归属版本，不把相似名称或新年款合并。
function readCatalog(catalog) {
  const rows=[],common=[],details=new Map();
  let current=null;
  for (const source of catalog.split("\n")) {
    const line=source.trim().replace(/\*\*/gu,"").replace(/^#+\s*/u,"").trim();
    if (!line) continue;
    const cells=line.replace(/^\||\|$/gu,"").split("|").map(s=>s.trim());
    if (/^:?-+:?$/u.test(cells[0])) continue;
    if (cells.length>=8) {
      if (cells[0] && !/^车型(?:[（(]|$)/u.test(cells[0])) rows.push(cells.slice(0,8));
      // 有的导出把全系权益粘在最后一行的闭合竖线后面。
      if (cells.length>8) {
        if (cells.length!==9 || !/^(?:通用权益|全系通用)/u.test(cells[8])) throw Error("车型总表存在未识别的附加列");
        common.push(cells[8]);
      }
      continue;
    }
    if (/^(?:通用权益|全系通用)/u.test(line)) {
      common.push(line);
      current=null;
      continue;
    }
    const heading=line.match(/^(.+?)版本信息(?:[（(].*[）)])?[：:]?$/u);
    if (heading) {
      const key=norm(heading[1]);
      if (details.has(key)) throw Error("车型版本资料重复");
      current=[line];
      details.set(key,current);
    } else if (current) current.push(cells.join("|"));
    else throw Error("车型资料缺少可核对的归属");
  }
  const names=rows.map(r=>r[0].split(/[（(]/u)[0].trim());
  const keys=names.map(norm);
  if (new Set(keys).size!==keys.length) throw Error("车型名称重复");
  const entries=rows.map(r=>r.join("|"));
  for (const [key,parts] of details) {
    const index=keys.indexOf(keys.includes(key)?key:key.replace(/基础版$/u,""));
    if (index<0) throw Error("车型版本资料没有匹配的总表车型");
    entries[index]+="\n"+parts.join("\n");
  }
  const products=entries.map((entry,i)=>({id:i+1,name:names[i],text:[entry,...common].join("\n")}));
  const catalogText=["[编号] 车型（定位）|上市|价格|现金/抵扣|置换补贴|配置及选装|金融|保养",
    ...entries.map((entry,i)=>"["+(i+1)+"] "+entry),...common].join("\n");
  return {rows,products,catalogText};
}

// 只消费离线快照。示范对话与业务资料分开，示范里的价格、姓名和联系方式不能作答复依据。
function profileFor(snapshot) {
  const {name,tenant,prompt:source,opening,max,wait,asr,llm}=snapshot;
  if (!name || !tenant || !opening || !source || asr!=="阿里云 / 实时语音识别" || llm!=="DeepSeek / V4" ||
      !Number.isInteger(max) || max<1 || !Number.isInteger(wait) || wait<1) throw Error("话术快照无效");
  const [core,examples]=source.split("## 参考话术");
  const [policy,data]=core.split("## 业务背景");
  if (!data) throw Error("话术缺少车型资料或边界");
  const [catalog,limits]=data.split("## 禁止与边界");
  const {rows,products,catalogText}=readCatalog(catalog);
  if (!examples || !limits || !rows.length) throw Error("话术缺少车型资料或边界");
  const business=(policy+"\n## 禁止与边界\n"+limits).replace(/\d{7,}/gu,"[示例号码]")
    .replace("输出对话内容，不要解释","").replace(/\n{2,}/g,"\n");
  const instructions=business+"\n"+prompt("protocol")+"\n"+
    rows.map((r,i)=>[i+1,...r].join("|")).join("\n");
  return {name,tenant,opening,max,wait,instructions,rows,products,catalogText,salesPolicy:localPolicy(business)};
}

function factLine(profile,plan,text="") {
  const row=profile.rows[plan?.product-1],field=plan?.field;
  if (!row || !Number.isInteger(plan.product) || !Object.hasOwn(fields,field)) return "";
  const cell=row[fields[field]];
  if (!cell || /^[-—/]+$/u.test(cell)) return "";
  const [title,category]=row[0].replace("）","").split("（");
  // 当原话已经明确了具体版本时，不能用模型选出的其他版本作答。
  const exact=profile.rows.map(r=>norm(r[0].split("（")[0])).filter(n=>norm(text).includes(n))
    .sort((a,b)=>b.length-a.length);
  if (exact.length && !norm(title).includes(exact[0])) return "";
  if (field==="价格" && /落地|裸车|到手|全款办完|最低价|最终价/u.test(text)) return "";
  if (field==="定位") return category?title+"是咱们的"+category+"。":"";
  return title+"这款，"+(field==="价格"?"资料上的参考价是":field+"方面，")+cell+
    (field==="价格"?"，落地价还得跟门店确认。":"，具体以门店核实为准。");
}
module.exports={profileFor,factLine};
