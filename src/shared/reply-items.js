"use strict";

// 工作台让模型用单层字符串列表输出，避免在流式 JSON 中遗漏内层括号。
// 流式预合成与完整决策共用解析。旧的二元组保持原样，未知格式交给原校验拒绝。
function decodeItems(items) {
  if (!Array.isArray(items) || !items.length || !items.every(row=>typeof row==="string")) return items;
  return items.map(row=>{
    const pair=/^([答待])[:：](.+)$/u.exec(row);
    return pair?[pair[2],pair[1]]:row;
  });
}
module.exports={decodeItems};
