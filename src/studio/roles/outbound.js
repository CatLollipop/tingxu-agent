"use strict";
const prompt=require("../../shared/prompt").promptFor(__filename);

module.exports=()=>({
  prompt,
  "id": "outbound",
  "title": "购车意向回访 · 示例",
  "localSource": "outbound-example.local.json",
  "sourceTenant": "demo-vehicle-support",
  "sourceNote": "示例资料供本机对练使用。正式使用前请核对资料适用范围。",
  "scenes": ["有计划，我想先搞清楚旧车能抵多少钱。","电话就不用了，我还想看看车内的图片。","我没有别的问题了，后续也不用联系。"],
  "lessons": ["客户已经有明确需求时，尽快说清销售能帮什么。","客户只想了解时，不要一直介绍车型。","客户选了微信，就别再问能不能打电话了。"]
});
