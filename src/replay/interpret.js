// 离线演练只识别有限词表。保留输入原文的责任在调用方，匹配结果不能作为回电授权。
(function (root) {
  "use strict";

  const MODELS = /云舟|星野/g;
  const CITIES = /武汉|杭州|上海|北京|深圳|广州|南京|成都|重庆|苏州|西安|天津|长沙|宁波|合肥|厦门|青岛|济南|郑州|佛山|东莞|福州|昆明|无锡|南昌|沈阳|大连|哈尔滨|石家庄|太原|南宁|贵阳|海口|珠海/g;
  const TOPICS = {
    store: /(?:门店|店|展厅|4S店)(?:的|开)?(?:地址|位置|在哪|离我多远)|地址|位置|哪(?:里|儿|边|家)(?:可以|能|有|去)?(?:买|购车|看车|试驾|门店|展厅|店|4S店)|怎么走|怎么买|(?:附近|旁边|就近|最近|离我最近|离家近)(?:的|有|有没有)?(?:门店|展厅|4S店|店)|(?:找|查|推荐)(?:一下|个|一家|家)?(?:门店|展厅|4S店|店)|(?:门店|展厅|4S店|有店)(?=$|[呢吗啊没])/gi,
    stock: /现车|现货|库存|有货|有没有车|车源/g,
    delivery: /提车(?:时间|日期)?|交付时间|交车时间|多久能拿车/g,
    price: /价格|价钱|多少钱|多少[万块]|多贵|售价|报价|几万|什么价|落地价|起步价/g,
    seats: /几(?:个)?[座坐]|几人座|座位|坐(?:下)?(?:几|多少)(?:个)?人|能坐几位|能装几个人|载几人/g,
    hours: /营业时间|营业到|(?:几点钟?|什么时候|几时)(?:开始|结束)?(?:营业|上班|下班|开门|关门|打烊|闭店)|(?:开|营业)到几点|(?:开门|营业)吗/g
  };
  const CORRECTION = /(?:^|[,。!?、])(?:不对|说错了|听错了|我说的是|我没说)|(?:改成|换成|改到|换到|改为|我指的是|口误|搞错了)/;
  // “别再打”可在同一终稿里接本通问题。按分句判断，避免把“别再打折”等表达当成回电拒绝。
  const REJECT_CALL = /(?:不用|不必|无需|不需要|不要|别|不想|停止|拒绝)(?:再|给我|跟我|让人|让他们|安排|接到|继续|有人|来)*(?:回电|回拨|回访|打电话|打给我|打过来|来电|打了|联系我|联系了|打(?=$|[,。.!?、]))|(?:回电|回访|回拨)(?:就)?(?:不用了|不需要了|免了)|(?:没有|没|不)同意(?:你们|你|再|给我|安排)*(?:回拨|回电|回访)/;
  const WAIT = /(?:稍等|等一下|等会儿?|等等|等一等|等我一下|等一会儿?)(?:啊|哈|吧)?$|(?:^|[,。!?、])(?:请)?(?:稍等|等一下|等会儿?|等我|等等|让我)?我?(?:先|再)?(?:查一下|找一下|查个东西|想一想|想想|想一下|看看|看一下|确认一下)(?:啊|哈|吧)?$/;
  // 只对明显缺少后半句的结构让出话轮。“如果有现车多少钱”已经是完整问题。
  const FRAGMENT = /(?:我想问(?:一下)?|我想说|我想看|我想了解(?:一下)?|你们在?|那个|我这边|现在是|我在|我说的是|我的意思是|然后|就是|如果|今天是20\d?|(?:手机|电话)号码?(?:还是|是)\d{1,4}|(?:你|您)这样吧|(?:你|您)什么|我记得|我觉得|我打断一下|就把|还有个|(?:^|[,。])(?:应该|但是|不过|就|如|你|您|我|咱们|你要|你+给我)|如果[^,。!?]{1,24}的话)$/;

  // 变化信号描述本轮表达的范围，不含任何联系方式，也不能作为联系或办理授权。
  const CHANGE = {
    deferVisit: /(?:先|暂时)?(?:不急着|暂缓|推迟)(?:预约|试驾|订地方|看车)|(?:试驾|到店|预约)(?:的事)?(?:以后|回头|后面|下次|晚点|改天)再说/,
    declineHome: /上门(?:服务|试驾|体验)?(?:也|就|暂时|先)?(?:不太|不)(?:用|想|需要|方便)|(?:不要|不用|不需要|不想)(?:你们|安排)?上门/,
    stopIntro: /(?:不想|不需要|不用|不要|不必|别|不)(?:再|继续|给我|跟我|听你们?)?(?:了解|介绍|讲解|讲|听介绍|听你讲)(?:一下)?(?:产品|车型|车子|这款车|这个)?(?:了|啦|吧|啊|$)|(?:介绍|讲解)(?:就|先)?(?:不用了|算了)/,
    retractLast: /(?:刚才|刚刚|前面|之前|上次|上一句|方才).{0,10}(?:说错了|说反了|瞎说|乱说|不算|作废|收回|撤回|开玩笑)|(?:收回|撤回)(?:我)?(?:刚才|刚刚|前面|上一句|之前)(?:说的)?/,
    changeContact: /(?:换|改)(?:了|个|过|一下|一个|另一个|另外一个)?(?:手机号码?|电话号码|号码|微信号|联系方式|号)(?:了|啦|吧|$)|(?:改用|换成|改成|加我|用我|打我)(?:的)?(?:新|另(?:外)?一?个?|别|其他)(?:的)?(?:手机|号码?|电话|微信)|(?:手机号码?|电话|号码|微信号|联系方式)(?:已经|早就)?(?:换了|改了|不用了|作废)/,
    declineContact: /(?:别|不|不用|不要|不想|不同意|不需要|不方便|不让)(?:再|你们|给我)?(?:加我|加微信|加好友|加我的微信|加您微信|发短信)|(?:微信号?|好友)(?:先|就)?(?:不加|不用加|别加|不方便给)|加个?微信(?:可能)?不太方便/,
    changeBrand: /(?:看|买|选|考虑)的品牌(?:并)?不是|(?:改|换|还是|决定|那我去)(?:买|看|成|选)(?:其他品牌|其他牌子|另一个品牌|别的|另一家)|(?:(?:看|买|选|考虑)的车(?:并)?不是|(?:改|换|还是|决定)(?:买|看|成|选))(?:演示汽车|示例品牌甲|示例品牌乙|竞品品牌)(?:的|吧|了|$)/,
    endInterest: /不(?:打算|准备|考虑|想|再)?(?:买车|购车|看车)(?:了|啦|$)|没(?:有)?(?:购车|买车)(?:计划|打算|意向)|(?:已经|刚刚|刚)(?:把车|车)?(?:买|订|提)(?:了车|完车|车了)|(?:车|车子)(?:已经|刚刚|刚)(?:买|订|提)了/,
    declineVisit: /(?:不想|不要|不打算|不愿意|不准备|不方便|不)(?:再)?(?:去|到)(?:你们的?)?(?:门店|店里|展厅|4S店)(?:了|啦|吧|$)/i
  };
  const STOP_STORE = /(?:取消|不用|不必|别|不需要|不要|不想|不)(?:再)?(?:帮我|给我)?(?:找|查|说|告诉我|推荐)(?:一下|个|一家|家)?(?:附近的?|就近的?)?(?:门店|地址|店|展厅)|(?:门店|店|地址|哪里有店|店在哪)(?:就|先)?(?:算了|不用了|不要了|不用说|不用查|别查|不问了)/;

  // 改口时取最后一个有效值；并列或二选一时不替客户挑选。
  function entity(text, pattern, checkDenial=false) {
    let value = null;
    let corrected = false;
    let ambiguous = false;
    for (const match of text.matchAll(pattern)) {
      const prefix = text.slice(0, match.index);
      if ((checkDenial && deniedMention.test(prefix)) ||
          /(?:不是|不在|不去|不看|不要|不选|不想去|不考虑|别改到|别换到)(?:在|去|看)?$/.test(prefix)) {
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

  const deniedMention=/(?:没说|没有说)(?:想|要)?$/;
  // 否定只约束本分句。后句可以撤回前句，也允许明确重提刚撤回的事情。
  function requests(text) {
    const topics = new Set(), withdrawn = new Set(), changes = new Set();
    function setRequest(topic, cancel) {
      (cancel ? topics : withdrawn).delete(topic);
      (cancel ? withdrawn : topics).add(topic);
    }
    for (const clause of text.split(/[,。!?、;]|(?:但是|不过|但|而是)/)) {
      if (!clause) continue;
      const denied = /(?:不是|并非|没说|没有说)(?:说|我|让你)?(?:不|别)/.test(clause);
      if (!denied) {
        for (const [key, pattern] of Object.entries(CHANGE)) {
          if (!pattern.test(clause)) continue;
          if (key === "stopIntro" && /(?:^|我|并)不了解/.test(clause)) continue;
          if ((key === "changeBrand" || key === "changeContact") && /如果|假如|要是|能不能|可以吗|了吗$/.test(clause)) continue;
          if (key === "changeContact" && /(?:没|没有|不|别|不用|不要|不想)(?:再)?(?:换|改|用|加|打)/.test(clause)) continue;
          changes.add(key);
        }
      }
      const cancelStore = !denied && (STOP_STORE.test(clause) ||
        /(?:别|不要|不用)告诉我(?:附近|这边)?有哪些(?:门店|店|展厅)/.test(clause));
      if (cancelStore) setRequest("store", true);
      const hits = [];
      for (const [topic, pattern] of Object.entries(TOPICS)) {
        const m = clause.matchAll(pattern).next().value;
        if (!m) continue;
        const index = m.index;
        const prefix = clause.slice(0, index);
        const suffix = clause.slice(index + m[0].length);
        if (topic === "delivery" && CHANGE.endInterest.test(clause) && !/多久|什么时候|时间|几天/.test(clause)) continue;
        if (topic === "store") {
          if (cancelStore || CHANGE.declineVisit.test(clause) && !/地址|位置|在哪/.test(clause)) continue;
          if (deniedMention.test(prefix)) continue;
          // 只问附近店的营业时间、库存或联系销售，不足以证明还要报地址。
          if (/营业|关门|开门|几点|打烊|现车|库存|加我|微信|顾问|销售/.test(suffix)
              && !/地址|位置|在哪|怎么走|找|查|推荐/.test(clause)) continue;
        }
        const cancel = !denied && (/(?:不|别|不用|不是|不需要|没让你)(?:想|要|再)?(?:问|说|谈|聊|看|管|讲|介绍|关心|考虑|了解)(?:的是|的)?$|(?:不要|不用|不需要)$/.test(prefix)
          || /^(?:先|就|暂时)?(?:不问|不谈|不看|不考虑|不说|不重要|不要了)/.test(suffix));
        hits.push({ topic, index, cancel });
      }
      if (!cancelStore && /(?:门店|展厅|店铺)的?信息在哪|哪里有+(?:门店|展厅|店)|有哪些(?:门店|展厅|店)/.test(clause) &&
          !/不问|不想|不用|不是|别说|营业|关门|库存|现车/.test(clause))
        hits.push({topic:"store", index:clause.indexOf("信息在哪"), cancel:false});
      for (const hit of hits.sort((a,b) => a.index - b.index)) setRequest(hit.topic, hit.cancel);
    }
    // 不去门店与索要地址可以同时成立。明确问了地址时保留该问题。
    if (changes.has("declineVisit") && !topics.has("store")) withdrawn.add("store");
    return { topics:[...topics], withdrawn:[...withdrawn], ...(changes.size ? {changes:[...changes]} : {}) };
  }

  // 弱信号只要求复核，不直接覆盖已经核实的条件。“我说下午”没有说清哪一天。
  function reviewChange(text) {
    if (/^(?:如果|假如|要是)|(?:不是|没说|并非)不/.test(text)) return null;
    if (/(?:改用|换成|换个|改成)(?:手机|电话|微信|短信)|(?:不加|不方便|不用).{0,10}(?:电话|短信)|短信.{0,14}微信.{0,5}不方便/.test(text))
      return "channel";
    if (/(?:记|听|弄|输|报|打|说|搞|理解)(?:入|解)?错|又问我|重新(?:给你)?(?:说|报|复述)|(?:号码|尾号|最后).{0,6}(?:少|多)了/.test(text))
      return "dispute";
    if (/(?:^|[,。])(?:嗯|哎|啊)?(?:我是说|我(?:都|刚才|之前|已经)?说(?:了|的是)?|我问的是).+/.test(text))
      return "restate";
    if (/(?:没空|不方便|不行).{0,8}(?:我要|换到|改到|改成)|(?:改|换)(?:成|到|为)(?:明天|后天|下周|星期|周|下个|本周|下午|上午)/.test(text))
      return "schedule";
    if (/(?:不要|不在|不是|不去)[\u3400-\u9fff]{1,6}(?:区|市|县)|(?:不买|不去|不看)了|(?:不想去|不去了)$|(?:不要|不是)(?:油车|电车|纯电车|这一款|上一款)/.test(text))
      return "preference";
    return null;
  }

  // 可识别但本岗位不能办理的事，单独留下原文给上层。请求发资料不代表已同意回电。
  function otherRequests(text) {
    const found = new Set();
    for (const part of text.split(/[,。!?、;]|(?:但是|不过|但|而是)/)) {
      if (/不用|别再|不要|不想|不必|不需要|不方便|没打算|暂时不|以后再|回头再|后面再/.test(part)) continue;
      if (/(?:问|看|了解|介绍|告诉|咨询|发给|有没有|多少|哪些|哪款|是什么|能不能|吗|如何|差别|比较|有什么)/.test(part)) {
        if (/金融方案|贷款|月供|首付|分期/.test(part)) found.add("finance");
        if (/配置|版本|选装|天窗/.test(part)) found.add("spec");
        if (/折扣|优惠|补贴/.test(part)) found.add("promotion");
        if (/介绍.{0,5}车型|哪些车型|什么车型|哪款车/.test(part)) found.add("vehicle");
      }
      if (/(?:我|请|帮|给|把|先|能|可以).{0,8}加个?(?:微信|手机号)|(?:发|寄|传).{0,8}(?:资料|短信|方案)|(?:资料|方案|短信).{0,6}发/.test(part))
        found.add("materials");
      if (!REJECT_CALL.test(text) && /(?:给我|到时候|请|再|让顾问)(?:来|给我)?(?:打电话|回电|联系我)/.test(part))
        found.add("contact");
    }
    return [...found];
  }

  function interpret(input) {
    const raw = input.normalize("NFKC").replace(/\s+/g, "");
    const text = raw.replace(/[。,.!?、~]+$/, "");
    const model = entity(text, MODELS);
    const city = entity(text, CITIES);
    const intents = requests(text);
    const review = reviewChange(text);
    const extra = otherRequests(text);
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
      ...intents,
      ...(review ? {review} : {}),
      ...(extra.length ? {extra} : {}),
      uncertainFields,
      hold,
      noCallback,
      correction: model.corrected || city.corrected ||
        (CORRECTION.test(text) && (!intents.changes || !!city.value || !!model.value)),
      uncertain: model.ambiguous || city.ambiguous || /不确定|没听清|听不清|噪[声音]|听不见|不知道是哪/.test(text),
      goodbye,
      greeting
    };
  }

  root.TingxuInterpret = { interpret };
  if (typeof module !== "undefined" && module.exports) module.exports = {interpret,entity};
})(globalThis);
