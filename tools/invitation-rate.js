"use strict";
const fs = require("node:fs");

// 每份名单只看一个邀约目标。由业务提供脱敏编号、分母标记和核实结果，
// 无核实结果必须显式填 null，避免列名拼错后整批被误判为未核。
function score(batch) {
  const {goal, definition, calls} = batch || {};
  if (!["到店", "试驾"].includes(goal) || typeof definition !== "string" || !definition.trim() ||
      !Array.isArray(calls)) throw Error("需要邀约目标、业务口径和通话名单");
  const seen = new Set();
  let success = 0, failure = 0, unverified = 0, excluded = 0;
  for (const [index, row] of calls.entries()) {
    const {callId, included, verified} = row || {};
    const label = "名单第" + (index + 1) + "条";
    if (typeof callId !== "string" || !callId.trim() || typeof included !== "boolean")
      throw Error(label + "缺少有效编号或分母标记");
    if (seen.has(callId.trim())) throw Error(label + "通话编号重复");
    seen.add(callId.trim());
    if (verified !== null && (verified?.goal !== goal || !["成功", "失败"].includes(verified.result)))
      throw Error(label + "须提供同一邀约目标的业务核实结果，未核填 null");
    if (!included) excluded++;
    else if (!verified) unverified++;
    else if (verified.result === "成功") success++;
    else failure++;
  }
  // 未核仍属于分母。上下界仅表示所有未核分别失败或成功时的极值。
  const included = calls.length - excluded;
  const lower = included ? success / included : null;
  const upper = included ? (success + unverified) / included : null;
  return {goal, definition, included, excluded, success, failure, unverified,
    rate: unverified ? null : lower, lower, upper};
}
module.exports = {score};

if (require.main === module) {
  try {
    const file = process.argv[2];
    if (!file) throw Error("用法 node tools/invitation-rate.js <名单.json 或 ->");
    const data = fs.readFileSync(file === "-" ? 0 : file, "utf8");
    console.log(JSON.stringify(score(JSON.parse(data)), null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "名单不是有效 JSON" : error.message);
    process.exitCode = 1;
  }
}
