"use strict";
const prompt=require("../../shared/prompt").promptFor(__filename);

module.exports=()=>({
  prompt,
  "id": "callback",
  "title": "售后回访 · 维修跟进",
  "scenes": ["师傅态度挺好，冰箱还是不制冷。","现在用着挺好的，服务也很好。","我自己解决了，别再联系了。"],
  "lessons": ["先问问题是否解决，不要一上来就要求客户打分。","客户已经说明故障时，别再问一次。"]
});
