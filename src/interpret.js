// 离线演练只识别有限词表。保留输入原文的责任在调用方，匹配结果不能作为回电授权。
(function (root) {
  "use strict";

  const MODELS = /云舟|星野/g;
  const CITIES = /武汉|杭州|上海|北京|深圳|广州|南京|成都|重庆|苏州|西安|天津|长沙|宁波|合肥|厦门|青岛|济南|郑州|佛山|东莞|福州|昆明|无锡|南昌|沈阳|大连|哈尔滨|石家庄|太原|南宁|贵阳|海口|珠海/g;
  const TOPICS = {
    store: /地址|位置|哪(?:里|儿|边)(?:可以|能|有|去)?(?:买|购车|看车|试驾|门店|展厅|店|4S店)|哪家店|在哪|怎么走|怎么买|附近(?:的|有)?(?:门店|店)|(?:门店|展厅|4S店|有店)(?=$|[呢吗啊])/gi,
    stock: /现车|现货|库存|有货|提车|多久能拿车/g,
    price: /价格|价钱|多少钱|多少[万块]|多贵|售价|报价|几万|什么价|落地价|起步价/g,
    seats: /几(?:个)?[座坐]|几人座|座位|坐(?:下)?(?:几|多少)(?:个)?人|能坐几位/g,
    hours: /营业时间|营业到|(?:几点钟?|什么时候|几时)(?:开始|结束)?(?:营业|上班|下班|开门|关门|打烊|闭店)|(?:开|营业)到几点|(?:开门|营业)吗/g
  };
  const CORRECTION = /(?:^|[,。!?、])(?:不对|说错了|听错了|我说的是|我没说)|(?:改成|换成|改到|换到|改为|我指的是|口误|搞错了)/;
  const REJECT_CALL = /(?:不用|不必|无需|不需要|不要|别|不想|停止|拒绝)(?:再|给我|跟我|让人|让他们|安排|接到|继续|有人|来)*(?:回电|回访|打电话|打给我|打过来|来电|打了|联系我|联系了|打$)|(?:回电|回访)(?:就)?(?:不用了|不需要了|免了)/;
  const WAIT = /(?:稍等|等一下|等会儿?|等等|等一等|等我一下|等一会儿?)(?:啊|哈|吧)?$|(?:^|[,。!?、])(?:请)?(?:稍等|等一下|等会儿?|等我|等等|让我)?我?(?:先|再)?(?:查一下|找一下|查个东西|想一想|想想|想一下|看看|看一下|确认一下)(?:啊|哈|吧)?$/;
  const FRAGMENT = /(?:我想问(?:一下)?|我想说|我想看|我想了解(?:一下)?|你们|那个|我这边|现在是|我在|我说的是|我的意思是|然后|就是|如果|今天是20\d?)$/;

  // 改口时取最后一个有效值；并列或二选一时不替客户挑选。
  function entity(text, pattern) {
    let value = null;
    let corrected = false;
    let ambiguous = false;
    for (const match of text.matchAll(pattern)) {
      const prefix = text.slice(0, match.index);
      if (/(?:不是|不在|不去|不看|不要|不选)(?:在|去|看)?$/.test(prefix)) {
        corrected = true;
        continue;
      }
      if (value && value !== match[0]) {
        if (/(?:改|改到|改成|改为|换|换到|换成|还是选|[,。]是|我要|我想看)$/.test(prefix)) {
          corrected = true;
        } else {
          ambiguous = true;
        }
      }
      value = match[0];
    }
    // 只否认原值却未给出替代值时，需要澄清，不能继续沿用上次的值。
    return { value: ambiguous ? null : value, corrected, ambiguous: ambiguous || (corrected && !value) };
  }

  function topicOrder(text, withdrawn) {
    const hits = [];
    for (const [topic, pattern] of Object.entries(TOPICS)) {
      for (const match of text.matchAll(pattern)) {
        const prefix = text.slice(0, match.index);
        const suffix = text.slice(match.index + match[0].length);
        if (/(?:不|别|不用|不是)(?:想|要|再)?(?:问|说|谈|聊|看|管|讲|介绍|关心|考虑|了解)(?:的是|的)?$/.test(prefix)
            || /^(?:先|暂时)?(?:不问|不谈|不看|不考虑|不说|不重要)/.test(suffix)) {
          withdrawn.push(topic);
          continue;
        }
        hits.push({ topic, index: match.index });
        break;
      }
    }
    return hits.sort((a, b) => a.index - b.index).map(hit => hit.topic);
  }

  function interpret(input) {
    const raw = input.normalize("NFKC").replace(/\s+/g, "");
    const text = raw.replace(/[。,.!?、~]+$/, "");
    const model = entity(text, MODELS);
    const city = entity(text, CITIES);
    const withdrawn = [];
    const topics = topicOrder(text, withdrawn);
    const uncertainFields = [];
    if (model.ambiguous) uncertainFields.push("model");
    if (city.ambiguous) uncertainFields.push("city");
    const noCallback = REJECT_CALL.test(text);
    const goodbye = /再见|拜拜|挂了|先这样|到这里吧/.test(text);
    const greeting = /^(?:喂|您好|你好|哈喽|嗨|hello|hi)(?:啊|呀|喂|你好|您好|在吗|[,。])*$/i.test(text);
    let hold = null;
    if (!noCallback && !goodbye) {
      if (WAIT.test(text)) hold = "wait";
      else if (FRAGMENT.test(text) || /\.{3,}$/.test(raw)) hold = "fragment";
    }
    return {
      model: model.value,
      city: city.value,
      topics,
      withdrawn,
      uncertainFields,
      hold,
      noCallback,
      correction: model.corrected || city.corrected || CORRECTION.test(text),
      uncertain: model.ambiguous || city.ambiguous || /不确定|没听清|听不清|噪[声音]|听不见|不知道是哪/.test(text),
      goodbye,
      greeting
    };
  }

  root.TingxuInterpret = { interpret };
  if (typeof module !== "undefined" && module.exports) module.exports = root.TingxuInterpret;
})(globalThis);
