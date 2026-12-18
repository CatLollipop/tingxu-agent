"use strict";
const fs=require("node:fs");
const {join}=require("node:path");
const {homedir}=require("node:os");
const {LabError}=require("../services/config");

// 资料留在操作员本机，只有匹配本机配置的资料会被载入。
function loadMaterials(profile) {
  const file=join(homedir(),".local","state","tingxu-agent","outbound-example.local.json");
  if (!fs.existsSync(file) || !profile) return;
  const {tenant,name,revision,updatedAt,original,knowledge,policy,references,excerpts}=JSON.parse(fs.readFileSync(file,"utf8"));
  if (tenant!==profile.tenant) return;
  const source={tenant,name,revision,updatedAt,original,knowledge,policy,references,excerpts};
  buildProfile(profile,source,source);
  return source;
}

function plain(raw,max,label) {
  if (typeof raw!=="string" || raw.length>max || /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(raw))
    throw new LabError(label+"格式或长度有误，请核对后重试。");
  return raw.trim();
}

// 仅为既有汽车岗位生成可丢弃的查价索引，不要求运营按固定格式写作。
// 自由段落逐字交给模型。无法可靠分列时，不得沿用上次对练或旧租户目录的金额。
function indexKnowledge(text) {
  const rows=[],products=[];
  const titles=[...text.matchAll(/^##[ \t]+(.+?)\s*$/gmu)];
  const sections=titles.length?titles.map((match,i)=>({
    name:match[1].trim(),content:text.slice(match.index+match[0].length,titles[i+1]?.index).trim()
  })):text?[{name:"业务资料",content:text}]:[];
  for (const {name,content} of sections) {
    if (!name || !content || !/[\p{L}\p{N}]/u.test(name)) continue;
    const lines=content.split("\n");
    const fact=label=>{
      const hits=lines.map(s=>s.match(/^([^：:]+)[：:]\s*(.+)$/u))
        .filter(m=>m && m[1].trim()===label);
      return hits.length===1 && !hits[0][2].includes("|")?hits[0][2].trim():"—";
    };
    const tags=["定位","上市时间","参考价","购车权益","置换补贴","配置与选装","金融","保养"];
    const fields=tags.map(fact);
    const indexed=fields.some(s=>s!=="—");
    const row=[name+(fields[0]==="—"?"":"（"+fields[0]+"）"),...fields.slice(1)];
    rows.push(row);
    const other=lines.filter(line=>!indexed || !tags.some((label,i)=>fields[i]!=="—" && line===label+"："+fields[i]));
    products.push({id:products.length+1,name,text:[row.join("|"),...other].join("\n")});
  }
  const ids=products.map(p=>"["+p.id+"] "+p.name);
  return {products,rows,catalogText:text?(text+(ids.length?"\n引用编号（按上文章节顺序）\n"+ids.join("\n"):"")):"未提供业务资料，具体事实待核实。"};
}

// 给模型的资料、表达示范和引用索引全都来自接通时同一份文本，不把原稿或未选话术拼回去。
function buildProfile(profile,source,draft) {
  if (!source || !draft || draft.revision!==source.revision)
    throw new LabError("本机资料版本已变化，请保留修改并重新加载。");
  const knowledge=plain(draft.knowledge,12000,"业务资料");
  const references=plain(draft.references,6000,"参考话术");
  const policy=plain(draft.policy,4000,"应答要求");
  const index=indexKnowledge(knowledge);
  if (Buffer.byteLength(JSON.stringify({text:index.catalogText,policy,references}))>12500)
    throw new LabError("本通资料和示范合计超过本机对练容量。请精简后再试，草稿仍可保存。");
  return {...profile,name:source.name,...index,salesPolicy:"",
    studioGuidance:{应答要求:policy,参考话术:references}};
}
module.exports={loadMaterials,buildProfile};
