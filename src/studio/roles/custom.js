"use strict";
const prompt=require("../../shared/prompt").promptFor(__filename);

module.exports=()=>({
  prompt,
  "id": "custom",
  "title": "自定义岗位",
  "scenes": ["现在不方便。","你先等一下。"],
  "lessons": ["用一句话确认自己有没有理解错。"]
});
