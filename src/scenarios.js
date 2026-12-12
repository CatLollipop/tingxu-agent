(function (root) {
  "use strict";
  // 合成输入与演示时钟。脚本只给事件，回答始终由运行内核生成。
  const final = (at, text) => ({ at, type: "final", text });
  const partial = (at, text) => ({ at, type: "partial", text });
  const play = (at, id) => ({ at, type: "play", id });
  const done = (at, id) => ({ at, type: "done", id });
  const scenarios = [
    {
      id: "change", title: "中途改口", subtitle: "从武汉改到杭州", start: 4,
      goal: "客户改口后撤销旧答复。即使旧回执迟到，也只能确认杭州门店的回答。",
      events: [
        partial(420, "我想在武汉看云舟，哪里有店"),
        final(850, "我想在武汉看云舟，哪里有店？"), play(1130, 1),
        { at: 1540, type: "sound" }, final(2390, "不对，不是武汉，改成杭州。"),
        done(2460, 1), play(2670, 2), done(5440, 2)
      ]
    },
    {
      id: "insert", title: "插问后补答", subtitle: "先回答价格，再回到门店", start: 0,
      goal: "先处理插入的价格问题，等价格播完再补答没说完的门店地址。",
      events: [
        final(600, "武汉的店在哪里？"), play(890, 1), { at: 1260, type: "sound" },
        final(2120, "先说云舟多少钱？"), play(2480, 2), done(4190, 2),
        play(4450, 3), done(7280, 3)
      ]
    },
    {
      id: "wait", title: "等客户说完", subtitle: "半句话与明确等待", start: 0,
      goal: "给客户留出思考时间。明确要求等待期间不主动催问，续说后再回答。",
      events: [
        final(410, "我想问一下……"), { at: 1420, type: "tick" },
        final(1880, "那台云舟是几座？"), play(2220, 1), done(3810, 1),
        final(4830, "我先查一下，等我一下。"), { at: 10500, type: "tick" },
        final(11120, "星野是几座？"), play(11400, 2), done(13070, 2)
      ]
    },
    {
      id: "noise", title: "环境声误停", subtitle: "暂缓后恢复同一段播放", start: 0,
      goal: "先暂停观察。确认是环境声，恢复同一段，避免把上半句重说一遍。",
      events: [
        final(540, "杭州这家店几点关门？"), play(880, 1), { at: 1710, type: "sound" },
        { at: 2080, type: "quiet" }, done(4040, 1)
      ]
    },
    {
      id: "stock", title: "查不到现车", subtitle: "缺少证据时明确说明", start: 0,
      goal: "澄清城市，承认无法查询实时库存。即使说明已播完，库存问题仍要标为待核实。",
      events: [
        final(550, "星野有现车吗？"), play(940, 1), done(2710, 1),
        final(3500, "武汉。"), play(3810, 2), done(7420, 2)
      ]
    },
    {
      id: "decline", title: "拒绝回电", subtitle: "回答主动提问后结束", start: 0,
      goal: "客户拒绝回电时，仍回答他主动提出的营业时间问题，随后礼貌结束。",
      events: [
        partial(400, "你们武汉门店几点关门"),
        final(1420, "以后别给我打电话了，武汉门店几点关门？"),
        play(1760, 1), done(4330, 1), play(4500, 2), done(6740, 2)
      ]
    },
    {
      id: "discard", title: "预测落空", subtitle: "临时稿和终稿的车型不同", start: 0,
      goal: "临时稿只预读资料。两次识别的车型不同，要舍弃预备答案，按正式终稿生成。",
      events: [
        partial(560, "星野多少钱"), final(1600, "不是星野，是云舟，多少钱？"),
        play(1960, 1), done(3890, 1)
      ]
    }
  ];
  if (typeof module !== "undefined" && module.exports) module.exports = scenarios;
  else root.TingxuScenarios = scenarios;
})(globalThis);
