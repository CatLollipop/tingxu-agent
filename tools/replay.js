"use strict";
const { createAgent, labels } = require("../src/replay/agent.js");
const scenarios = require("../src/replay/scenarios.js");
const { readFileSync } = require("node:fs");
const flags = process.argv.slice(2);
let imported;
if (flags.includes("--file")) {
  const [_, filename] = flags.splice(flags.indexOf("--file"), 2);
  if (!filename || filename.startsWith("--")) throw new Error("请提供浏览器导出的 JSON 文件路径");
  const input = JSON.parse(readFileSync(filename, "utf8"));
  if (input.format !== "tingxu/1" || !input.simulated || !Array.isArray(input.events))
    throw new Error("文件不符合听序演练格式 tingxu/1");
  // 只从输入事件重建，忽略导出的状态快照，避免用预期结果反推行为。
  imported = { id: "import", title: "导入记录", events: input.events };
}
const select = flags.find(f => !f.startsWith("--"));
const targets = (imported ? [imported] : scenarios).filter(item => !select || select === item.id);
if (!targets.length || flags.some(f => f !== select && !["--json", "--cold"].includes(f))) {
  console.error("用法 npm run replay -- [" + scenarios.map(x => x.id).join("|") + " 或 --file 文件] [--cold] [--json]");
  process.exitCode = 1;
} else {
  const results = targets.map(({ id, title, events }) => {
    const agent = createAgent({ prepare: !flags.includes("--cold") });
    for (const e of events) agent.dispatch(e);
    const state = agent.state;
    if (!flags.includes("--json")) {
      console.log("\n【" + title + "】 " + id);
      for (const row of state.log) console.log(String(row.at).padStart(6) + " ms  " + row.action + "  " + row.detail);
      console.log("完播答复 " + state.delivered.length + "　待核实 " +
        ([...state.pending, ...state.unresolved].map(item => labels[item.topic]).join("、") || "无"));
    }
    return { id, state };
  });
  if (flags.includes("--json")) console.log(JSON.stringify(results, null, 2));
}
