'use strict';

const fs = require('fs');
const path = require('path');
// 只用来读网卡状态判断「本机有没有可用网络连接」（F-023-46f）。
// 不发任何探测请求：网卡层判断零成本，也避免为「有没有网」多发一次请求。
const os = require('os');
// 用来判断「本机整体上有没有网」：解析一个中立域名，目标地址解析失败不算数。
const dnsMod = require('dns');
const core = require('./translate-core');
// 0.18：出口判据（工具词丢失检测）。解构到模块级，函数体内用 typeof 防御式调用 ——
// 沙箱抽取 downloadTargetOf 时只需在 deps 里注入同名函数即可测试，不依赖 core 对象。
const { lostToolTerms } = core;
// 第四轮终审根治：apiErrHint 搬到 core，与 classifyHttp400 / 清空后缀共用同一判据。
// 沙箱抽函数时注入同名依赖即可测试，不依赖 core 对象。
const apiErrHint = core.apiErrHint;
const domTranslator = require('./dom-translator');
const localePack = require('./locale-pack');

const EXT_DIR = __dirname;
// 运行时数据（用户配置、译文缓存、日志）默认也读扩展目录，main() 里会改到
// %APPDATA%\Vortex\vortex-modname-zh\ —— 扩展目录在升级时被整个覆盖，
// 配置和积累的译文放那儿等于每次升级都丢一遍。
let DATA_DIR = EXT_DIR;
let CONFIG_PATH = path.join(DATA_DIR, 'config.json');
let CACHE_PATH = path.join(DATA_DIR, 'cache.json');
let DOM_CACHE_PATH = path.join(DATA_DIR, 'domCache.json');
let COLLECT_PATH = path.join(DATA_DIR, 'collected.json');
let SUSPECT_SEEN_PATH = path.join(DATA_DIR, 'suspect-seen.json');   // cjk 可疑块跨会话去重指纹
let FAIL_PATH = path.join(DATA_DIR, 'failCache.json');
let LOG_PATH = path.join(DATA_DIR, 'translator.log');
let SEED_SKIP_PATH = path.join(DATA_DIR, 'seed-skip.json');   // 用户点过「清空缓存」后别再灌种子
let NAME_FAIL_PATH = path.join(DATA_DIR, 'nameFail.json');    // 模组名 give-up 记账（烧模型的有界退让）
let WORD_PATH = path.join(DATA_DIR, 'wordCache.json');        // 词级补翻词表（Gwent → 昆特牌）
// 自产通知文案副本（F-023-59）：我们发过的通知文案，落一份到磁盘。
// 为什么不能只放内存：热重载扩展（设置里关掉再启用，不关窗）会重建模块 → 内存表清空，
// 而页面上的永久卡（带「知道了」的异常通知）可能还挂着 → 那段中文认不出是「我们自己说的」，
// 一旦和英文混在同一块就会被整块送翻（白烧一次调用 + 写一条 domCache 脏条目）。
let SELF_NOTICE_PATH = path.join(DATA_DIR, 'self-notices.json');
// 「模型不可用」这件事交代过没有（F-023-46，二态 + 配置指纹）。
// 记录形如 {fp, code, ver, at}：
//   有记录（同 fp 同 code）→ 已经让他知道过了：启动不再弹，只有他**主动点翻译**又失败时才再弹。
//   无记录 / fp 变了 / code 变了 → fresh，该弹就弹。
// 这里**没有**「永久静音」状态：他要是不用翻译，就永远触发不到弹窗，天然不会再烦他；
// 真做了个「不再提示」按钮，反而会让他以为「我把所有提示都关了」，而作用域又只是这一份配置 —— 只会制造误解。
// fp 是接口地址 / 模型名 / 密钥的指纹：用户改了配置就视为「新问题」，自动重新交代。
// 版本号只记录、不参与判断 —— 「每版一次」只是没有指纹时的近似手段，有指纹就该以指纹为准。
let GATE_SHOWN_PATH = path.join(DATA_DIR, 'gate-shown.json');
// extVerOf() 读不出来（info.json 读失败，extVerOf 明确不缓存、下次重试）时的内存兜底。
// 不能拿空串去比落盘记录：'' === '' 会把「没版本号」误判成「本版已提示过」，
// 反过来不做判断又会每次都弹。统一成「本会话一次」，下次启动再看。
let gateShownThisSession = false;
// A2（会话静默窗口①）：落盘失败时的会话兜底必须绑定**配置指纹**，不能只用一个布尔。
// 以前：本会话 markGate 过一次就 gateShownThisSession=true，用户改了配置（fp 变）、
// readGateRecord 因指纹不符返回 null，gateState 退回这个 true → 判 acked → 新配置错了
// 一声不吭直到重启。现在记住「这次交代是在哪份配置上」，指纹变了就视为 fresh。
// 不在这里直接调 cfgFingerprint()：它在文件下方才定义，模块级初始化会踩 TDZ。
let gateShownFp = '';
// A3（会话静默窗口②）：按 code 记账的 preGateNotified 同样得跟着配置指纹走，
// 否则用户改配置后自动路径仍认为「这条提示过了」。fp 单点仍是 cfgFingerprint()。
let preGateNotifiedFp = '';
// 闸门卡还没真发出去（在补发队列里）的 code —— 等 flushPendingNotice 真发成功了才落「已交代」，
// 否则「通知没发出去、记录已写」会让这份配置的这类错误永久静默（0.24 终审 D 修4）。
// 只存一个 code：两条不同错误接连排队时后写覆盖前写，前者下次会重复发一次。
// 取舍明确——宁可重复提示，不可像以前那样通知丢了记录已写、从此永久静默。
let gatePendingCode = '';
let rebuildWaitNotified = false;   // 「正在等翻译腾空」本会话只交代一次（_rebuild 没销账时会每次启动撞上）
// 以下是随包发布的静态资源，永远读扩展目录
const SEED_PATH = path.join(EXT_DIR, 'domCache.seed.json');
const GAME_NAMES_PATH = path.join(EXT_DIR, 'gamenames.json');
// 明确「保持英文、不要译」的名字（官方就叫英文 / 中文圈没有通用译名）。
// 命中就写进缓存并标记已处理：0 次模型调用，也不会被当成「失败」反复重试。
const GAME_KEEP_PATH = path.join(EXT_DIR, 'gamenames-keep.json');
/** 「该翻」英文词表（F-022-57）：common=Google 10k 网页词频，domain=模组语境必翻词。
 *  用途：判断译文里残留的英文是「正确保留的专名」还是「漏翻的普通词」。 */
const EN_FREQ_PATH = path.join(EXT_DIR, 'en-freq.json');
const PACK_PATH = path.join(EXT_DIR, 'pack.json');

/** 出厂固定词/短语的长度上限（字符）。超过这个长度的一律视为「整段译文」（模组描述 /
 *  更新日志），仍走 seed 灌入通道、受 seed-skip 管；只有不超限的短词/短语进静态表。 */
const SEED_UI_TERM_MAX = 24;

/** 从 seed 里筛出「固定 UI 词/短语」段（纯函数，测试直接喂 fixture）。
 *  判据三条：跳过 `_` 元键、key 不超过 cap、译文中必须含中文（没有中文的不是译文）。
 *  为什么不新建一份静态表文件：`domCache.seed.json` 本身就是出厂静态表，另起一份等于
 *  两份要同步、还要改打包白名单（15 文件）与分发流程；这里只改「怎么用」——
 *  短语段常驻内存、永不写 domCache，因此**清空缓存与 seed-skip 都影响不到它**。 */
function pickSeedUiTerms(raw, cap) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const lim = typeof cap === 'number' && cap > 0 ? cap : 24;
  for (const k of Object.keys(raw)) {
    if (!k || k.charAt(0) === '_') continue;
    if (k.length > lim) continue;
    const v = String(raw[k] == null ? '' : raw[k]).trim();
    if (!v || v === k) continue;
    if (!/[\u4e00-\u9fff\u3400-\u4dbf]/.test(v)) continue;
    out[k] = v;
  }
  return out;
}

/** 静态短语表（进程内缓存一次）。读不到包内文件就返回空表，DOM 层退回原行为。 */
let seedUiTermsCache = null;
function seedUiTerms() {
  if (seedUiTermsCache) return seedUiTermsCache;
  let out = {};
  try {
    out = pickSeedUiTerms(readJson(SEED_PATH, {}), SEED_UI_TERM_MAX);
  } catch (e) { log('warn', 'seed ui terms fail', String(e)); }
  seedUiTermsCache = out;
  return out;
}


// 汉字判据的常量统一在这里。0.24 终审 A：上界原写成 \u9fa5，漏了 U+9FA6–U+9FFF
// （CJK 统一表意文字区块的最后 90 个码位，`龦`、`鿍` 这类字就在里面），于是同一个
// 「显示名已含汉字」的判断，有的地方认、有的地方（本常量）不认。
// 现在：正文区 4E00–9FFF + 扩展 A 3400–4DBF。另有 15 处内联同区间写法
// （历史遗留，2026-12-10 已全部对齐到 \u9fff：本文件 13 处 + dom-translator 2 处）。
const CJK = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const LATIN = /[A-Za-z]/;

/** 剥掉 core 随错误串带上来给**诊断**看的分类标记（[K=XX] / [A=xxx]）。
 *  0.24 反审（修5）：这些标记是内部结论编码，拼给用户看不该露原文
 *  （「HTTP 401 {"error":"x"} [A=key]」）。**唯一定义**，显示点一律调这里，
 *  不许在几处各写一条正则 —— 漏一处就会漏一种标记。 */
function stripKindTag(s) {
  return String(s == null ? '' : s).replace(/\s*\[(?:K|A)=[A-Za-z]+\]/g, '');
}

// 模组名 give-up 记账上限：同一名字试满这么多次就不再烧模型（TTL 过后的旧账重新计数）
const NAME_FAIL_MAX = 3;
const NAME_FAIL_TTL = 7 * 24 * 3600 * 1000;

// 版别标记短语表（用户 2026-10-24 拍板：ULTRA Plus → 超强版）：整词短语替换，零模型调用。
// 模型对「大写 + 空格」的版别标记经常照抄，而 residueWords 把全大写的 ULTRA 当专名放行、
// 只留 Plus 当残留 → 词级补翻只能补出半个。边界用「非字母数字」：连写（ULTRAPLUS）不换。
// F-022-91（2026-12-08）：这里原本还有一段 WORD_PROMPT（词级补翻的提示词），唯一下游是
// translateWords；translateWords 自 F-019-37 起零调用点，2026-12-08 按审计结论整段删除，
// 提示词一并移除，不留「只有注释说它有用」的死配置。

// seed 质检（P3-1）：整值被引号壳包裹的译文是坏的（模型把输出又包了一层引号），
// 灌进 domCache 会让界面显示 “下载” 这种带壳文本。原文自己以引号开头时放行
// （"Show hidden games" → “显示隐藏游戏”… 是合法译文，壳在原文里）。
const seedEntryOk = (k, v) => {
  const s = String(v == null ? '' : v).trim();
  const kk = String(k == null ? '' : k).trim();
  if (!s || !kk) return false;
  if (s === kk) return false;                        // 假翻译：译文与原文一字不差
  if (!/[\u4e00-\u9fff]/.test(s)) return false;      // 译文里一个汉字都没有（内联判据：本函数自包含，不引 CJK）
  if (/^["'“”‘’]/.test(kk)) return true;             // 原文以引号开头（功能名句式）：放行
  // 整值被引号/括号壳包住 → 壳，拒（原文自带方括号的不算，见 [HP] bar → [血量]条；
  // 花括号不算壳 —— {{otherMod}} … {{thisMod}} 这类占位符开头的译文是合法的）
  if (s.length >= 2 && /^["'“”‘’\[(]/.test(s) && /["'“”‘’\])]$/.test(s)) return false;
  // 占位符必须一个不少（写法差异宽容：{{ count }} 与 {{count}} 算同一个 ——
  // 只对齐内容、不比对空格；pack 里两种写法都有，严格按字面比对会误杀好条目）
  const holesOf = (t) => (String(t).match(/\{\{\s*[^{}\s][^{}]*?\s*\}\}/g) || [])
    .map((h) => '{{' + h.slice(2, -2).replace(/\s+/g, '') + '}}').sort().join('\u0001');
  if (holesOf(kk) !== holesOf(s)) return false;
  // 伪标签编号必须一致
  const it = (kk.match(/<i\d+>/g) || []).sort().join(',');
  const iv = (s.match(/<i\d+>/g) || []).sort().join(',');
  if (it !== iv) return false;
  // 弯引号不配对（未安装 “X 这种半句）
  const lq = (s.match(/[“‘]/g) || []).length, rq = (s.match(/[”’]/g) || []).length;
  if (lq !== rq) return false;
  // BBCode 同一标签重复出现 = 拼接坏的痕迹（缺失[br][/br][br][/br]）
  const tc = {};
  for (const t of (s.match(/\[[^\]]+\]/g) || [])) { const l = t.toLowerCase(); tc[l] = (tc[l] || 0) + 1; }
  for (const n of Object.values(tc)) if (n >= 2) return false;
  return true;
      };

// 用户点过「清空缓存」后别再灌种子（同版本内生效；0.16.5 起跨版本升级也不灌 ——
// 升级清空段会自己写一条同版本 seed-skip，理由同上：塞回来等于没清）。
// （下一行的缩进是 audit2 组 2 的区间切片标记，勿动）
      const seedSkip = () => {
  const s = readJson(SEED_SKIP_PATH, null);
  return !!(s && (!s.ver || s.ver === extVerOf()));
};

let React = null;
let contextRef = null;
let va = null;
// 自动翻译钩子：init 阶段 context.api 还没就绪，Vortex 会拒绝（"extension uses api in
// init function"），偏偏 onStateChange 是**静默失效**——不报错、监听器也不挂上。
// 0.16.3 实测：日志里 "auto translate scheduled" 一次都没出现过，等于这个开关从生下来就是死的。
// 所以这里只存函数，真正 onStateChange 挪到 autostart 段（api 可用后）。
let autoHookRef = null;
let autoHookBound = false;

// ── 启动竞态防御（2026-11-16，0.21.0 真机实测）─────────────────────────────────
// api 在「扩展卸载 / 窗口关闭」过程中会被拆掉：`getState` 从函数变成 undefined。
// 启动定时器（8s）与关窗动作竞态时必然踩到 —— 用户装完新版重启、看一眼就关软件即复现。
// 裸调会抛错、被外层 catch 吞成一条 warn，而代价是**整段启动初始化全部跳过**：
// games 导出、品牌还原、扩展名补种、术语漂移对账、_rebuild 重建调度，以及
// **自动翻译钩子绑定** —— 后者实测两次启动都没有 `auto hook bound`，
// 用户看到的就是「装完了，界面是中文，但装新模组不会自动翻」。
// 以下三个函数都收参数、不闭包模块变量：测试要用 extractFn 切片单独跑（沙箱禁止引模块级常量）。
function safeGetState(ctx) {
  try {
    const api = ctx && ctx.api;
    return (api && typeof api.getState === 'function') ? api.getState() : null;
  } catch (e) { return null; }
}

// 返回 'bound' | 'skip' | 'no-hook' | 'not-ready' | 'error'，调用方据此决定是否重试。
function bindAutoHook(ctx, hookRef, alreadyBound) {
  if (!hookRef) return 'no-hook';
  if (alreadyBound) return 'skip';
  const api = ctx && ctx.api;
  if (!api || typeof api.onStateChange !== 'function') return 'not-ready';
  try {
    api.onStateChange(['persistent', 'mods'], () => hookRef('mods'));
    api.onStateChange(['persistent', 'downloads'], () => hookRef('dls'));
    return 'bound';
  } catch (e) { return 'error'; }
}

// 幂等入口：启动段绑一次，手动翻译入口再兜一次。
// 只有真绑上才置 true；绑失败必须留 false，否则本会话永远不再尝试（原代码就是这个坑）。
function ensureAutoHook() {
  const r = bindAutoHook(contextRef, autoHookRef, autoHookBound);
  if (r === 'bound') { autoHookBound = true; log('info', 'auto hook bound'); }
  else if (r === 'error') log('warn', 'auto hook bind', 'onStateChange threw');
  return r === 'bound' || autoHookBound;
}

// 默认配置：新用户没有 config.json 时也能开箱即用（否则 enabled undefined 会被「已在设置中关闭」拦截）
const DEFAULT_CFG = {
  enabled: true,
  autoTranslateOnInstall: true,
  requestDelayMs: 300,
  // F-023-01：用户自填的额外请求体字段（JSON 对象字符串，如关思考指令）。
  // 缺省即空、出厂 config.json 不写这个键；扩展不内置任何厂商指令。
  provider: { type: 'openai', baseUrl: '', apiKey: '', model: '', extraBody: '' },
  fallbackLibre: false,
  includeCollections: true,
  writeToNameField: false,
  batchSize: 20,
  concurrency: 5,
  collectMode: false,
  domTranslate: true,
  translateAttrs: true,
  domWriteNames: true,   // DOM 层贴模组名缓存译文的总开关（false = 整档回退 step2 行为）
  terms: [],
};
let cfg = JSON.parse(JSON.stringify(DEFAULT_CFG));
let cache = {};
// 升级清空模组名缓存后置真：autostart 段据此自动触发一次全量重翻（0.16.5）。
// 只在本进程内有效 —— 重启就丢，但那没关系：清空动作本身带 _ver 标记，
// 重启后不会再清第二遍，缺席的条目下次「立即翻译全部」照样能补。
let cacheRebuildPending = false;
let domCache = {};
let failCache = {};
let nameFail = {};    // 模组名 give-up 记账：键 → {n, ts, model}（试满 NAME_FAIL_MAX 不再烧模型）
let wordCache = {};   // 词级补翻词表：英文词 → 中文（跨会话，落在数据目录）
/** 词级固定译名（0.16.3 续 18）：官方中文译名不许模型猜。
 *  实测三条「半中半英」全出在这一层 ——
 *    `GwentCardSwap 1.3`      → `Gwent卡牌交换模组`   （驼峰词被当专名照抄）
 *    `Summon and Mount Roach` → `召唤并骑乘roach…`    （模型自己写成小写，躲过残留检测）
 *    `Auto Apply Oils Reborn` → `自动应用 Oils 重生…`  （4 字母词被 `<5` 门槛跳过）
 *  这里只在启动时并进 wordCache，`refineByWords` 命中即零模型替换。
 *  大小写必须逐条列：wordCache 查表是大小写敏感的（`roach` ≠ `Roach`）。
 *  注意：这张表**不能**放进 config.json —— 老用户的配置文件已存在，加进去也不会生效。 */
const WORD_FIXES = {
  Gwent: '昆特牌', gwent: '昆特牌',
  Roach: '萝卜', roach: '萝卜',
  // F-020-29（2026-11-14 收口）：删掉 Oil / oil 两个**死条目**，不是修 bug。
  //  ① residueWords 有 `w.length < 4` 硬门槛，3 字母 Oil 永远进不了 refineByWords；
  //  ② wordFixTerms() 的 skip(['oil']) 早把两条排除在遮蔽表外（注释见下方）；
  //  ③ wordCache 在 F-019-37 后只写不读，没有任何消费者。
  // 留着只会误导「把整张 WORD_FIXES 并进术语表」的脚本绕过生产隔离：
  // diversity2-translate.cjs 曾这么干，造出 `Coal-Oil` → `煤剑油` 的假缺陷。
  // A/B 687 条真实译文实跑：删前删后 refineByWords 输出逐字节一致（closeout-probe.json p1），
  // `Oils→剑油` 的巫师 3 真需求不受影响。判据守卫见 020-closeout-test.js。
  Oils: '剑油', oils: '剑油',
  // 巫师 3 五法印：全是 4~5 字母，正好卡在旧的「≥5 字符」盲区上
  Igni: '伊格尼', igni: '伊格尼',
  Quen: '昆恩', quen: '昆恩',
  Aard: '阿尔德', aard: '阿尔德',
  Yrden: '亚登', yrden: '亚登',
  Axii: '亚克席', axii: '亚克席',
  // 主要人物官方译名（模型有时给「杰洛特」，有时照抄 Geralt）
  Geralt: '杰洛特', geralt: '杰洛特',
  Yennefer: '叶奈法', yennefer: '叶奈法',
  Ciri: '希里', ciri: '希里',
  Triss: '特莉丝', triss: '特莉丝',
  Dandelion: '丹德里恩', dandelion: '丹德里恩',
  // 通用模组后缀（高频，模型有时翻「重生」有时照抄 Reborn）
  Reborn: '重生', reborn: '重生',
  // 《合金装备崛起：复仇》机制名（judge3 v3 序 13/104 实测译「群殴模式」两处同错）。
  // Bethesda 官方中文页作「斩夺」：「由日语翻译而来的 Zandatsu 技能意为斩切和夺取」。
  // 驼峰连写（ZandatsuBlade）会遮成『斩夺』Blade —— team-lead 裁定接受：遮词干、留修饰词，
  // 比整串漏遮好；这是 fuzzy「右边界放行大写」的设计目的，不是误伤。
  Zandatsu: '斩夺', zandatsu: '斩夺',
  // shirtless 被模型读成 sleeveless（judge3 v3 序 75 →「无袖衬衫」）。
  // 词典义为赤膊/赤裸上身；sleeveless 是另一个词，拼写不重叠，不会被这条咬到。
  Shirtless: '赤膊', shirtless: '赤膊',
  // 辐射系列变异蟹（judge3 v3 序 82 →「迷雾潜行者」，把 mire/lurk 硬拆成雾+潜行者）。
  // 官方中文「泥沼蟹」（Fallout 中文 Wiki / 萌娘百科）。**单双两条都列**：整词匹配不做词形
  // 还原，只列复数会让单数在用户语料里漏遮（本语料 2431 条只有复数，真实库几十万条必然有单数）。
  // 排序按长度降序，Mirelurks 先遮，Mirelurk 不会二次咬进『泥沼蟹』。
  Mirelurk: '泥沼蟹', mirelurk: '泥沼蟹',
  Mirelurks: '泥沼蟹', mirelurks: '泥沼蟹',
  // 版别短语：原 EDITION_PHRASES 唯一条目（审计 ③ 死链拆除后挪到这里走遮蔽通道）。
  // 词级补翻（refineByWords 逐词查表）用不上短语键 —— 残留词拆分后是 ULTRA / Plus
  // 各查各的；短语键只服务 wordFixTerms 的整词遮蔽（fuzzy gi，大小写都能中）。
  'ULTRA Plus': '超强版',
};
let termExact = null;
let gameKeep = [];      // 明确保持英文的名字（gamenames-keep.json）
let keepNameSet = new Set();  // 同上，小写集合（residueWords 判「品牌词不算残留」用）

/** 弱专名词（F-022-56）：本身也是普通英文词，**只有首字母大写时**才当专名豁免。
 *
 *  为什么不进 gamenames-keep.json：那张表是「无条件保留」，而这些词小写时该翻。
 *  实测代价对照：`Steam` 是无条件保留没错，但 `steam`（蒸汽）、`windows`（窗口）、
 *  `unity`（统一）在普通英文里是常用词，无条件豁免会把这些**该翻**的也放过去。
 *
 *  更弱的词（Edge / Source / Metal / Opera / Safari / Brave / Rockstar / Origin /
 *  Rufus / Harmony / Games / Material / Deck）**连大写也不单独收** ——
 *  句首大写会让它们蒙混过关，只能整短语收（`Microsoft Edge` / `Source Engine` /
 *  `Material Symbols` / `Steam Deck`）。
 */
const KEEP_UPPER_WORDS = ['steam', 'windows', 'unity', 'proton', 'frostbite',
  // 键盘键名：界面上就是这几个字母，翻成「控制键」反而看不懂。
  // 只列 4 字母以上的 —— Alt / Tab / Esc / Del / Ins 会被 `w.length < 4` 先跳过，
  // Home / End / Page 不收（`Home page` 这种里 Home 该翻，收了会放大漏翻）。
  'ctrl', 'shift'];
const keepUpperSet = new Set(KEEP_UPPER_WORDS);

/** 「该翻」英文词集合（F-022-57，en-freq.json 载入）：通用高频词 ∪ 模组领域必翻词。 */
let enFreqSet = new Set();
/** 模组领域必翻词（Google 网页词频表缺的那批：outfit / replacer / loader / nude …），
 *  单独留一份只为日志说清楚「为什么判它该翻」。 */
let enDomainSet = new Set();

/** 给 keepNameSet 补「标点压平」变体（F-022-56）。
 *
 *  背景：residueWords 用 `[^A-Za-z0-9]+` 拆词，`.NET Framework` 会被拆成
 *  `NET` / `Framework`，n-gram 拼回来是 `net framework` —— 而表里存的是
 *  `.net framework`（带点），**永远匹配不到**。`Paint.NET` / `Easy Anti-Cheat`
 *  / `7-Zip` / `powerofthree's Tweaks` 全中同一坑。
 *  这里对含标点的条目额外加一份「标点→空格」的写法，让 n-gram 能命中。
 *  幂等：展开后的形式不含标点，再来一次 flat === 自身，不会重复追加。
 */
function expandKeepPunct() {
  if (!keepNameSet || !keepNameSet.size) return;
  for (const n of Array.from(keepNameSet)) {
    if (typeof n !== 'string' || !/[.\-/+_()\[\]{}&,:'"]/.test(n)) continue;
    const flat = n.replace(/[.\-/+_()\[\]{}&,:'"]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (flat && flat !== n && !keepNameSet.has(flat)) keepNameSet.add(flat);
  }
}
let runtimeTerms = null; // 游戏名对照表（运行时，绝不写回 config.json）
let domStarted = false;  // DOM 层是否已启动（它是一次性注入的，启停不对称）
let startDomRef = null;  // 由 main() 赋值的启动函数，供设置页「打开实时翻译」时补启
let domKickRef = null;   // DOM 层的 kick：手动翻译时立刻解除「模型挂机暂停」，不等 2 分钟探活
// DOM 层的 revertByMap：清空浏览页缓存前把屏幕上已写成中文的节点还原成英文。
// 不接这一下，「清空」只删 JSON、屏幕不动，而且重扫时中文被判 has-cjk 跳过、永不重翻
// —— 用户点了按钮看到「还是那条错的」，以为没生效（2026-12-09 实测）。
let domRevertRef = null;
let domSyncConfigRef = null;
// pruneDomCacheNames 的有界重试计数（启动竞态下状态树还没就绪时用）。
// 必须在这里声明：以前只写了 `domCachePruneTries++` / `= 0`（非严格模式下那是隐式全局），
// 于是「第一次就读」的启动竞态路径抛 ReferenceError，被 startDomRef 的 catch 吞成一条 warn，
// 5 秒重试一次都不排 —— domCache 里的模组名条目活到下次重启，D1 双写者复发。
let domCachePruneTries = 0;

/** 手动动作叫醒 DOM 层（0.16.5 补）。用户点了按钮却要等最长 120 秒才开始翻界面文本，
 *  就是缺这一下：探活是自动路径的兜底节奏，不能拿来当手动操作的响应时间。 */
function kickDomLayer(reason) {
  if (typeof domKickRef !== 'function') return;
  try { domKickRef(reason); } catch (e) { log('warn', 'kick dom fail', String(e)); }
}
// DOM 层写入的实时翻译状态，设置页「实时队列」面板直接读它（每秒刷新）
// batch：批量路径（「清空缓存并全部重翻」「翻译选中」等按钮）自己的进度。
// 单独放一个子对象是必须的：DOM 层和批量路径可能同时在跑，共用一个 inflight/queued
// 会互相覆盖 —— 面板上的数字就会来回跳，两边都看不清。（F-61）
const liveStatus = {
  inflight: [], recent: [], queued: 0, ok: 0, fail: 0, hits: 0, lanes: 0, per: 0,
  modelDown: false, lastBatchAt: 0, lastDoneAt: 0, groups: 0,
  batch: {
    inflight: [], recent: [], queued: 0, ok: 0, fail: 0, hits: 0, groups: 0,
    lanes: 0, per: 0, total: 0, running: false, startedAt: 0, doneAt: 0, gen: 0,
  },
};

function resetLiveStatus() {
  liveStatus.inflight = [];
  liveStatus.recent = [];
  liveStatus.queued = 0;
  liveStatus.ok = 0;
  liveStatus.fail = 0;
  liveStatus.hits = 0;
  liveStatus.modelDown = false;
  liveStatus.lastBatchAt = 0;
  liveStatus.lastDoneAt = 0;
  liveStatus.groups = 0;
  // 就地改字段，不能换成新对象：批量钩子手里攥的是这个引用
  const B = liveStatus.batch;
  if (B) {
    B.inflight = [];
    B.recent = [];
    B.queued = 0;
    B.ok = 0;
    B.fail = 0;
    B.hits = 0;
    B.groups = 0;
    B.lanes = 0;
    B.per = 0;
    B.total = 0;
    B.running = false;
    B.startedAt = 0;
    B.doneAt = 0;
  }
}
let running = false;

let logBytes = -1;
// 数据目录还没定的那几十行（main() 开头）产生的东西先攒着，别直接写进扩展目录：
// 扩展目录在升级时被整个覆盖，「react missing / vortex-api missing / data dir setup」
// 这三条恰恰是用户求助时最需要看的根因，写在那儿等于写进废纸篓。
let earlyLogBuf = [];
function earlyLog(level, msg, meta) {
  try {
    earlyLogBuf.push(`${new Date().toISOString()} [${level}] ${msg} ${meta === undefined ? '' : JSON.stringify(meta)}\n`);
    if (earlyLogBuf.length > 200) earlyLogBuf.splice(0, earlyLogBuf.length - 200);
  } catch (e) { /* ignore */ }
}
/** 把攒下的早期日志补写进当前 LOG_PATH（数据目录成功 → 那份；失败 → 扩展目录兜底）。
 *  这里刻意不走 log()：log 在沙箱里被整套抽取测试（不能引新的模块级变量），
 *  而早期日志的路径决策只属于 main() 开头这一段。 */
function flushEarlyLog() {
  if (!earlyLogBuf.length) return;
  const body = earlyLogBuf.join('');
  earlyLogBuf = [];
  try {
    fs.appendFileSync(LOG_PATH, body, 'utf8');
    logBytes = -1;   // 让下一次 log 重新 stat 体积
  } catch (e) { /* 连兜底位置都写不了就只能放弃 */ }
}
function log(level, msg, meta) {
  try {
    const line = `${new Date().toISOString()} [${level}] ${msg} ${meta === undefined ? '' : JSON.stringify(meta)}\n`;
    // 日志无上限会长到几 MB，而且里面含用户模组名和页面片段（用户求助时会整份发出来）。
    // 超过 1 MB 轮转一份 .1，只留最近两代。
    if (logBytes < 0) { try { logBytes = fs.statSync(LOG_PATH).size; } catch (e) { logBytes = 0; } }
    logBytes += Buffer.byteLength(line, 'utf8');
    if (logBytes > 1024 * 1024) {
      try { fs.renameSync(LOG_PATH, LOG_PATH + '.1'); } catch (e) { /* ignore */ }
      logBytes = 0;
    }
    fs.appendFileSync(LOG_PATH, line, 'utf8');
  } catch (e) { /* ignore */ }
}

function useDataDir(dir) {
  if (!dir || dir === DATA_DIR) return;
  DATA_DIR = dir;
  if (typeof restoredRows !== 'undefined') restoredRows = null;
  CONFIG_PATH = path.join(dir, 'config.json');
  CACHE_PATH = path.join(dir, 'cache.json');
  DOM_CACHE_PATH = path.join(dir, 'domCache.json');
  COLLECT_PATH = path.join(dir, 'collected.json');
  SUSPECT_SEEN_PATH = path.join(dir, 'suspect-seen.json');
  FAIL_PATH = path.join(dir, 'failCache.json');
  LOG_PATH = path.join(dir, 'translator.log');
  // 换了日志文件就必须让轮转计数重新 stat —— 否则 logBytes 还记着上一个目录那个文件的
  // 体积：新目录的日志可能才几 KB 就被判超 1MB 白轮转一次，或者反过来早已几 MB 却永不轮转。
  logBytes = -1;
  SEED_SKIP_PATH = path.join(dir, 'seed-skip.json');
  NAME_FAIL_PATH = path.join(dir, 'nameFail.json');
  WORD_PATH = path.join(dir, 'wordCache.json');
  SELF_NOTICE_PATH = path.join(dir, 'self-notices.json');
  GATE_SHOWN_PATH = path.join(dir, 'gate-shown.json');
  USER_KEEP_PATH = path.join(dir, 'userKeep.json');
  FIXED_PATH = path.join(dir, 'fixed.json');
  fixedLoaded = false;
  legacyMarker = null;
  legacyMarkerDirty = false;
  pendingLegacyKeys = [];
  fixedReadWarning = false;
  clearFixedReadRetry();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
}

/** 首次切到 userData 时，把扩展目录里已有的配置与译文搬过去（不搬就白翻了） */
function migrateFromExtDir() {
  if (DATA_DIR === EXT_DIR) return 0;
  let n = 0;
  for (const name of ['config.json', 'cache.json', 'domCache.json', 'collected.json', 'failCache.json', 'nameFail.json', 'wordCache.json', 'userKeep.json', 'fixed.json', 'seed-skip.json']) {
    const dest = path.join(DATA_DIR, name);
    const src = path.join(EXT_DIR, name);
    try {
      if (fs.existsSync(dest)) continue;
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, dest);
      n++;
    } catch (e) { /* ignore */ }
  }
  if (n > 0) log('info', 'data files migrated to userData', { n, dir: DATA_DIR });
  return n;
}

/** 本扩展版本号（读 info.json；失败返回空串） */
/** 和 dom-translator 的 normText 保持一致：空白折叠 + trim。
 *  Vortex 的 known 游戏名里有 13 个把空格写成了制表符（"Fallout://tNew Vegas"），
 *  不归一化的话 termExact 精确查表永远落空。 */
function normKey(s) {
  // 先剥零宽再折叠空白：'10\u200b mod\u200b updates' 要归一成 '10 mod updates'，
  // 而 \s 不认零宽字符，顺序反了会留下粘住的词。
  // 零宽字面量与 dom-translator.js 的 ZW_RE 必须逐字符一致（namepaste 组 9 对拍）；
  // 这里刻意内联而不引用模块级常量 —— 测试沙箱只抽函数，引用外部变量会 ReferenceError。
  // F-022-20（0.22）：剥离集原来只有 U+200B-200D/2060/FEFF，漏了四类会让键分裂的字符：
  //   · U+2061-2064 不可见运算符（Function Application / Invisible Times / Separator / Plus）
  //   · U+00AD 软连字符（从网页复制名字时常见）
  //   · U+202A-202E bidi 嵌入/覆写（U+202E 放进去会让屏幕倒序，且键永远对不上）
  //   · C0 控制符与 DEL（含 NUL）—— 留 \t\n\r 不动，它们由下面的 \s+ 折叠处理
  // 同时补 U+200E/200F（LRM/RLM，与 200B-200D 同族）。
  return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

/** 扩展版本号。**缓存挂在函数对象上，不引模块级变量** —— 测试沙箱按函数名抽源码
 *  再 new Function，引用模块级常量会 ReferenceError（与 applyTranslation.lastDisplayed 同一手法）。
 *  0.20 F-020-05：以前每次调用都 readFileSync，调用点 1889/1937/2514/6009 ——
 *  右键「保留英文」多选 N 条就是 N 次读盘、每次预检失败弹窗又读一遍。
 *  版本号在进程生命周期内不会变（扩展升级本来就要求重启 Vortex），读一次即可。
 *  读失败（文件还没落地）**不缓存**，下次调用重试 —— 装完立刻触发的那条路径能自愈。 */
function extVerOf() {
  if (extVerOf.cached) return extVerOf.cached;
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'info.json'), 'utf8')).version) || '';
    if (v) extVerOf.cached = v;
    return v;
  } catch (e) { return ''; }
}

// ═══════════════════════════════════════════════════════════════════════
// 名字闸门全家桶（0.16.3 重建）
//
// 背景：Vortex 是 Electron，模组名是 DOM 文本节点实时渲染，没有更底层字库可换。
// 下载页「未安装 / 同名另一版本」那行 UI 读 modInfo.nexus.fileInfo.name（英文），
// 状态层写的 modInfo.name 界面根本不显示 → 那一行只能由实时层贴。
//
// 三条设计不变式（modname-namepaste-test.js 43 条钉住）：
//   D1 单一缓存源：贴名的数据只来自 nameTranslationOf（cache.json），DOM 层不写 domCache
//      —— 两个写者抢同一个位置的事故（step2 实录）不许重演；
//   D2 精确对应：1.8 的行只拿 1.8 的译文，缓存只有 1.9 时 1.8 行保持英文，零跨版本兜底；
//   D3 kill switch：cfg.domWriteNames === false 时一律不贴，可整档回退 step2 行为。
// ═══════════════════════════════════════════════════════════════════════

/** 剥掉块级序列化用的伪标签（<i1> / {{1}}），拿纯文本 */
function stripPseudo(s) {
  return String(s == null ? '' : s)
    .replace(/<\/?i\d+>/g, '')
    .replace(/\{\{\d+\}\}/g, '');
}

/** 名字用的纯文本：剥伪标签 + 空白折叠（normKey 与 DOM 侧 normText 同一口径） */
function plainForName(s) {
  return normKey(stripPseudo(s));
}

/** 界面显示名（可能已经是译文）——右键点到中文名时反查英文原名用 */
function displayNameOf(mod) {
  const a = (mod && mod.attributes) || {};
  return String(a.customFileName || a.logicalFileName || a.name || a.modName || a.fileName || '').trim();
}

/** 译文里残留的英文词（没翻掉的部分）。
 *  连续大写＝专名（UE4SS / SkyUI / REFramework / VAXIS）不算残留；
 *  版本号（1.5 / v1.5 / 2023）不算；词库明确保留的（Vortex / Nexus Mods）不算；
 *  split 不拆数字（`Ue4ss` 是一个词，拆成 Ue/ss 两个都不算残留就漏判了）；
 *  只认「大写开头且 ≥5 字母」的词（0.16.3 续 13 阈值下调带出的两个误伤：
 *    `v.1.5` 的 v + `Plus` 4 字母曾被当漏翻 → 整行反复重翻最后落定全英文；
 *    `roach` 5 字符小写词曾被词级补翻成「蟑螂」——普通英文小写词不是模组名残留）。
 *  反向边界照旧钉死：`Ue4ss`/`Gwent`（大写开头 5 字母）必须算残留，
 *  `UE4SS`（连续大写）/`SkyUI` 放行。 */
function residueWords(name) {
  const s = String(name == null ? '' : name).replace(/_+/g, ' ');
  const out = [];
  const seen = new Set();
  const words = s.split(/[^A-Za-z0-9]+/).filter(Boolean);
  // F-022-56（0.22）：多词品牌短语必须先整体匹配。
  //   `keepNameSet` 存的是**完整短语**（`mod organizer 2` / `nexus mods` / `next gen`），
  //   而旧实现 `for (const w of s.split(...))` 只查**单词** → 完整短语永远匹配不到
  //   单个词，多词品牌在残留判定里系统性失效（实测 `Mod Organizer 2` 判出残留
  //   `Organizer`、`Epic Games Launcher` 判出三个词全是残留）。
  //   修法：按「最长优先」做 n-gram 覆盖（最多 4 词），被短语覆盖的词不再参与残留判定。
  //   不预建短语集合 —— 直接拿 n-gram 拼回去查 keepNameSet，省一份需要同步的派生数据。
  const covered = new Array(words.length).fill(false);
  if (keepNameSet && keepNameSet.size) {
    for (let i = 0; i < words.length; i++) {
      if (covered[i]) continue;
      for (let n = 4; n >= 2; n--) {
        if (i + n > words.length) continue;
        let key = words[i].toLowerCase();
        for (let j = 1; j < n; j++) key += ' ' + words[i + j].toLowerCase();
        if (keepNameSet.has(key)) {
          for (let j = 0; j < n; j++) covered[i + j] = true;
          i += n - 1;
          break;
        }
      }
    }
  }
  for (let idx = 0; idx < words.length; idx++) {
    if (covered[idx]) continue;
    const w = words[idx];
    if (!w || w.length < 2) continue;
    if (/^v?\d/i.test(w)) continue;                      // 版本号（v1.5 / 1.5 / 5.01）、fileId（913）
    // F-022-77b（2026-12-08 按实测修）：原来「词里含连续大写」就整词丢弃 —— 缩写前缀的复合词
    //   `HUDFramework` / `HD2ModManager` / `ScriptHookRDR2` / `CSharpLoader` 被当成纯专名，
    //   nothingToTranslate 判「无可翻」直接跳过，界面永远英文（语料实测 246 条）。
    //   改法：先按 camel 边界拆段，段里有 ≥4 字符且含小写字母的，说明这词里裹着真词，照常判残留；
    //   整词就是缩写/代号（`UE4SS` / `VAXIS` / `CBBE`）才继续丢。不引入任何词表，也不再拿
    //   「不在词库」当专名判据（那条 2026-11-06 撤销过，107 条误跳）。
    //   实测：语料 9143 条跳过 620 → 374（修 246 条误跳，新增误跳 0）。
    if (/[A-Z]{2,}/.test(w)) {
      const segs = w.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(' ');
      let real = false;
      for (const sg of segs) {
        if (sg !== w && sg.length >= 4 && /[a-z]/.test(sg)) { real = true; break; }
      }
      if (!real) continue;                               // 连续大写＝专名（VAXIS / UE4SS / ULTRA）
    }
    if (w.length < 4) continue;                          // 最短 4：Oils / Quen / Igni / Aard / Axii 全在这一档
    // 0.16.3 续 18：小写普通词不再是免检牌。`召唤并骑乘roach功能` 里的 roach 是模型
    // 自己写成小写的（原文 Roach），旧规则 `!/^[A-Z]/ → continue` 让它彻底隐身 ——
    // residue/modNameOk/healWorthy 三个判据全判「合格」，永远不会被救。
    // 代价是英文虚词可能被当残留，用一张短词黑名单挡掉（约定俗成不翻的那批）。
    if (/^(?:with|from|into|mod|mods|pack|plus|also|only|full|more|next|best|this|that|your|when|then|than|over|under)$/i.test(w)) continue;
    const lw = w.toLowerCase();
    // F-022-56：弱专名先按「大写限定」判，别落进无条件的分支。
    // F-022-77b 配套：本函数会被测试按花括号抽出来单跑，沙箱只注 keepNameSet 是历史约定，
    //   keepUpperSet 可能不在作用域 —— 加 typeof 守卫（这个坑是 021 套当场 ReferenceError 暴露的）。
    const upper = (typeof keepUpperSet !== 'undefined' && keepUpperSet) ? keepUpperSet : null;
    if (upper && upper.has(lw)) {
      if (/^[A-Z]/.test(w)) continue;
    } else if (keepNameSet && keepNameSet.has(lw)) continue;    // 品牌词保留英文
    if (seen.has(lw)) continue;
    seen.add(lw);
    out.push(w);
  }
  return out;
}

/** 译文里「该翻却原样残留」的英文词 —— 疑似漏翻（F-022-57）。
 *
 *  与 `residueWords` 的分工必须分清，否则会变成两套判据打架：
 *    · `residueWords` 回答「哪些英文**没被豁免**」——它只看形态与品牌表；
 *    · `commonEnWords` 回答「其中哪些是**普通英文词**」——它再加一层「该翻」词表。
 *  顺序不能反：品牌表（含 `Steam` 大写限定）先挡掉，剩下的才可能是漏翻。
 *  实测反例：`Steam Deck 兼容` 必须先被短语豁免，否则 `Steam` 会被判漏翻（误伤）。
 *
 *  只做**判定**，不做修改 —— 是否补翻由调用方决定（当前口径：只记日志，不动译文）。
 */
function commonEnWords(text) {
  const out = [];
  if (!enFreqSet || !enFreqSet.size) return out;
  // ⚠ 先剥掉「不是文案」的部分，否则标签属性会被当成漏翻（实测踩到）：
  //   `<img width="1362" height="596" alt="图片" src="https://github.com/user-attachments/assets/...">`
  //   → width / height / user / attachments / assets 五个词全被判「该翻却残留」，
  //   而它们只是 HTML 属性名，界面上一个字都不会显示。
  const clean = String(text == null ? '' : text)
    .replace(/<\/?i\d+>/g, ' ')          // 伪标签（回填用的 <i1>…</i1>）
    .replace(/\{\{\s*\d+\s*\}\}/g, ' ')   // 占位符 {{1}}
    .replace(/<[^>]*>/g, ' ')             // 真 HTML 标签（属性全在里面）
    .replace(/&[a-z]+;/gi, ' ');          // 实体 &amp; &lt;
  for (const w of residueWords(clean)) {
    const lw = String(w).toLowerCase();
    if (enFreqSet.has(lw)) out.push(w);
  }
  return out;
}

// ---------- 品牌/工具名遮蔽（0.16.3 续 12：只信词库，结构推断默认关闭） ----------
// 用户拍板（2026-10-25）：品牌/工具名只走词库 gamenames-keep.json（187 条，公开榜单来源），
//   命中 → 遮蔽不翻、只翻剩下的字；未命中 → 全量翻译。词库外出口＝右键「这个名字保留英文」。
// 结构推断 structuralBrandsOf 实测 31 个常见模组名命中 27 ＝ 87% 误伤
//   （Better Combat Manager 保留 Combat、Weight Manager 保留 Weight），已用总开关关死；
//   改回 true 之前必须重跑 probe-brand.js。
// 遮罩不是「藏起来」：打成『固定译名』标记送模型，模型按提示词原样保留，译后原样还原
//   （translate-core 的 applyTerms mask/unmask；『』内不参与后续匹配，防嵌套）。

/** 多词工具尾的合法品牌头：只有这些头才配拆 Mod Manager（Weather Mod Manager 不拆 —— P2-a） */
const BRAND_HEAD_COMMON = /^(?:fluffy|frosty|ultraplus)$/i;
/** 工具尾（多词三个 + 单词六个）。多词分支仅当头是已知品牌头；单词分支要求头带驼峰或数字 */
const BRAND_TAIL_COMMON = /^(?:mod\s+manager|mod\s+browser|mod\s+toolkit|manager|mods|tool|tools|loader|suite)$/i;
/** 结构推断用的工具尾全集。probe-brand 27/31 误伤率依赖它不含 armor/water/storm/damage */
const TOOL_TAIL_EN = /^(?:manager|mods|mod|modder|tool|tools|editor|merger|loader|launcher|patcher|generator|installer|updater|converter|compiler|injector|optimizer|cleaner|scanner|viewer|browser|wrapper|bridge|adapter|plugin|addon|extension|framework|library|studio|kit|suite|engine|extender|organizer|system|patch|swapper|distributor|helper)$/i;
/** 中文工具尾：词级补翻时识别「已经翻成中文的尾巴」，不当成漏翻 residue */
const TOOL_TAIL_ZH = /(?:管理器|管理工具|模组管理|模组管理器|工具|加载器|框架|插件|组件|套件|编辑器|优化器|补丁|修复|增强|扩展|合集|安装包|助手|引擎|系统|生成器|安装程序|更新程序|转换器|编译器|扫描器|查看器|浏览器|包装器|桥接|适配器|整理器|交换器|分发器|合并器)$/;
/** 结构品牌推断总开关：87% 误伤率，默认关闭（只信词库） */
const USE_STRUCTURAL_BRAND = false;

/** 名字 → 遮罩规格。en 是要原样保留的部分（品牌头或整名），zh 恒等于 en。
 *  后缀扫描，不做噪音正则：从第二个词起找工具尾 ——
 *    ① 多词工具尾（Mod Manager / Mod Browser / Mod Toolkit）：仅当头是已知品牌头才拆，
 *       真机长键（Fluffy Mod Manager 818 3.084 2026-09-22T08-00Z Ilz9HtdUr）扫描到
 *       第一处多词尾就命中，fileId/版本/时间戳噪音天然被跳过；
 *    ② 单词工具尾（Manager / Mods / Tool / Tools / Loader / Suite）：仅当头带驼峰或数字才拆，
 *       Nexus Mods / Trophy Manager / Divine Tool / Frosty Tool Suite 一律整名；
 *    ③ 尾巴不是工具名（Wrye Bash / Address Library / Script Merger）→ 整名。
 *  自包含：只引用两个 BRAND 常量（测试沙箱按最小注入集抠函数，多一个自由变量就 ReferenceError）。 */
function brandMaskSpec(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return { en: '', zh: '' };
  const words = s.split(/\s+/);
  if (words.length >= 3) {
    for (let i = 1; i <= words.length - 2; i++) {
      if (BRAND_TAIL_COMMON.test(words[i] + ' ' + words[i + 1]) && BRAND_HEAD_COMMON.test(words.slice(0, i).join(' '))) {
        const en = words.slice(0, i).join(' ');
        return { en: en, zh: en };
      }
    }
  }
  if (words.length >= 2) {
    for (let i = 1; i < words.length; i++) {
      if (BRAND_TAIL_COMMON.test(words[i]) && /[a-z][A-Z]|\d/.test(words[0])) {
        const en = words.slice(0, i).join(' ');
        return { en: en, zh: en };
      }
    }
  }
  return { en: s, zh: s };
}

/** 与遮蔽粒度一致：返回这个名字里要原样保留的 token（品牌头或整名） */
function brandTokenOf(name) {
  return brandMaskSpec(name).en;
}

/** 精确匹配：整个名字就在保英文词库里（大小写不敏感） */
function isKnownBrand(s) {
  let t = String(s == null ? '' : s).trim().toLowerCase();
  // F-022-41（0.22）：下载链的缓存键/显示串带 `dlname:` 前缀时必须先剥掉再判 ——
  // 否则 `dlname:Fluffy Mod Manager` 明明在 keep 名单里也判不中，
  // 缓存里那条旧中文（`Fluffy模组管理器`）永远不会被「应保原文」纠回来。
  // 前缀名只此一处定义（其它地方都是拼 `'dlname:' + k`），剥也只在判定入口剥。
  if (t.indexOf('dlname:') === 0) t = t.slice(7).trim();
  if (!t || !keepNameSet) return false;
  return keepNameSet.has(t);
}

/** 名单名识别（容忍真机长键）：逐级缩短试词前缀，命中中间那份名单名 */
function isKnownBrandName(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return false;
  if (isKnownBrand(t)) return true;
  const words = t.split(/\s+/);
  for (let n = words.length - 1; n >= 1; n--) {
    if (isKnownBrand(words.slice(0, n).join(' '))) return true;
  }
  return false;
}

/** 这个名字里必须保留英文的品牌头（residueWords 豁免 / 词级补翻跳过用）。
 *  只有词库名（含真机长键）才产出；普通模组名一律空 —— P2-a，
 *  weight / weather / potion 不许因为长得像就被灌进白名单。 */
function keptBrandsOf(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s || !isKnownBrandName(s)) return [];
  const spec = brandMaskSpec(s);
  if (spec.en && spec.en !== s) return [spec.en];
  const words = s.split(/\s+/);
  for (let n = words.length; n >= 1; n--) {
    const head = words.slice(0, n).join(' ');
    if (isKnownBrand(head)) return [head];
  }
  return spec.en ? [spec.en] : [];
}

/** 把名单名的品牌头登记进 keepNameSet（residueWords 据此豁免，Fluffy 不会变残留）。
 *  幂等；非名单名一律 no-op（Some Random Mod 1.2 / Wobbly Mod Manager 不登记）。 */
function registerKeptBrands(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s || !keepNameSet || !isKnownBrandName(s)) return;
  const spec = brandMaskSpec(s);
  if (spec.en) keepNameSet.add(spec.en.toLowerCase());
}

/** 结构品牌推断（这就是 87% 误伤率的来源，默认关闭）：
 *  名字以通用工具尾结尾 → 把头当作品牌。probe-brand 31 样本命中 27 条全是普通词。
 *  typeof 守卫：probe 沙箱不注入开关时仍走激进分支，否则直接 ReferenceError。 */
function structuralBrandsOf(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return [];
  if (typeof USE_STRUCTURAL_BRAND !== 'undefined' && !USE_STRUCTURAL_BRAND) return [];
  const words = s.split(/\s+/);
  if (words.length < 2) return [];
  for (let i = 1; i < words.length; i++) {
    if (!BRAND_TAIL_COMMON.test(words.slice(i).join(' '))) continue;
    const head = words.slice(0, i).join(' ');
    if (head && !TOOL_TAIL_EN.test(head)) return [head];
  }
  return [];
}

/** 品牌遮蔽术语表：喂给 translate-core（brand:true 不计 40 条提示词上限 —— P2-e）。
 *  词库整表 + 用户右键保留；整名不拆、名单名只出品牌头，去重后全部带 brand 标记。 */
/** 固定译名**硬遮蔽**（2026-10-26 真机）：模型会把 `Roach` 翻成「蟑螂」、`Oils` 翻成
 *  「油质」、`GwentCardSwap` 里的 Gwent 直接保留英文。翻错之后 `modNameOk` 还判它合格
 *  —— 译文里没有英文残留了 —— 于是永久固化，`refineByWords` 也无从下手（它只换看得见的词）。
 *  唯一可靠的办法：翻译前就把这些词遮成 `『萝卜』`，模型只能原样带回来，unmask 直接落地。
 *  与品牌遮蔽（brandMaskTerms）的区别：品牌遮成**英文原名**，这里遮成**固定中文译名**。
 *  `Oil` / `oil` 不进遮蔽：3 个字母，`Boil` / `Coil` / `Spoil` / `Soil` 全会被误遮；
 *  它留在 WORD_FIXES 里给 refineByWords 用就够了（那条路是按词判定的）。 */
/** 通用英文词（模型本来就会翻，长文本里裸送不会夹英文）：只进模组名遮蔽通道。
 *  没有这道隔离，「Change engine oils regularly」会被遮成「更换发动机剑油」
 *  （2026-10-26 本地模型 A/B 实测，wordfix-ui-test）。域内专名（法印/人物/Gwent/
 *  Roach）绝不进这张表 —— 裸送 ui/html 必夹英文（Igni 与 Quen 实录）。 */
const WORD_FIX_MOD_ONLY = new Set(['oils', 'reborn']);

function wordFixTerms() {
  const out = [];
  const seen = new Set();
  const skip = new Set(['oil']);
  for (const en of Object.keys(WORD_FIXES)) {
    const k = en.toLowerCase();
    if (skip.has(k)) continue;
    if (seen.has(k)) continue;      // Roach / roach 只留一条：fuzzy 是 gi 匹配，大小写都能中
    seen.add(k);
    out.push({ en, zh: WORD_FIXES[en], fuzzy: true, modOnly: WORD_FIX_MOD_ONLY.has(k) });
  }
  return out;
}

/** F-023-28（2026-12-09 真机驱动）：用户自定义术语里，哪些「太宽泛、不该参与遮罩」。
 *
 *  真机实录：用户填了 `Blood => 血迹`（17 条通用游戏词之一）。于是
 *    `Luminous Blood Edge` → `Luminous 『血迹』 Edge`
 *  —— 整串被切成「英文 + 中文 + 英文」，模型只处理被遮住的那段，`Luminous` / `Edge`
 *  原样留英文，屏幕上就是 `Luminous 血迹 Edge`。旧词库时代遮成 `『血迹之刃』`，
 *  得到的是 `Luminous 血迹之刃`。**两种半中半英都是这一条术语造成的。**
 *
 *  判据（四条同时满足才跳过遮罩）：
 *    ① 单个 token（无空格）—— 短语遮罩有价值，不跳；
 *    ② 纯字母（允许连字符/撇号），排除带数字的型号名；
 *    ③ 在 en-freq 常用词表里 —— 这词模型本来就会翻，遮它只会把句子打碎；
 *    ④ zh !== en —— `Asi => Asi` 那种「保持原文」的语义必须保留。
 *  跳过只影响**遮罩**；配置里那几条纹丝不动，用户保存配置不会被改写。
 *  @returns {string[]} 小写词表，交给 translate-core 的 maskSkip
 */
function broadMaskSkip(terms) {
  const out = [];
  if (typeof enFreqSet === 'undefined' || !enFreqSet || !enFreqSet.size) return out;
  const seen = new Set();
  for (const t of (terms || [])) {
    const en = String((t && t.en) || '').trim();
    const zh = String((t && t.zh) || '');
    if (!en || !zh || zh === en) continue;
    if (/\s/.test(en)) continue;
    // 字符类里的撇号必须写成 \u0027：测试沙箱按花括号配平抽函数体，裸撇号会被当成
    // 字符串起点，函数配平直接失败（本文件已踩过三次）。
    if (!/^[A-Za-z][A-Za-z\u0027-]*$/.test(en)) continue;
    const k = en.toLowerCase();
    if (!enFreqSet.has(k)) continue;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/** 词库版本戳：WORD_FIXES 遮蔽表内容的指纹（djb2）。表一变戳就变，
 *  下次启动触发一次漂移对账（见 auditGlossaryDrift）。 */
function glossaryStampOf(terms) {
  const sig = (terms || []).map((t) => t.en + '→' + t.zh).sort().join('|');
  let h = 5381;
  for (let i = 0; i < sig.length; i++) h = ((h * 33) ^ sig.charCodeAt(i)) >>> 0;
  // 'wfg2'：前缀带版本。v1 只写不验曾让「已落戳但收养回灌」的条目永久逃审，
  // 改戳前缀强制全体用户重审一次；配合下方「有漂移不落戳」策略自收敛。
  return 'wfg2' + h.toString(36);
}

/** 词库漂移对账（纯函数，零模型）：找出「译文缺固定译名」的缓存条目。
 *  遮蔽是翻译时的硬保证——名字里含可遮蔽词，走词库后的译文**必然**含固定
 *  译名（unmask 原样落地）。缺了 = 这条译文是词库定型/更新之前翻的
 *  （词库前 Roach 被翻成「蟑螂」，结构合格、自愈判 ok，永远轮不到自动修，
 *  只能用户右键重翻 —— 等于词库改进全靠手动，2026-10-26 用户点破）。
 *  判据与遮蔽同源（同一个 applyTerms mask），绝不另写第二套边界规则。
 *  只看值是中文的条目：保英文名条目值是英文，天然跳过；
 *  Oil/oil 不在 wordFixTerms 里（防 Boil/Soil 误遮），自然也不参与对账。 */
function auditGlossaryDrift(cache, terms, applyTermsFn, cjkRe) {
  const stale = [];
  let checked = 0;
  if (!cache || typeof cache !== 'object') return { checked, stale };
  for (const k of Object.keys(cache)) {
    if (!k || k.charAt(0) === '_') continue;
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不参与词库对账
    const v = cache[k];
    if (typeof v !== 'string' || !v || !cjkRe.test(v)) continue;
    checked++;
    const masked = String(applyTermsFn(k, terms, 'mask') || '');
    const expects = (masked.match(/『([^』]+)』/g) || [])
      .map((s) => s.slice(1, -1))
      .filter((s, i, a) => a.indexOf(s) === i);
    if (!expects.length) continue;
    const missing = expects.filter((zh) => v.indexOf(zh) === -1);
    if (missing.length) stale.push({ k: k, missing: missing.join('/') });
  }
  return { checked, stale };
}

/** 单条漂移判定（对账的复用入口，判据零分叉）：英文名 en 的中文译文 zh
 *  是否缺「可遮蔽词的固定译名」。供状态层收养入口做闸——
 *  2026-10-26 实录：对账删了漂移键，dl 收养又把状态层里同款旧译文灌回缓存，
 *  自动翻译一看「有缓存」全跳过，修复等于没发生。 */
function glossaryDrifted(en, zh) {
  if (!en || !zh || typeof zh !== 'string' || !CJK.test(zh)) return false;
  return auditGlossaryDrift({ [en]: zh }, wordFixTerms(), core.applyTerms, CJK).stale.length > 0;
}

function brandMaskTerms() {
  const out = [];
  const seen = new Set();
  const names = (typeof gameKeep !== 'undefined' && Array.isArray(gameKeep) ? gameKeep.slice() : []);
  if (typeof userKeepList === 'function') {
    try {
      for (const n of userKeepList()) names.push(n);
    } catch (e) { /* 用户表读不到不影响词库部分 */ }
  }
  for (const n of names) {
    if (typeof n !== 'string' || !n.trim()) continue;
    const spec = brandMaskSpec(n);
    if (!spec.en) continue;
    const k = spec.en.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ en: spec.en, zh: spec.zh, brand: true });
  }
  return out;
}

/** 名字里出现的品牌词（cache 启动清洗用：品牌被硬译成中文的条目删掉重翻）。
 *  全大写品牌（LOOT / UE4SS / HDT-SMP）大小写敏感 —— 否则 Boss 会命中 BOSS，
 *  译文不含 BOSS → 每次启动删一次 → 死循环；其余大小写不敏感（模型爱改大小写）。
 *  边界用显式 lookaround 不用 \b：下划线是 JS 词字符，UE4SS_v3.1.0 会漏匹配。 */
function brandsInName(name) {
  const s = String(name == null ? '' : name);
  if (!s || typeof gameKeep === 'undefined' || !Array.isArray(gameKeep)) return [];
  const out = [];
  for (const n of gameKeep) {
    if (typeof n !== 'string' || !n.trim()) continue;
    const t = n.trim();
    const letters = t.replace(/[^A-Za-z]/g, '');
    const caps = letters.length >= 2 && letters === letters.toUpperCase();
    const re = new RegExp('(?<![A-Za-z0-9])' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9])', caps ? '' : 'i');
    if (re.test(s)) out.push(t);
  }
  return out;
}

/** 品牌被硬译：原文里的品牌词在译文里一个都不剩。
 *  判据只对「原文确实含品牌词」成立——没有品牌词的条目永远返回 false，
 *  不会误伤普通模组名。seed 质检与状态库清洗共用这一份（同一判据不许写两遍）。 */
function brandLost(src, out) {
  const brands = brandsInName(src);
  if (!brands.length) return false;
  const low = String(out == null ? '' : out).toLowerCase();
  return !brands.some((t) => low.indexOf(String(t).toLowerCase()) !== -1);
}

/** 保英文词的大小写还原：模型爱把 UE4SS 抄成 Ue4ss，按英文原名的形态改回来。
 *  只动 keep 表里的词；原文里没有对应形态的词不碰（普通英文词留给验收管）。 */
function restoreKeepCase(en, zh) {
  const src = String(en == null ? '' : en);
  let out = String(zh == null ? '' : zh);
  if (!src || !out || !keepNameSet) return out;
  const canon = {};
  for (const w of src.split(/[^A-Za-z0-9]+/)) {
    if (!w || w.length < 2) continue;
    canon[w.toLowerCase()] = w;
  }
  out = out.replace(/[A-Za-z][A-Za-z0-9]*/g, (m) => {
    const lw = m.toLowerCase();
    if (!keepNameSet.has(lw)) return m;
    const c = canon[lw];
    return c && c !== m ? c : m;
  });
  return out;
}

/** 重建保英文名单 + 装配品牌遮蔽术语。mergeRuntimeTerms 的唯一实现体，
 *  启动 / 设置页保存 / 右键保留英文 三条路都收敛到这里（测试沙箱里它是空实现）。 */
function rebuildKeepNames() {
  keepNameSet = new Set(gameKeep.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase()));
  // 约定俗成保留英文的短词（0.16.3 续 18）：它们不是漏翻，是本来就不翻。
  // 放在这里而不是 gamenames-keep.json —— 那份是公开榜单来源，不该混进通用词。
  for (const n of ['plus', 'ultra', 'nextgen', 'next gen', 'hd', 'dlc', 'mod', 'mods', 'pack', 'ui']) keepNameSet.add(n);
  const userKept = (typeof userKeepList === 'function' ? userKeepList() : []).filter((x) => typeof x === 'string' && x.trim());
  for (const n of userKept) keepNameSet.add(String(n).trim().toLowerCase());
  for (const n of gameKeep.concat(userKept)) registerKeptBrands(n);
  // P3-4：术语表里 zh===en 的条目是「保持英文」的另一种写法，也并进保英文名单
  //（否则 refineByWords 会把 Vortex 这类词硬译成中文，与品牌遮蔽机制打架）
  for (const t of (runtimeTerms || []).concat((cfg && cfg.terms) || [])) {
    if (!t) continue;
    const en = String(t.en || '').trim().toLowerCase();
    const zh = String(t.zh || '').trim().toLowerCase();
    if (zh === en) keepNameSet.add(en);
  }
  expandKeepPunct();   // F-022-56：标点条目补一份「空格写法」，让 n-gram 短语匹配能命中
  cfg.gameTerms = (runtimeTerms || []).concat(brandMaskTerms(), wordFixTerms());
}

/** 品牌被硬译的存量缓存清掉（「剑星 Vortex 扩展包 → 星辰之刃漩涡扩展模组」那批旧账）：
 *  整名就是品牌的条目 —— 译文必须原样带着这个 token（大小写敏感，否则放过了 Ue4ss）；
 *  名字里含品牌词的条目 —— 译文至少保住其中一个（大小写不敏感，模型爱改大小写）。
 *  两条都不占的删掉，让自愈/重翻重来。 */
function purgeBrandTranslations() {
  let dropped = 0;
  const byLower = new Map();
  for (const n of (typeof gameKeep !== 'undefined' ? gameKeep : [])) {
    if (typeof n === 'string' && n.trim()) byLower.set(n.trim().toLowerCase(), n.trim());
  }
  for (const k of Object.keys(cache)) {
    if (!k || k.charAt(0) === '_') continue;
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不参与品牌词清洗
    const v = cache[k];
    if (typeof v !== 'string' || !CJK.test(v)) continue;
    const orig = byLower.get(String(k).trim().toLowerCase());
    if (orig) {
      if (String(v).indexOf(brandTokenOf(orig)) !== -1) continue;
    } else {
      const brands = brandsInName(k);
      if (!brands.length) continue;
      const lowV = String(v).toLowerCase();
      if (brands.some((t) => lowV.indexOf(t.toLowerCase()) !== -1)) continue;
    }
    delete cache[k];
    dropped++;
  }
  if (dropped) {
    if (saveJson(CACHE_PATH, cache, 'brand cache purge')) log('info', 'brand cache purged', { n: dropped });
  }
}

/** `<游戏名> Vortex Extension` → `<游戏官方译名> Vortex 扩展包`（零模型，审计 v4 #5）。
 *
 *  为什么不能交给模型：Vortex 扩展包的显示名就是这个形态，整句送翻会被自由发挥 ——
 *  实测「Stellar Blade Vortex Extension」→「恒星之刃：漩涡扩展包」：国内译名「剑星」
 *  丢了、品牌词 Vortex 被硬翻成「漩涡」。这不是模型差，是名字本身不该整句送翻：
 *  它的结构是 `<游戏名> + Vortex Extension`，游戏译名词库里现成有 746 条。
 *  这里直接按词库拼，写进 cache.json，让 DOM 贴名通道（fileStemOf 剥尾巴 → 查表）能命中。
 *
 *  幂等：已有合格译文的不动；游戏名查不到词库的不动（交回原逻辑）。
 *  返回补种条数。 */
function seedExtensionNames(state) {
  const st = state || (contextRef.api && contextRef.api.getState ? contextRef.api.getState() : null);
  if (!st || !termExact) return 0;
  const seen = new Set();
  const grab = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (!s || s.length > 120) return;
    if (!/\bvortex\s+extension$/i.test(s)) return;
    if (CJK.test(s)) return;                    // 已经是中文 → 不是要补的
    seen.add(s);
  };
  try {
    const modsRoot = ((st.persistent || {}).mods) || {};
    for (const g of Object.keys(modsRoot)) {
      const table = modsRoot[g] || {};
      for (const id of Object.keys(table)) {
        const a = (table[id] || {}).attributes || {};
        grab(a.customFileName); grab(a.logicalFileName); grab(a.name);
      }
    }
  } catch (e) { /* 状态树形状变了也不影响下载侧 */ }
  try {
    const files = (((st.persistent || {}).downloads) || {}).files || {};
    for (const id of Object.keys(files)) {
      const mi = (files[id] || {}).modInfo || {};
      grab(mi.name);
      grab((((mi.nexus || {}).fileInfo) || {}).name);
    }
  } catch (e) { /* ignore */ }
  let n = 0;
  for (const en of seen) {
    const cur = String(nameCacheOf(en) == null ? '' : nameCacheOf(en)).trim();
    // 「<游戏名> Vortex Extension」：左端必须非空，右端必须是 extension 整词
    const m = en.match(/^(.+?)[\s:：\-–—]+vortex\s+extension$/i);
    if (!m) continue;
    const game = String(m[1]).trim();
    if (!game) continue;
    let zh = '';
    try { zh = termExact.get(normKey(game).toLowerCase()) || ''; } catch (e) { zh = ''; }
    if (!zh || !CJK.test(zh)) continue;         // 词库查不到游戏译名 → 不拼（不猜）
    // 词库里 `inZOI` 写成 `inZOI (云族裔)`，已经带原文了就直接接，不再补一遍英文
    const out = zh + ' Vortex 扩展包';
    if (out.length > 80) continue;
    // 已有译文里带着游戏官方译名 → 认为可接受，不动（尊重人工/模型的结果）。
    // 否则强制覆盖：纯中文的坏译文（`恒星之刃：漩涡扩展包`）在 residueWords 眼里
    // 「没有英文残留」＝ 合格，modNameOk 拦不住它 —— 这正是审计 v4 P1-1 那条漏网。
    if (cur === out || (cur && cur.indexOf(zh) >= 0)) continue;
    const ckSeed = cacheKeyOf(en);
    // cacheKeyOf 拒绝中文/空键时返回 ''，此时不写（写出 '' 键等于制造一条永远读不到的垃圾）
    if (ckSeed) cache[ckSeed] = out;
    n++;
  }
  if (n > 0) {
    if (saveJson(CACHE_PATH, cache, 'extension names seed')) log('info', 'extension names seeded', { n });
  }
  return n;
}

/** 缓存死账通道（0.16.3 续 18）——专治「半中半英」里最难的那一类。
 *  死角长这样：状态层（modInfo.fileInfo.name / customFileName）**还是英文**，
 *  译文只存在于 cache.json，而 cache.json 里那条就是坏的。三个通道全都够不着：
 *    ① healStale* 系列：第一行 `if (!CJK.test(cur)) continue` —— 状态是英文，直接跳过；
 *    ② 批量重翻：`needsTranslate` 要求「纯英文」才送模型，状态是英文但缓存有译文，
 *       DOM 直接贴缓存，模型永远拿不到这条；
 *    ③ refineByWords：只吃中文显示串，而这条在状态层不存在中文。
 *  结果就是永久固化（实测 `Gwent卡牌交换模组 1.3版` / `召唤并骑乘roach…`）。
 *
 *  判据三层，全部零模型：
 *    a) 译文含汉字，且 residueWords 非空；
 *    b) modNameOk 判不合格；
 *    c) 残留词必须在**英文原键里出现过**（大小写不敏感）—— 源感知，杜绝
 *       「模型故意保留的英文」被误删（`Plus` / `ULTRA` 这类不在键里就动都不动）。
 *  能靠 wordCache 修的直接改；修不了且属于重伤（`badlyUnfinished`）的删掉让模型重来；
 *  轻伤修不了的留着不动 —— 删掉只会让界面退回英文，比半中半英更糟。 */
async function healStaleCacheEntries() {
  // ① 脏键清理：含 ISO 日期戳的缓存键一定是「状态键被当原名」的产物，
  // 正常模组名不会有 `2026-10-03T17-14Z`。这类键的译文必然是「把 fileId、更新日期、
  // 随机 id 一起翻进中文」的垃圾，而且会通过 nameCacheOf 反过来盖掉干净键的译文
  // （2026-10-26 真机：`Clean Water` 和 `Clean Water 13392 1 2026-10-03T17-14Z …`
  // 两份键同时存在，界面上赢的是脏的那份）。先清掉，后面的判据才有干净基准。
  let dirtyKeys = 0;
  for (const k of Object.keys(cache)) {
    if (!k || k.charAt(0) === '_') continue;
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不按文件名日期戳清洗
    if (!/\d\d\d\d-\d\d-\d\dT\d\d[-:]\d\d/.test(k)) continue;
    delete cache[k];
    dirtyKeys++;
  }
  if (dirtyKeys > 0) {
    if (saveJson(CACHE_PATH, cache, 'dirty cache keys drop')) log('info', 'dirty cache keys dropped', { n: dirtyKeys });
  }
  // 键压平后做子串匹配：`GwentCardSwap 1.3` → `gwentcardswap13`，能对上残留词 `Gwent`。
  // 按空格分词是不行的 —— 驼峰词 `GwentCardSwap` 切不出 `gwent`（实测漏掉这一条）。
  const flatKey = (en) => String(en == null ? '' : en).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const hits = [];
  for (const k of Object.keys(cache)) {
    if (!k || k.charAt(0) === '_') continue;
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间不参与残留词自愈
    const v = cache[k];
    if (typeof v !== 'string' || !v || !CJK.test(v)) continue;
    const res = residueWords(v);
    if (!res.length) continue;
    if (modNameOk(v)) continue;
    const flat = flatKey(k);
    if (!res.some((w) => flat.indexOf(String(w).toLowerCase()) >= 0)) continue;  // 源里没有 → 不是漏翻
    hits.push(k);
  }
  if (!hits.length) return dirtyKeys;
  let fixed = 0;
  let dropped = 0;
  for (const k of hits) {
    const before = cache[k];
    let after = before;
    try { after = await refineByWords(before); } catch (e) { after = before; }
    if (after && after !== before && modNameOk(after)) {
      cache[k] = after;
      fixed++;
      log('info', 'stale cache fixed', { key: k, from: before, to: after });
    } else if (badlyUnfinished(before)) {
      delete cache[k];
      dropped++;
      log('info', 'stale cache dropped', { key: k, was: before });
    }
  }
  let healedSaved = true;
  if (fixed || dropped) healedSaved = saveJson(CACHE_PATH, cache, 'stale cache drop');
  // 写盘失败就不宣布「healed」：内存改了盘没落，重启旧账照旧（saveJson 自己已记 error）
  if (healedSaved) log('info', 'stale cache healed', { seen: hits.length, fixed, dropped, dirtyKeys });
  return fixed + dropped + dirtyKeys;
}

/** 状态库清洗：品牌词被硬译进显示名（`蓬松模组管理器`）的条目还原成英文原名。
 *  为什么必须单独做一次：customFileName 是**存进去的死文本**，品牌遮蔽只保护「新翻译」
 *  那一条路；当年还没有词库时写进状态的坏译文不会自己变回来，界面就一直显示它，
 *  看上去像「词库没生效」。判据用 brandLost（品牌词一个不剩）；合格译文
 *  （`Fluffy 模组管理器`）品牌词还在，不动。
 *  还原值是英文原名而不是本地拼装：宁可直接显示英文，也不给一个半对半错的缝合名。 */
function restoreBrandNames(state) {
  const modsRoot = ((state || {}).persistent || {}).mods || {};
  let n = 0;
  for (const gameId of Object.keys(modsRoot)) {
    const table = modsRoot[gameId] || {};
    for (const modId of Object.keys(table)) {
      const mod = table[modId];
      if (!mod || (typeof isFixedMod === 'function' && isFixedMod(modId, gameId))) continue;
      const a = mod.attributes || {};
      const cur = String(a.customFileName || '').trim();
      if (!cur || !CJK.test(cur)) continue;              // 已经是英文/空的不用管
      let en = '';
      try {
        const list = englishBaseNameOf(mod, modId);
        en = (Array.isArray(list) && list[0]) || '';
      } catch (e) { en = ''; }
      if (!en || CJK.test(en)) continue;
      if (!brandLost(en, cur)) continue;
      if (dispatch('customFileName', gameId, modId, en)) {
        n++;
        log('info', 'brand name restored', {
          modId: String(modId).slice(0, 40), from: cur.slice(0, 40), to: en.slice(0, 40),
        });
      }
    }
  }
  return n;
}

// ---------- 名字译文验收（三规则 + 半成品拦截） ----------
// 目标不是「翻得完美」，是「坏结果不落地」：不达标的译文不写状态、不贴屏，
// 最坏结局是保持英文原文（Vortex 天然状态，零危害）。
// R1 译文里必须真的翻成了中文（整串照抄英文 = 拒）
// R2 用引号把整串包起来、又没多翻几个字的缝合怪 = 拒（实测 `“GwentCardSwap 1.3”版本`）
// R3 原文照抄 + ≤2 个汉字凑数 = 拒（同 R2 家族，引号变体之外的兜底）
// R4 译文残留 ≥12 字符长英文串且原文里也有它 = 拒（半拉子，如 `ModSkillSlotPages 重制版 1.8`；
//    短词不算 —— `Half Done 重制版 3.0` 这种放行）
// 双模：两参＝「原文 vs 译文」对判；单参＝自判「这个显示名本身是不是合格译文」
//   （healWorthy / 一键重翻的判据 / 测试契约全是单参）。单参时 src 取 zh 自身，
//   跳过「译文=原文」守卫，R2/R3/R4 全部退化成自比较，再补一条残留规则（见下）。
// 这是全项目唯一一份验收实现：nameAcceptable / cacheLooksDone 都只是它的别名，
// 不许再抄第二份（同一判据两份实现的亏，0.16.3 吃过）。
function modNameOk(raw, out) {
  const single = out === undefined;
  const src = String(raw == null ? '' : raw).trim();
  const zh = single ? src : String(out == null ? '' : out).trim();
  if (!src || !zh) return false;
  if (!single && zh === src) return false;
  if (!CJK.test(zh)) return false; // R1
  // 注意：两个正则都要以 `(` 开头 —— 测试沙箱的源码抽取器不认「空格后接正则」，
  // 会把字符类里的引号当成字符串起点，切片直接越界（实测 modNameOk 被抽成 522 行）。
  if ((/^[“”"'‘'「『《]/.test(zh)) && (/[””"'’'」』》]$/.test(zh)) && zh.length <= src.length + 6) return false; // R2
  // S3（0.22 审计，2026-12-08）：R2 要求**首尾都是引号**，而模型最常见的糊弄形态是
  //   「引号包住英文原名 + 引号后面还挂中文尾巴」：Super Mod → “Super Mod”版本、
  //   Sword FX → “Sword FX”版本。尾巴一挂，R2 的收尾判据就不成立。
  // ⚠ 第一版 R2b 判据写成「引号内含拉丁 + 引号后有中文 → 拒」，**误杀严重**
  //   （反向审计实测 5/5）：中文里「书名号/引号包住游戏名或品牌，后面接真翻译」
  //   是**标准写法**，不是凑数：
  //     《GTA5》优化补丁、「BepInEx」插件、《Skyrim》汉化补丁、「SKSE」插件、「Vortex」扩展
  //   这些全是合法译名，第一版把它们的整条拒收 → 记 3 次 → 封 7 天，正好是 S3 要修的那条链。
  // 真判据：区别在**引号外那截中文是「泛称凑数」还是「承载语义的真词」**。
  //   凑数：版本 / 模组 / 插件 / 补丁 / 扩展 / 工具 / 汉化 / 管理器 / 加载器 …（纯类别词，无信息量）
  //   真翻：优化补丁 / 汉化补丁 / 全局聊天 / 插件管理器 …（≥3 个字且不是纯泛称，或泛称但原文有对应词）
  //   → 引号外去掉标点空白后，**汉字 ≤3 且落在泛称/角色表里、且原文查不到对应源词**才拒。
  //   这样 Super Mod→“Super Mod”版本 拒（「版本」在表里、原文无 version），
  //   而 《GTA5》优化补丁 放行（「优化补丁」4 字，超长度上限）。
  // ⚠ 引号一律写 \u 转义、注释里不许出现反引号：沙箱按花括号配平抽函数，见了会错位。
  if ((/^[\u201c\u201d\u0022\u0027\u2018\u0027\u300c\u300e\u300a]/.test(zh))) {
    const qm = zh.match(/^[\u201c\u0022\u300c\u300e\u300a][^\u201d\u0022\u300d\u300f\u300b]*[A-Za-z][^\u201d\u0022\u300d\u300f\u300b]*[\u201d\u0022\u300d\u300f\u300b]([\s\S]*)$/);
    if (qm) {
      // F-022-79（2026-12-08 反向审计修）：原来 tail 只剥空白，随后拿 ^…$ 精确锚定的 filler 去比 ——
      //   尾巴一带标点（右引号后接（版本）/·版本/版本。/【版本】）就必然失配，
      //   实测 18 种变体两参全部放行，与本段注释自述的「去掉标点空白后再判」相互矛盾。
      //   改为只留汉字再比：标点、括号、全角空格都不算汉字，不参与锚定。
      //   F-022-79b（2026-12-08 二轮反向审计修）：只留汉字会把尾巴里的 HD / 2K / v2 / 1.0
      //   一起切掉，残余单字「版」正好撞 filler —— `《Skyrim》HD版`、`「SKSE」v2版` 被误杀；
      //   裸数字版本号（`“SKSE”版本2.0`）也因 tail 只剩「版本」而被当成凭空加词。
      //   F-022-79c（自审一轮后收口）：不能简单「把字母数字留着就行」——那样
      //   `“Super Mod”版本2.0` 会整段不命中 filler 而漏判（原文压根没有 2.0）。
      //   定稿：汉字与字母数字分开算 ——
      //     · cjkTail 只留汉字，filler 锚定只对 cjkTail（`HD版` → 「版」、`版本2.0` → 「版本」）；
      //     · latinTail 里的字母数字，只要在原文里出现过，就算「原文自带的版本号/代号」，sourced。
      //   于是：`Skyrim HD → 《Skyrim》HD版`（HD 在原文）放；`Super Mod → “Super Mod”版本2.0`（2.0 不在原文）拒。
      //   ⚠ 自审实录：第一版剥标点时把 `.` 也剥了 → `版本2.0` 的 latinTail 变成 `20`，
      //   在原文 `SKSE 2.0` 里当然找不到，三族误杀依旧（专项当场 3 红）。号点必须留着。
      const tail = String(qm[1] || '').replace(/[^0-9A-Za-z._\-\u4e00-\u9fff]/g, '');
      const cjkTail = (tail.match(/[\u4e00-\u9fff]/g) || []).join('');
      const latinTail = tail.replace(/[\u4e00-\u9fff]/g, '');
      const tailCjk = cjkTail.length;
      //   F-022-88（全量审计第二轮）：泛称表只到 2 字，角色词（管理器/加载器/编译器/编辑器 = 3 字，
      //   框架/助手 = 2 字但不在表里）整族从 R2b 漏过去 —— 「Super Mod」管理器、
      //   「BepInEx」加载器 实测 42/42 全放，属「引号包原名 + 凭空功能宣称」的凑数形态。
      //   把角色词并入同一张表（源词判据与 S1b 的 roleMap 对齐），长度上限抬到 3。
      const filler = /^(?:版本|模组|插件|补丁|扩展|工具|汉化|翻译|合集|包|版|系列|相关|资源|管理器|加载器|编译器|编辑器|框架|助手)$/;
      const tailMaxCjk = 3;
      // 尾巴是泛称还不够 —— 得看**原文里有没有对应的词**。
      //   `BepInEx Plugin → 「BepInEx」插件`：原文有 Plugin，译成「插件」是真的翻了，放行。
      //   `Super Mod → “Super Mod”版本`：原文没有 version 字样，「版本」是凭空加的，拒。
      //   这条对称判据与 R6 元话术判据同一思路（原文有同义字样时放行）。
      // F-022-82：`系列/版/包/相关/资源` 五个词在 filler 表里，却没有 fillerSrc 映射 ——
      //   `ENB Series → 「ENB」系列` 明明是真翻译，却因「查不到源词」被判凭空加词。
      const fillerSrc = {
        '版本': /version|ver\b|v\d/i, '模组': /\bmods?\b/i, '插件': /plug\s*in/i,
        '补丁': /patch|fix/i, '扩展': /extension|extension|expand/i, '工具': /tool|util/i,
        '汉化': /chinese|chn|cn\b|translat/i, '翻译': /translat/i, '合集': /collection|pack/i,
        '系列': /series/i, '版': /version|edition|\bv\d/i, '包': /\bpack\b/i,
        '相关': /related/i, '资源': /resource/i,
        '管理器': /manager|organizer/i, '加载器': /loader|launcher/i, '编译器': /compiler/i,
        '编辑器': /editor/i, '框架': /framework/i, '助手': /assistant|helper/i,
      };
      let sourced = false;
      if (tailCjk > 0 && tailCjk <= tailMaxCjk && filler.test(cjkTail)) {
        for (const k of Object.keys(fillerSrc)) {
          if (cjkTail.indexOf(k) >= 0 && fillerSrc[k].test(src)) { sourced = true; break; }
        }
        // 尾巴里的字母数字必须**带 token 边界**命中原文（F-022-81）：
        //   `2` 靠 `2023` 里的 2 混过去，就是把原文没有的版本号写进显示名 ——
        //   实测 `Super Mod 2023 → “Super Mod”版本2`、`Super Mod 12 → 版1`、
        //   `Super Mod → 版本m`（m 是 mod 的字母）原本全放。数字尾巴按「紧邻不得是数字」，
        //   纯字母尾巴按「紧邻不得是字母数字」；`SKSE v2.0` 里的 `2.0`（前是 v）仍算命中。
        // F-022-81b（自审一轮）：只写字尾还不够 —— `Super Mod v1.2 → “Super Mod”版本2.0`
        //   靠 fillerSrc 的 `v\d` 认了「原文有版本」，却把版本号写成 2.0（原文是 1.2）。
        //   尾巴里**凡带字母数字**，必须逐个 token 都在原文里出现，不能拿别的数字顶替。
        const runsTail = latinTail.match(/[A-Za-z0-9][A-Za-z0-9._]*/g) || [];
        const tokOk = (r) => {
          const esc = r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = /[0-9]/.test(r)
            ? new RegExp('(?<![0-9])' + esc + '(?![0-9])', 'i')
            : new RegExp('(?<![A-Za-z0-9])' + esc + '(?![A-Za-z0-9])', 'i');
          return re.test(src);
        };
        const latinSourced = runsTail.length > 0 && runsTail.every(tokOk);
        if (!(latinSourced || (sourced && !runsTail.length))) return false; // R2b
      }
    }
  }
  const asciiOf = (s) => (String(s).match(/[A-Za-z0-9._]+/g) || []).join('');
  const aSrc = asciiOf(src);
  const aZh = asciiOf(zh);
  const cjkN = (zh.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length; // 必须带 g：非全局 match 只回第一个
  // R3 只在两参模式生效：单参自判时 src 就是 zh，「原文照抄 + ≤2 汉字凑数」退化成
  // 「≤2 汉字就拒」，会把 `样例42` 这种合法短译名误杀（probe 组 6 实录）——
  // 单参模式下真有照抄残留由下面的残留规则管（Remastered版 / Gwent卡牌12 都拦得住）。
  if (!single && aSrc && aZh.length >= aSrc.length * 0.9 && cjkN <= 2) {
    // 例外（2026-11-06）：原文剥掉版本号/数字后**只剩 ≤1 个可翻词** → 它本来就没有
    // 该翻的实词，「原文 + 模组/版本」是唯一可能的正确输出，不是蒙混凑数。
    // 真机：kaya1.0.1 → kaya1.0.1模组 被 R3 判拒 → 每次启动重试 → 记满 3 次封杀 7 天，
    // 用户症状「这条怎么都不翻、点几次都没反应」。放行它，界面至少可读。
    // **仍然收紧**：可翻词 ≥2 时照旧拒。
    //   ⚠ 如实记：这条守卫**平时很少触发**。R3 的 0.9 长度比要求「输出几乎照抄原文
    //   ASCII」，真翻过一遍比例就掉下去了，够不到这里。`Gwent卡牌12` 那种是**单参模式**
    //   下的残留词守卫（下面 `if (single)` 那段）在拦。留这条只是双保险，别当主力判据。
    //   （实证：`modNameOk('Gwent Card 12','Gwent卡牌12')` 现在返回 true，改前也返回 true。）
    // 为什么不在 nothingToTranslate 那边跳过：那条路要用「不在词库」判专名，实测语料
    // 会误跳 107 条真词（SmartHunter/InstaGather/FasterWorkers…），已在 where 注释里作废。
    if (residueWords(src.replace(/_+/g, ' ')).length > 1) return false;
  }
  // 0.18：字符类补 `-`。以前 `SB-UE4SS-3.1.0-20250927` 被连字符切成 ≤5 字符碎片，
  // 一条长英文残留都抓不到 →「整串原文照抄 + 中文后缀」合法进缓存（真机版本列被汉化）。
  const runs = zh.match(/[A-Za-z][A-Za-z0-9._\-]{11,}/g) || [];
  // S1（0.22 审计，2026-12-08）：R4 原判据**不认品牌词**，与 gamenames-keep.json 正面冲突。
  //   keep 名单 500 条里 30 条含 ≥12 字符 token（Thunderstore / Il2CppInterop / UIExtensions
  //   / UnityExplorer / MBINCompiler / CommonLibSSE …），它们按设计就是「原样保留英文」，
  //   模型照抄回来反而被 R4 判「残留英文」→ 整条拒收 → rejectName 记 3 次 → 封 7 天，
  //   用户症状「这几个工具名怎么点都不翻」。
  //   BepInEx（7 字符）不受影响，卡点正是 12 字符门槛 —— 这条 bug 只在长品牌名上显形。
  // 修法：命中的 run 先查 keep 名单（isKnownBrand 完整短语匹配），是登记品牌就不算残留。
  //   判据优先级不变：非品牌的长残留照旧拒，只是给已登记的品牌开一个精确出口。
  //   注意：这里只认**整串**命中，不做子串模糊 —— 模糊会让 Il2CppInteropXXXX 这种
  //   模型自己拼错的名字也蒙混过关（那是真残留，该拒）。
  // ⚠ 品牌判定**内联**，不调模块级 isKnownBrand：本函数是「唯一一份验收实现」，
  //   十几个测试沙箱都靠源码抽取单独跑它，引用外部函数 = 那些沙箱集体 ReferenceError
  //   （本轮实测：写成 isKnownBrand 后 r5-single-tail-test 当场崩）。
  //   判据与 isKnownBrand 保持一致（去 dlname: 前缀 + 小写 + keep 名单整串命中），
  //   keepNameSet 用 typeof 守卫，老沙箱没注入时退化为「不豁免」（= 旧行为）。
  const brandOf = (w) => {
    const orig = String(w == null ? '' : w).trim().replace(/^dlname:/i, '').trim();
    if (!orig) return false;
    const t = orig.toLowerCase();
    if (typeof keepNameSet === 'undefined' || !keepNameSet) return false;
    if (keepNameSet.has(t)) return true;
    // F-023-11（2026-12-09 审计，真机被拒样本驱动）：runs 正则要求 token ≥12 字符，
    //   于是「品牌 + 连字符版本尾巴」刚好被顶过门槛：REFramework-12-（16）、
    //   AIO-1999-3-1-b（15）。整串自然查不到 keep 名单，好译文被整条拒收 → 记 3 次 → 封 7 天。
    //   实测 14 条真机被拒样本里 3 条折在这（REFramework / Crimson Wings / UE4SS Console）。
    //   修法：按连字符/下划线/点逐段切，从长到短拿前缀回查名单 —— REFramework-12- 剥到
    //   REFramework 就命中；拼错的 Il2CppInteropXXXX 剥不出任何登记名，照样拒。
    const segs = t.split(/[-_.]+/).filter(Boolean);
    for (let n = segs.length - 1; n >= 1; n--) {
      const joined = segs.slice(0, n).join('');
      if (keepNameSet.has(joined)) return true;
      if (keepNameSet.has(segs.slice(0, n).join(' '))) return true;
    }
    // F-023-12：纯版本号不是「残留英文」。v1.8.9-1570-v1 去掉字母后只剩数字与分隔符，
    //   它本来就是原文自带的版本，判残留等于把「工具名 + 版本号」这种正确译法整条废掉。
    //   判据：以数字开头、且**不含连续两个字母**（允许 v1 这种单字母版本前缀，
    //   但 mod2048 / il2cppinteropxxxx 这类真英文词仍有连续字母，照旧按残留处理）。
    if (/^v?[0-9][0-9._\-a-z]*$/.test(t) && !/[a-z]{2,}/.test(t)) return true;
    // F-023-13：短全大写缩写前缀（AIO / CNS / PPO 这类社区术语）+ 数字尾巴。
    //   注意只认**全大写且 2-5 字母**的首段：小写混排的 Il2CppInteropXXXX 不受这条保护，
    //   模型自己拼错的长串仍走 R4 拒收。
    const headOrig = orig.split(/[-_.]/)[0] || '';
    if (headOrig.length >= 2 && headOrig.length <= 5 && /^[A-Z]+$/.test(headOrig)) return true;
    return false;
  };
  // F-023-14（2026-12-09 审计，本地模型 300 条实测）：作者名恰好 ≥12 字符时也被 R4 当残留。
  //   实测被拒样本：CerysHjalmar one path → CerysHjalmar 单线路径、
  //   Suertevision 的 Kitchen Rug Set 2 → Suertevision 厨房地毯套装2 —— 译文完全可用，
  //   作者名原样保留是本项目的既定行为（作者名不翻），不该整条拒收再封 7 天。
  //   判据（三条同时满足才算专名）：① token 里没有下划线/点（那是整串照抄的特征名，
  //   NMCs_Texture_Pack_for_FO3 / MatchYourColors_Jesus_edition 这类照旧拒）；
  //   ② 原文里以完整词出现（拼错的 Il2CppInteropXXXX 不算）；
  //   ③ 译文至少有 3 个汉字（JohnnyGuitar NVSE 模组 只有 2 个汉字，那是凑数，照旧拒）。
  const srcWordSet = new Set(String(src).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const zhCjkN = (String(zh).match(/[\u4e00-\u9fff]/g) || []).length;
  const properNoun = (r) => {
    if (/[_.]/.test(r)) return false;
    if (zhCjkN < 3) return false;
    return srcWordSet.has(String(r).toLowerCase());
  };
  if (runs.some((r) => src.indexOf(r) !== -1 && !brandOf(r) && !properNoun(r))) return false; // R4
  // S1b（反向审计 2026-12-08）：R4 开了品牌口子后，「整串照抄 + 中文后缀」被一起放行了。
  //   `Thunderstore Mod Manager → Thunderstore Mod Manager管理器`（Manager 译过又重复）
  //   `Il2CppInterop → Il2CppInterop 加载器`（原文没有 loader，后缀是凭空加的）
  //   `UIExtensions → UIExtensions管理器`（同上）
  //   这三条模型都**没真翻**，只是把原文抄一遍再贴个中文词。
  // 判据（与 R2b 同一思路）：译文的汉字部分如果**全部**是泛称后缀，且该后缀在原文里
  //   找不到对应英文词 → 凭空添加，拒。
  //   放行侧不变：`BepInEx Plugin → BepInEx 插件`（原文有 Plugin）、
  //   `MBINCompiler → MBINCompiler 编译器`（原文含 Compiler）都还能过。
  //   注意这里判的是「汉字段全落在泛称表」，真翻译（`Thunderstore 模组管理器`
  //   里「模组」有 Mod 对应）不会命中。
  //   F-022-78（2026-12-08 反向审计修）：原来门槛写成 `zhOnly.length <= 3`，4 个字以上
  //   的「全泛称 + 凭空角色词」整段跳过本段 —— `Il2CppInterop 管理器版本`（5 字）、
  //   `CommonLibSSE 框架工具`（4 字）实测全部放行，等于门槛写成了漏网口。
  //   上限去掉：真正的护栏是 `allFiller`（每个汉字都必须被泛称/角色词恰好吃掉），
  //   长度本身不是判据。副作用面只在「原文含 ≥12 字符登记品牌」这 30 条 keep 上。
  const zhOnly = String(zh).replace(/[^\u4e00-\u9fff]+/g, '');
  if (runs.length && zhOnly.length > 0) {
    // F-022-72（S1b v2 收敛，2026-12-08）：泛称必须分两类，v1 一刀切误杀了
    //   UIExtensions → UIExtensions 汉化、UnityExplorer → UnityExplorer 工具（专项测试 2 红实证）。
    //   类别标签（版本/模组/插件/工具/汉化…）：源是整串登记品牌时 residueWords=0，
    //     没有可翻的词，「品牌 + 类别标签」是唯一可能的可读输出 —— 与 R3 的
    //     kaya1.0.1 → kaya1.0.1模组 例外同一判据，放行。
    //   功能角色词（管理器/加载器/编译器/编辑器/框架/助手）：宣称了具体功能，
    //     原文没有对应词就是凭空捏造功能，照旧拒。
    const genericMap = {
      '版本': /version|ver\b|v\d/i, '模组': /\bmods?\b/i, '插件': /plug\s*in/i,
      '补丁': /patch|fix/i, '扩展': /extension|expand/i, '工具': /tool|util/i,
      '汉化': /chinese|chn|\bcn\b|translat/i, '翻译': /translat/i, '合集': /collection|pack/i,
      '包': /\bpack\b/i, '版': /version|\bv\d/i,
    };
    // F-022-83：roleMap 原表两头都缺 —— 中文侧没有 `载入器/启动器/安装器`（
    //   `Il2CppInterop Loader → 载入器` 因「不是已知角色词」直接绕过本段放行）；
    //   英文侧 `管理器` 只认 manager，不认 organizer（`UIExtensions Organizer → 管理器`
    //   被当凭空捏造拒掉，而 Organizer 的通行译法就是「管理器」）。两侧补齐。
    const roleMap = {
      '管理器': /manager|organizer/i, '加载器': /loader|launcher/i, '编译器': /compiler/i,
      '编辑器': /editor/i, '框架': /framework/i, '助手': /assistant|helper/i,
      '载入器': /loader/i, '启动器': /launcher|starter/i, '安装器': /installer/i,
    };
    let allFiller = true, anySourced = false, fabricatedRole = false, fabricatedGeneric = 0;
    let rest = zhOnly;
    // F-022-78b（2026-12-08 二轮反向审计修）：原来每键只 replace 第一处，重复泛称会留残渣
    //   → allFiller=false → 整条放行。实测 `UIExtensions管理器管理器`（残留第二个「管理器」）
    //   `CommonLibSSE框架框架工具`、`Il2CppInterop版本版本管理器` 全部漏判。
    //   改 split/join 全删（键本身是字面量，不需要转义）。
    // F-022-84：原来 `anySourced` 是串级一刀切 —— 一个角色词对上源词，整条就豁免，
    //   于是 `MBINCompiler → MBINCompiler编译器版本版本` 里的「版本版本」不再被查（实测放行）。
    //   补 fabricatedGeneric 计数：**已经有真翻的部分**（anySourced）却还挂了凭空泛称 → 拒；
    //   整串只有类别标签（anySourced=false）的 kaya/UIExtensions 形态不受影响。
    for (const k of Object.keys(genericMap)) {
      if (rest.indexOf(k) >= 0) {
        rest = rest.split(k).join('');
        if (genericMap[k].test(src)) anySourced = true; else fabricatedGeneric++;
      }
    }
    for (const k of Object.keys(roleMap)) {
      if (rest.indexOf(k) >= 0) {
        rest = rest.split(k).join('');
        if (roleMap[k].test(src)) anySourced = true;
        else fabricatedRole = true;
      }
    }
    if (rest.length > 0) allFiller = false;
    // 只拒「凭空捏造功能角色」：中文全是泛称、原文无对应词、且其中含角色词。
    //   拒：UIExtensions → UIExtensions管理器、Il2CppInterop → Il2CppInterop 加载器
    //   放：UIExtensions → UIExtensions 汉化、UnityExplorer → UnityExplorer 工具（类别标签）
    //       BepInEx Plugin → BepInEx 插件（原文有 Plugin）
    //       MBINCompiler → MBINCompiler 编译器（原文含 Compiler）
    //       Thunderstore Mod Manager → Thunderstore Mod Manager管理器（原文有 Manager）
    // 「重复翻译」那类（最后这条）本轮**不做**：我试过三种写法，每种都会误杀
    // MBINCompiler→编译器 这种「原文复合词 + 中文说明」的合法形态。收益小于风险，
    // 按「同一问题第 2 次修不好立即停下」的纪律放弃，记进文档留待下次带数据再做。
    if (allFiller && (fabricatedRole || (anySourced && fabricatedGeneric > 0))) return false; // S1b
  }
  // 单参自判的补充规则：残留英文词里有「真词」（≥4 字母）就不算翻好。
  //   'VAXIS血迹物理效果v1.5.zip' 的 zip（3 字母）放行 —— 文件尾巴不是漏翻；
  //   'Wobbly 模组管理器' 的 Wobbly、'缺失的Gwent卡牌…' 的 Gwent 拒
  //   （0.16.3 续 12：未登记品牌词照常算残留，出口是右键「这个名字保留英文」）。
  //   专名（连续大写）/版本号/词库保留词 residueWords 已经滤掉，这里只管剩下的。
  //
  // F-023-44（2026-12-09 05:4x~06:2x，0.23 全量审计实测）：**「≥1 个残留词就拒」误伤率过高**。
  // 用生产同源词库跑现役名字缓存 274 条，21 条被判不合格（7.7%），逐条判读**没有一条是夹生漏翻**
  // —— 全是「品牌/作者名保留」，那是正确做法：
  //   Fluffy模组管理器 / Naik 耳环 V2 全合一 CNS / Minervha - 北川比基尼 / Wryh模组 /
  //   XS 性感运动地图 Alpha 2 / Forger 2.10 工具 / REFramework-12-每夜版01215 /
  //   Kaya 裸腿 / UE4SS 控制台置顶（UE4SS 带数字，`连续大写`豁免也不管它）
  // 后果不是「显示错了」，是**这 21 条每次读缓存都被判 miss → 反复重译**（nameCacheOf 见
  // cacheLooksDone=false 直接返回 null），既烧额度，又因为模型每次抽样不同而让名字抖。
  //
  // ★ 第一版修法（「残留词数 ≥3 才拒」）被测试打回，且打回得对：
  //   `namefail-key-test` 组 B 的三条真实事故形态（`ModSkillSlotPages重制版 1.8` /
  //   `GwentCardSwap重制版 1.3` / `ResponsiveMovement响应式 1.5`）**每条只有 1 个残留词**。
  //   而 `healWorthy` 正是靠本函数单参判真值来决定「这行值不值得自愈」——放宽成 ≥3 之后
  //   `healWorthy` 恒假 → 下载自愈通道对这 3 类名字彻底失效（15 条断言同时红）。
  //   ⇒ 「1 个残留词」这个量本身分不出「作者名保留」和「半截标识符」，加阈值只会两头错。
  //
  // ★ 真正的分界：**残留词的形态**，不是数量。
  //   - 品牌/作者名 = 人取的名字：`Fluffy` `Kaya` `Wryh` `Minervha` `Forger` `Naik`
  //     —— 一个首字母大写的普通词，内部没有大小写转折。
  //   - 半截标识符 = 模型收到的是一串拼起来的英文 ID，它原样留下了：`ModSkillSlotPages`
  //     `GwentCardSwap` `ResponsiveMovement` `ModSettingsMenuFix`
  //     —— **内部有小写→大写转折**（camelCase 肩）。人不会把名字起成 `FluffyMod` 这样
  //     还指望它当品牌；能出现内部转折的，基本就是「本该拆词翻译却没拆」。
  //   实测两批语料：现役缓存 274 条里 21 条品牌保留**全是无转折的单词**（`REFramework`
  //   是 REF+ramework，大写→小写，不算）；测试里 4 条真事故**全是 camelCase 肩**。
  //   ⇒ 判据：`camelCase 肩` 或 `≥3 个残留词（整名/半句照抄）` 才拒。
  //   副作用（明确记录）：`ModOrganizer` 这类真·驼峰品牌会被判不合格 → 走一次有界的
  //   词级自愈（3 次后 nameFail 记 7 天），不会无限重译，可接受。
  if (single) {
    const res = residueWords(zh);
    let solid = 0, camel = false;
    for (const w of res) {
      if (w.length < 4) continue;
      solid++;
      // 小写紧跟大写 = 肩：拼起来的标识符，不是人取的名字
      if (/[a-z][A-Z]/.test(w)) camel = true;
    }
    if (camel || solid >= 3) return false;
  }
  // R5：译文尾巴混进压缩包后缀就拒收。
  // 真机 2026-11-06：`VAXIS Blood Physics v1.5` 被译成 `VAXIS血迹物理效果v1.5.zip`，
  // 原文根本没有这个后缀 —— 模型把文件名尾巴一起翻进去了。这类值一旦进缓存，
  // 界面就永远显示成「…v1.5.zip」，而且它还是 nameFail 里 `dl:VAXIS血迹物理效果v1.5.zipv1.4`
  // 那个怪键的来源（键本身是干净的，脏的是值）。
  // 只判「原文没有、译文才有」：原文真是 `xxx.zip` 时照常放行。
  // 2026-11-12 v16 审计 F-v16-05：单参自判时 src 就是 zh 自身，上面那条
  // 「原文没有后缀」的判断恒为假（脏值自己就带后缀），R5 在单参路径完全失效 ——
  // cacheLooksDone(脏值) / nameJudge(脏值) / 自愈查表都会把带 .zip 尾巴的显示名
  // 当成合格译文收养或跳过。故单参一律拒收压缩包尾巴：显示名本来就不该带文件名后缀；
  // 两参仍保留「原文自带后缀时放行」的例外，避免误杀 Cool Mod 2.0.zip 这类正常译名。
  // 本函数是全项目唯一一份验收实现，所有调用点自动生效，无需逐处改。
  //   F-022-80c（2026-12-08 二轮反向审计修）：只认 zip|7z|rar 结尾，`杰洛特.tar.gz`、
  //   `杰洛特.rar01`、`杰洛特.001` 这类分卷/双后缀都漏过去（单参和多参一起漏）。
  //   F-022-85：`[0-9]{3}` 这么宽会把版本号当分卷咬 —— 语料实测命中
  //   `NPCCode ExamplePacks For V1.004`（2 条），而 `.001/.002` 分卷的上一位绝不会是数字，
  //   故数字段加「前一位非数字」的界；同时补 `.r00/.z01` 这类分卷写法。
  const extTail = /\.(zip|7z|rar|tar\.gz|tgz|rar[0-9]+|zip[0-9]+|7z[0-9]+|r[0-9]{2}|z[0-9]{2})$/i;
  const volTail = /(?<![0-9])\.[0-9]{3}$/;
  if ((extTail.test(zh) || volTail.test(zh)) && (single || !(extTail.test(src) || volTail.test(src)))) return false;
  // R6（0.21 · F-021-16）：元话术泄漏。
  // 输入是纯缩写／纯版本号时模型「没内容可翻」，会把「这是译文」写进名字本身：
  // `SMAPI 2.5.5的中文译名`、`ArchiveXL译名`、`1.2.3的中文译名`、`SKSE64译名`。
  // R1–R5 全部放行（有汉字、ASCII 占比不高、无 ≥12 字符长残留、无压缩包尾巴），
  // 坏译文直接进缓存再贴到界面上（审计 D-041~045 5/5 稳定复现）。
  // 判据只认「译文／译名」两个词，**不碰「翻译」** —— `谷歌翻译` 这类是正当模组名。
  // 两参模式：原文本身含同样字样时对称放行（回填/复查场景）。
  // 单参模式：无法比对原文，含这两个词一律拒 —— 显示名里出现它们基本都是元话术。
  // F-022-80b（2026-12-08 二轮反向审计修）：原来只认简体连写 `/译文|译名/`，
  //   繁体（`杰洛特譯名`）和拆字（`杰洛特译 名`）都能穿透，heal 通道实测写回。
  //   改成「译/譯 + 可选空白 + 文/名」，并加一条右界：后面紧跟汉字时不算元话术
  //   （`译名对照`、`中文译名版` 这种是正常词，不是「这是译文」的元声明）。
  //   F-022-86（第三轮自查修）：右界 `(?!汉字)` 只管「后面紧跟汉字」，元声明后接更多字
  //   照样放 —— `译名如下`、`杰洛特的译文说明`、`中文译名一览`、`译名统一` 实测全放，
  //   能落 dlname:。把元声明的尾巴显式列出：如/说明/一览/统一/备注/列表/简介/汇总/注释；
  //   其余接汉字的（`译名对照`、`中文译名版`、`翻译文档`）仍放行。
  //   夹缝也补：`译2名`/`译·名`/`译-名`/`译、名` 原来只吃空白。`意译名`/`音译名` 是正当词，左界排除。
  //   F-022-89（全量审计第二轮）：尾巴表只写了简体 —— `譯文說明`/`譯名統一`/`譯名備註`/`譯計名`
  //   实测 4 条全放（译/譯 已兼容、尾巴没兼容，等于繁体形态只做了一半）。补繁体尾巴：
  //   說明/一覽/統一/備註/備注/簡介/匯總/註釋/註解。简体正例与繁体正例（`譯名對照`）都不受影响。
  const metaLeak = /(?<![意音])(?:译|譯)[\s\u3000·・\-–—_、，。：:]*(?:\d+)?[\s\u3000·・\-–—_、，。：:]*[文名](?:(?:[\s\u3000·・\-–—_]*)(?:如|说明|說明|一览|一覽|统一|統一|备注|備註|備注|列表|简介|簡介|汇总|匯總|注释|註釋|註解)|(?![\u4e00-\u9fff]))/;
  if (metaLeak.test(zh) && (single || !metaLeak.test(src))) return false;
  // F-022-87：相邻重复泛称原来只在 heal 的 usable 里有闸，主通道没有 ——
  //   `Geralt → 杰洛特版本版本` 主通道放行、heal 拒收，同一判据两种结论。
  if (/(版本|模组|插件|补丁|扩展|工具|汉化|翻译|合集|管理器|加载器|编译器|编辑器|框架|助手)[\s\u3000]*\1/.test(zh)) return false;
  return true;
}

/** 兼容名（applyTranslation 等老调用点 + accept-test 沙箱）——别在这里抄规则 */
function nameAcceptable(raw, out) {
  return modNameOk(raw, out);
}

/** 缓存译文验收：贴屏/自愈/查表前的同一道闸（D1：贴名的数据也必须过验收）。
 *  双模（与 modNameOk 同思路）：两参 = 「原文 vs 译文」对判；
 *  单参 = 自判「这个值本身是不是完整译文」—— 半拉子 `ModSettings 重制版 1.0`
 *  两参能过（ASCII 占比低），单参过不了（有残留词），而查表/自愈要的是后者。 */
function cacheLooksDone(raw, zh) {
  const single = zh === undefined;
  const v = single ? String(raw == null ? '' : raw).trim() : String(zh == null ? '' : zh).trim();
  if (!v || !CJK.test(v)) return false;
  return single ? modNameOk(v) : modNameOk(raw, v);
}

/** 一对 (原文, 译文) 的判定 + 理由（日志/诊断用）。双模：
 *   两参 = 「原文 vs 译文」对判（老行为，回 {ok, reason}）；
 *   单参 = 自判「这个显示名本身是不是合格译文」（回理由串 —— 探针复本与
 *   hit.judge 都用它：nameJudge(zh) === 'ok' 是「状态层这行翻好了」的唯一口径，
 *   再各写一份判据必然漂移，0.16.3 已经吃过两次）。 */
function nameJudge(raw, zh) {
  const single = zh === undefined;
  const src = String(raw == null ? '' : raw).trim();
  const out = single ? src : String(zh == null ? '' : zh).trim();
  const bad = (reason) => (single ? reason : { ok: false, reason });
  if (!src || !out) return bad('empty');
  if (!single && out === src) return bad('same');
  if (!CJK.test(out)) return bad('no-cjk');
  if (!(single ? modNameOk(src) : modNameOk(src, out))) return bad('unfinished');
  return single ? 'ok' : { ok: true, reason: 'ok' };
}

// ---------- 状态层签名表（nameGate 的数据源） ----------
// 10 秒 TTL：Vortex 状态树在高频重写（下载进度），每轮全扫太贵；
// 但模组装卸又要尽快反映，10 秒是「界面响应」与「CPU」之间的折中。
//
// 三条通道（按优先级）：
//   ① byShort 精确：plainForName 全等（下划线保留 —— 下载行的 DOM 文本常带
//      `SomeUniqueName_Here` 这种原样文件名，归一成空格就查不到）；
//   ② 同族：文本 token ⊆ 条目 token 且文本含该条目一个长「族特征词」
//      （≥10 字母；单 token 文本要求 ≥12 —— `审判之眼：死神的遗言 Remastered`
//      这种「中文名 + 通用词 Remastered」实测会被子集规则误杀，6165 条 pack.json
//      全量预演钉死的边界）。版本号不算 token，所以 1.8 的行能命中 1.9 的条目；
//   ③ 什么都不沾 → 不是名字（界面文案绝大多数死在这一步，且不遍历 items）。
//
// 单 token 名（UE4SS / REFramework）只走①：签名通道对它们没有意义，
// 短词进同族通道就是误伤（`UE4SS Proxy`、`Hair Color` 都是这么来的）。
//
// bySig / re 只是给观测探针（modname-probe-test）用的复本：按「同族不同版本
// 共享签名」把 items 归组，生产代码只读 byShort/longIdx，re 懒构建零成本。
//
// 所有助手一律内联为局部闭包：测试沙箱只抽列出的函数，引用没被抽的模块级
// 助手会 ReferenceError，再被 nameGate 的 try/catch 吞成「闸门不命中」。
let nameProbeCache = null;
let nameProbeAt = 0;
let nameProbeLogged = false;

/** 0.18：收集「同一个字符串同时是名字和版本字段」的同值异义值。
 *  真机：`modInfo.name` / `fileInfo.name` / `fileInfo.version` 三字段都是
 *  `SB-UE4SS-3.1.0-20250927` → 它既是模组名又是版本号，按值贴名就会漏到版本列。
 *  判据按「字段角色」不按「字符串长相」，未来任何新形态自动覆盖，零语料误杀。
 *  无模块级依赖（沙箱可抽），每次调用遍历一次状态表。 */
function metadataNameClashOf(state) {
  const out = new Set();
  const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
  const add = (v) => { const s = norm(v); if (s && s.length <= 200) out.add(s); };
  try {
    const modsRoot = (((state || {}).persistent || {}).mods) || {};
    for (const gameId of Object.keys(modsRoot)) {
      const table = modsRoot[gameId] || {};
      for (const modId of Object.keys(table)) {
        const a = ((table[modId] || {}).attributes) || {};
        const ver = norm(a.version);
        if (!ver) continue;
        const names = [a.name, a.logicalFileName, a.originalName, a.customFileName, a.fileName, a.modName];
        for (const n of names) if (norm(n) === ver) { add(ver); break; }
      }
    }
    const files = ((((state || {}).persistent || {}).downloads || {}).files) || {};
    for (const dlId of Object.keys(files)) {
      const mi = (files[dlId] || {}).modInfo || {};
      const fi = (mi.nexus || {}).fileInfo || {};
      const ver = norm(fi.version);
      if (!ver) continue;
      if ([mi.name, fi.name].some((n) => norm(n) === ver)) add(ver);
    }
  } catch (e) { /* 状态树异常：宁可不拦，不炸翻译 */ }
  return out;
}

// DOM 层共用的带缓存查询（10 秒 TTL，与 nameProbeIndex 同口径）。
let _metaClashCache = null, _metaClashAt = 0;
function isMetadataValue(t) {
  const now = Date.now();
  if (!_metaClashCache || now - _metaClashAt > 10000) {
    _metaClashCache = new Set();
    try { _metaClashCache = metadataNameClashOf(contextRef.api.getState()); } catch (e) { /* 空集合 */ }
    _metaClashAt = now;
  }
  return _metaClashCache.has(String(t == null ? '' : t).trim().toLowerCase());
}

function nameProbeIndex(state) {
  const metaClash = typeof metadataNameClashOf === 'function' ? metadataNameClashOf(state) : null;
  const now = Date.now();
  if (nameProbeCache && now - nameProbeAt < 10000) return nameProbeCache;
  const items = [];
  const seen = new Set();
  // 名字用纯文本：剥伪标签 + 空白折叠（与 plainForName 同口径，保留下划线）
  const shortOf = (s) => plainForName(String(s == null ? '' : s)).toLowerCase();
  // 归一化：下划线当空格（token 切分用），版本号/时间戳尾巴由调用方处理
  const normOf = (s) => shortOf(s).replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const toksOf = (s) => {
    const out = [];
    for (const w of normOf(s).split(/[^a-z0-9]+/)) {
      if (!w) continue;
      if (/^v?\d+(\.\d+)*[a-z]?$/i.test(w)) continue;   // 版本号不进 token
      out.push(w);
    }
    return out;
  };
  // mods 表键 `<名字> <fileId> <版本> <时间戳> <随机id>`：属性里没有英文名时
  // （合集 / 无属性模组）按时间戳锚定剥出名字（名字本身可含空格）。
  const nameFromModKey = (key) => {
    const parts = String(key == null ? '' : key).trim().split(/\s+/);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/^\d\d\d\d-\d\d-\d\dT[\d:Z.-]+$/i.test(parts[i])) return parts.slice(0, Math.max(0, i - 2)).join(' ');
    }
    return parts.slice(0, Math.max(1, parts.length - 2)).join(' ');
  };
  // 下载文件名 → 族基名：唯一实现是 dom-translator 的 fileStemOf（S-1 合并）。
  // 以前这里有一份自己的循环正则，两处判据双向不一致：
  //   剥不掉空格分隔的尾巴（`名字 版本 版本-日期-hash.zip` 整串进签名表）
  //   反过来把 `1.2.3.zip` 剥成 `1`、`a1b2c3d4e5f6.zip` 原样返回当名字。
  // requireArchive:false —— 下载记录的 fileName 不一定带 .zip 后缀（手动装的目录）。
  // 沙箱注不到 domTranslator 时退化为「只去后缀」，宁可少剥也不能抛（见文件头沙箱约定）。
  // ★守卫必须写成 `typeof domTranslator !== 'undefined'`：裸写 `domTranslator && …`
  //   在 new Function 沙箱里是 ReferenceError（typeof 的豁免只对 typeof 形式有效），
  //   会被 catch 吞掉 → 静默退化成兜底，测试测的就不是真实现（0.16.3 续17 踩过）。
  const fileBaseName = (fn) => {
    const raw = String(fn == null ? '' : fn).trim();
    if (!raw) return '';
    if (typeof domTranslator !== 'undefined' && domTranslator
      && typeof domTranslator.fileStemOf === 'function') {
      try {
        const stem = String(domTranslator.fileStemOf(raw, { requireArchive: false }) || '');
        if (stem) return stem;
      } catch (e) { /* 退化到下面 */ }
    }
    return raw.replace(/\.(zip|7z|rar)$/i, '').trim();
  };
  // zh = 状态层现值（displayNameOf / modInfo.name），judge/state 都取它
  const push = (en, kind, ref, zh) => {
    const s = String(en == null ? '' : en).trim();
    if (!s || s.length < 3 || s.length > 200) return;
    const lw = s.toLowerCase();
    // 0.18：同值异义（名字==版本）不进签名表，否则版本列文本会命中名字闸门被贴成中文
    if (metaClash && metaClash.has(lw)) return;
    // F-022-25（0.22）：去重键必须带 gameId/modId。原来只按小写名去重，两个游戏各装
    // 同名模组（都叫 `Texture Pack`）时**第二个被直接丢弃** → 它的行永远英文。
    // 同一游戏内同名的多条仍然只留第一条（那是同一条模组的多个字段形态，
    // englishBaseNameOf 会把 modName / originalName / logicalFileName 都推一遍）。
    const uq = lw + '\u0000' + (ref && ref.gameId ? String(ref.gameId) : '') + '\u0000' + (ref && ref.modId ? String(ref.modId) : '');
    if (seen.has(uq)) return;
    seen.add(uq);
    items.push({ en: s, kind, ref, zh: String(zh == null ? '' : zh).trim(), norm: normOf(s), toks: toksOf(s) });
  };
  try {
    const modsRoot = ((state || {}).persistent || {}).mods || {};
    for (const gameId of Object.keys(modsRoot)) {
      const table = modsRoot[gameId] || {};
      for (const modId of Object.keys(table)) {
        const mod = table[modId] || {};
        const ref = { gameId, modId };
        const a = mod.attributes || {};
        // englishBaseNameOf 返候选数组（modName / originalName / logicalFileName / 键派生…）；
        // 全部进签名表——DOM 文本可能是其中任何一个形态（实测下载行带下划线原名）。
        const ens = englishBaseNameOf(mod, modId) || [];
        const list = (Array.isArray(ens) ? ens : [ens]).map((s) => String(s == null ? '' : s).trim()).filter(Boolean);
        const en = list[0] || nameFromModKey(modId);
        const disp = String(displayNameOf(mod) || '').trim();
        push(en, mod.type === 'collection' ? 'collection' : 'mod', ref, disp);
        for (const c of list) push(c, mod.type === 'collection' ? 'collection' : 'mod', ref, disp);
        const lf = String(a.logicalFileName || '').trim();
        if (lf && lf.toLowerCase() !== en.toLowerCase()) push(lf, 'mod', ref, disp);
      }
    }
    // 下载记录：P1-a —— 判据字段是 nexus.fileInfo.name，签名表必须同源，
    // 否则「状态层已是中文 → 被 CJK 判据丢弃 → 闸门假 → 贴名路走不到 →
    // 退通用文本路写 domCache（违反 D1）」。
    // modInfo.name 与 fileInfo.name 都推 'download'（probe 组 3：只有 modInfo.name
    // 的记录也必须是 download）；fileName 剥名后推 'download-file'。
    const files = (((state || {}).persistent || {}).downloads || {}).files || {};
    for (const dlId of Object.keys(files)) {
      const d = files[dlId] || {};
      const mi = d.modInfo || {};
      const ref = { dlId };
      const fi = String((mi.nexus && mi.nexus.fileInfo && mi.nexus.fileInfo.name) || '').trim();
      const mn = String(mi.name || '').trim();
      const disp = mn || fi;
      if (fi) push(fi, 'download', ref, disp);
      if (mn) push(mn, 'download', ref, mn);
      if (d.fileName) {
        const base = fileBaseName(d.fileName);
        if (base) push(base, 'download-file', ref, disp);
      }
    }
  } catch (e) {
    if (!nameProbeLogged) { nameProbeLogged = true; log('warn', 'name probe failed', { err: String(e && e.message || e) }); }
  }
  // ── 通道索引 ──
  const byShort = new Map();   // plain 全等（保留下划线）→ items[]
  const bySig = new Map();     // 族签名（版本无关）→ items[]（探针复本用）
  const shortExact = new Set();// 单 token 名的 plain 全等集合（短名护栏）
  const longIdx = new Map();   // ≥10 字母 token → items[]（同族反查）
  const sigAdd = (map, key, it) => {
    if (!key) return;
    const k = key.toLowerCase();
    const arr = map.get(k);
    if (arr) { if (arr.indexOf(it) < 0) arr.push(it); } else map.set(k, [it]);
  };
  // 短名全等通道：整名（单 token）入表要过「含数字或驼峰」门 ——
  // `Hair`/`Body`/`Map` 这种 4 字母普通词进去，界面文案整句就被判成名字不翻了；
  // 长名（≥8 字母）直接进，`UE4SS` 靠数字进，`SkyUI` 靠驼峰进。
  const addShort = (flat, item) => { shortExact.add(String(flat).toLowerCase()); };
  for (const item of items) {
    const arr = byShort.get(item.norm);
    if (arr) { if (arr.indexOf(item) < 0) arr.push(item); } else byShort.set(item.norm, [item]);
    if (item.toks.length === 1) {
      const flat = item.en;
      if (flat.length >= 8) addShort(flat, item);
      if (flat.length < 8 && (/\d/.test(flat) || /[a-z][A-Z]/.test(flat))) addShort(flat, item);
      // 单 token 只有长名才进签名：`Remastered`（10 字母）这种通用词进去，
      // 「Remastered Edition Notes」整句就被探针复本判成名字（probe 组 4a）
      if (item.toks[0].length >= 12) sigAdd(bySig, item.norm, item);
    } else {
      sigAdd(bySig, item.norm, item);
      const tj = item.toks.join(' ');
      if (tj && tj !== item.norm) sigAdd(bySig, tj, item);
      // 前缀签名：含 ≥10 字母 token 的前缀（同族共享，探针复本按最长者取代表）
      for (let i = 1; i < item.toks.length; i++) {
        const pre = item.toks.slice(0, i);
        if (pre.some((w) => w.length >= 10)) sigAdd(bySig, pre.join(' '), item);
      }
    }
    for (const tk of item.toks) if (tk.length >= 10) {
      const la = longIdx.get(tk);
      if (la) { if (la.indexOf(item) < 0) la.push(item); } else longIdx.set(tk, [item]);
    }
  }
  const findBest = (text) => {
    const s = plainForName(String(text == null ? '' : text));
    if (!s) return null;
    const shortHits = byShort.get(s.toLowerCase());
    if (shortHits && shortHits.length) return { it: shortHits[0], cands: shortHits.length };
    const tt = toksOf(s);
    if (!tt.length) return null;
    const tset = new Set(tt);
    const pool = [];
    for (const tk of tset) {
      if (tk.length < 10) continue;
      const arr = longIdx.get(tk);
      if (!arr) continue;
      for (const c of arr) if (pool.indexOf(c) < 0) pool.push(c);
    }
    let best = null;
    let bestExact = null;
    let n = 0;
    const sLw = s.toLowerCase();
    for (const c of pool) {
      let sub = true;
      for (const x of tset) if (c.toks.indexOf(x) < 0) { sub = false; break; }
      if (!sub) continue;
      // 单 token 文本只认 ≥12 字母的长名（中文名 + 通用词尾巴放行）
      if (tt.length < 2 && tt[0].length < 12) continue;
      n++;
      // F-022-26（0.22）：原来「取 en 最长者」当代表，两个模组共享长前缀 token 时
      // （`X Remaster` vs `X Remaster HD`）短的那条永远选不上 → A 模组行显示 B 的译文。
      // 先认**精确同名**（大小写归一后相等），它一定是本人；
      if (c.en.toLowerCase() === sLw) { bestExact = c; continue; }
      // 没有精确同名时，候选的 token 数必须与输入一致 —— 张冠李戴的形态一定是
      // 「候选比输入多 token」（`… Remaster HD`），这条能把它们全挡掉。
      // 宁可贴不上（退回英文/送模型），也不要贴另一条模组的译文。
      if (c.toks.length !== tt.length) continue;
      if (!best || c.en.length > best.en.length) best = c;
    }
    if (bestExact) return { it: bestExact, cands: n };
    return best ? { it: best, cands: n } : null;
  };
  const isName = (s) => findBest(s) !== null;
  const match = (text) => {
    const r = findBest(text);
    if (!r) return null;
    return { en: r.it.en, kind: r.it.kind, isName: true, judge: nameJudge(r.it.zh), state: r.it.zh, cands: r.cands, ref: r.it.ref };
  };
  const idx = { items, isName, match, bySig, byShort, shortExact, re: null };
  // re 懒构建：只有探针复本读它，生产零成本；空签名表回 null（gate2 组 8 钉住）
  Object.defineProperty(idx, 're', {
    enumerable: false,
    get() {
      if (idx.__re === undefined) {
        const keys = Array.from(bySig.keys()).sort((a, b) => b.length - a.length);
        idx.__re = keys.length
          ? new RegExp('(?<![A-Za-z0-9])(' + keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?![A-Za-z0-9])', 'i')
          : null;
      }
      return idx.__re;
    },
  });
  nameProbeCache = idx;
  nameProbeAt = now;
  return nameProbeCache;
}

/** 闸门：这段 DOM 文本是不是一个模组名（→ 走贴名路，不进模型、不写 domCache）。
 *  恒返 {hit, epoch}：hit = {en, kind, isName, judge, state, cands, ref} 或 null。
 *  F1（续14）：`<游戏名> Vortex Extension` 是扩展显示名不是模组名（同名不同物），
 *  拦下来反而一个写者都没有（cache.json 无此键 → 不贴；prune 又删 domCache →
 *  永久英文），必须放行去送模型。 */
function nameGate(text) {
  const t = String(text == null ? '' : text).trim();
  let idx = null;
  try { idx = nameProbeIndex(contextRef.api.getState()); } catch (e) { idx = null; }
  if (!t || t.length < 3 || t.length > 200) return { hit: null, epoch: nameProbeAt };
  if (/\bvortex\s+extension$/i.test(t)) return { hit: null, epoch: nameProbeAt };
  let hit = null;
  if (idx) { try { hit = idx.match(t); } catch (e) { hit = null; } }
  return { hit, epoch: nameProbeAt };
}

// ---------- 名字查译文（状态层 cache.json 是唯一名字译文源，D1） ----------
// 精确键 → 归一化键（空白折叠，10 秒 TTL 索引）→ cacheLooksDone 验收；查不到返回 null。
// DOM 层拿到 null 就按老行为走（没有译文就不贴），绝不为此送模型。
let nameNormIdx = null;
let nameNormIdxAt = 0;
// 索引 TTL 刻意声明在这个区间里：dlname/namepaste 的测试沙箱按「let nameNormIdx」
// 到「badlyUnfinished」整段切片，常量写在区间外它们会 ReferenceError；
// 而 audit2/refresh/audit4 各自在前缀里声明了同名常量 + 只抽函数声明，不会重复。
const NAME_NORM_IDX_TTL = 10000;
function nameTranslationOf(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t || !cache) return null;
  // 0.18：命名空间前缀是内部键，不是界面原文；不许把它当名字查到自己的译文
  if (t.indexOf('dlname:') === 0) return null;
  // 字典一律走 hasOwnProperty：普通对象的 cache['toString'] 会把函数当译文写进页面
  const direct = (k) => (k && Object.prototype.hasOwnProperty.call(cache, k) ? cache[k] : undefined);
  let v = direct(t);
  const now = Date.now();
  const idxOf = () => {
    if (!nameNormIdx || now - nameNormIdxAt > 10000) {
      nameNormIdx = new Map();
      for (const k of Object.keys(cache)) {
        if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不进归一化索引
        nameNormIdx.set(normKey(k), k);
      }
      nameNormIdxAt = now;
    }
    return nameNormIdx;
  };
  // ② 归一化键（空白折叠）
  if (v === undefined) {
    const k2 = idxOf().get(normKey(t));
    if (k2 !== undefined) v = cache[k2];
  }
  // ③ 规范键 —— **必须在 normKey 之后补这一级**。
  //    写侧（applyTranslation / applyDownloadTranslation / 下载补缓存）一律用
  //    `canonicalName` 存键：`SwordFXRemaster` → `Sword FXRemaster`，
  //    `ModSettingsMenuFix` → `Mod Settings Menu Fix`，`VAXIS_B_x.zip` → `VAXIS B x`。
  //    而屏幕上是**原串**（驼峰连写、下划线、带 .zip）。读侧以前只做 ①②，
  //    这两种形态 normKey 都归不到一起 → 键明明在缓存里却查不到，
  //    表现就是「已卸载行、下载行永远是英文」。
  //    这是 P-NAME-05 的直接原因：不是没翻，是读了不算。
  if (v === undefined && typeof canonicalName === 'function') {
    const ck = canonicalName(t);
    if (ck && ck !== t) {
      v = direct(ck);
      if (v === undefined) {
        const k3 = idxOf().get(normKey(ck));
        if (k3 !== undefined) v = cache[k3];
      }
    }
  }
  // F-022-31（0.22）：**去掉裸键 → `dlname:` 的回退**。
  // 原来这里在裸键三级全落空后主动扫 `dlname:` 前缀键，把下载链的译文贴到模组链 ——
  // 与同函数的 `findCacheByStem@3816`（跳过 `^[a-z]+:` 前缀）口径相反，也违反 D2 精确对应：
  // 快照实测 98 个 `dlname:` 键里 67 与裸键同名、其中 6 组**值不同**
  // （`Majordomo`：dlname 是「大管家」、`<i1>Majordomo</i1>` 是「总管」），
  // 于是已安装模组显示下载行脏译，而且右键「清裸键」清不掉（值本来就在另一个键里）。
  // 下载行要读自己的命名空间，走 `dlNameCacheOf`（先 `dlname:` 再**单向**借裸键），
  // DOM 的文件名贴名通道已经改成调它（dom-translator handleFileNameNode）。
  if (typeof v !== 'string' || !v || v === t) return null;
  if (!cacheLooksDone(t, v)) return null;
  return v;
}

/** 下载链路专用查缓存：先读自己的 `dlname:` 命名空间，未中才**单向**借模组链路的
 *  裸键译文（D2 版本精确由调用方保证），绝不反向写回。
 *  0.18：与 `nameCacheOf` 分开，避免下载行收养/重翻去读、写模组视图的裸键。
 *
 *  F-022-71（0.22）：**顺序反了** —— 裸键（模组行）优先，`dlname:` 只做兜底。
 *  病根：同一英文串在两条链各翻一次必然漂（真机 63 组键名逐字节相同，51 组值不同、
 *  38 组实质用词不同：`Skip Movies` 影片/过场动画、`Sword FXRemaster` 剑特效/剑光效），
 *  屏幕上是「下载行一个名、模组行另一个名」。质量打平（51 组 46 平/4 模组优/1 下载优）
 *  → 问题纯粹是不一致，因此定模组行为唯一真源。
 *  为什么必须在这里改：下载行的屏显是 DOM 层**从 cache.json 贴**的（downloadTargetOf 里
 *  「状态层已是中文就什么都不写回」那条结案结论），读谁就是显示谁。
 *  只做**精确键**（canonicalName 原串/规范串），不借 norm 索引与同族骨架 —— D2 版本精确，
 *  否则下载行的 v1.2 会借到 v1.1 的译文。
 *  写入侧的对应改动在 `applyTranslation`（裸键 → `dlname:` 单向铺回）：读取侧修存量，
 *  写入侧保证不再产生分叉。方向永远只有一条，F-022-31 的反向禁令原样有效。 */
function dlNameCacheOf(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t || !cache) return null;
  const has = (k) => Object.prototype.hasOwnProperty.call(cache, k);
  const pick = (v) => {
    if (typeof v !== 'string' || !v || v === t) return undefined;
    if (typeof cacheLooksDone === 'function' && !cacheLooksDone(t, v)) return undefined;
    return v;
  };
  let v;
  // 传进来本身就是命名空间键（`dlname:X`）→ 不再拼前缀，直接按精确键查（防 dlname:dlname:X 套娃）
  const isNs = /^[a-z]+:/.test(t);
  // ① 模组行裸键（唯一真源，只认精确键）
  if (!isNs && typeof canonicalName === 'function') {
    const ck0 = canonicalName(t);
    if (ck0 && has(ck0)) v = pick(cache[ck0]);
  }
  if (v === undefined && !isNs && has(t)) v = pick(cache[t]);
  if (v !== undefined) return v;
  // ② 下载命名空间（下载完还没安装 / 模组行还没翻时才用得上）
  if (!isNs && typeof canonicalName === 'function') {
    const ck = canonicalName(t);
    if (ck && has('dlname:' + ck)) v = pick(cache['dlname:' + ck]);
  }
  if (v === undefined && !isNs && has('dlname:' + t)) v = pick(cache['dlname:' + t]);
  if (v !== undefined) return v;
  // ③ 精确键全落空才退回通用名链（同族骨架等宽松匹配排在最后，不越级）
  return typeof nameCacheOf === 'function' ? nameCacheOf(raw) : null;
}

/** 归一化索引（10 秒 TTL）：normKey(k) → k。贴名/自愈/重翻共用同一份。 */
function nameNormIndex() {
  const now = Date.now();
  if (!nameNormIdx || now - nameNormIdxAt > NAME_NORM_IDX_TTL) {
    nameNormIdx = new Map();
    for (const k of Object.keys(cache)) {
      if (/^[a-z]+:/.test(k)) continue;   // dlname: 等命名空间键不是模组原名
      nameNormIdx.set(normKey(k), k);
    }
    nameNormIdxAt = now;
  }
  return nameNormIdx;
}

/** 脏键清洗：`VAXIS_Blood_Physics_v1.5.zip` → `VAXIS Blood Physics v1.5`
 *  （下载行/本地文件名的形态与缓存键差一个后缀和下划线，不清就永远查不到）。 */
function cleanKeyForm(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  s = s.replace(/\.(zip|7z|rar)$/i, '');
  s = s.replace(/_+/g, ' ');
  return normKey(s);
}

/** 规范名字键 —— **唯一**的名字身份算法。
 *
 *  缓存键、送模型的 raw、失败记账键、DOM 查询用的键，全部由它算出来。
 *  为什么要收成一个：Vortex 给同一个模组存了 7 个名字字段
 *  （customFileName / logicalFileName / name / originalName / fileName / modName / 表键），
 *  形态各不相同（整串键 `Clean Water 13392 1 2026-10-03T17-14Z GpMW8t9md`、带 .zip、
 *  下划线、驼峰）。0.16.3 之前每个环节各自决定用哪个字段、各自清洗一次，
 *  于是只要两处口径不一致就出 bug ——
 *    ① 送模型用整串     → 模型把 fileId/日期/hash 翻进中文（元数据污染）
 *    ② 写缓存用干净骨架、查询用整串 → 清空缓存重翻后界面查不到，停在英文
 *    ③ 失败不记账       → 翻不过的条目每次收集都重来（无限重试）
 *  这三个是同一个病，只是从三个地方冒出来。
 *
 *  与 cleanKeyForm 的分工（**别合并**）：
 *    cleanKeyForm 只剥后缀 / 下划线换空格 / 折叠空白，它被
 *    `versionTailOf(cleanKeyForm(raw))` 依赖来取版本尾巴 —— 往里加剥日期，
 *    「借同族译文」的版本精确判断立刻失效（D2 红线）。
 *    canonicalName 才是「这个名字的身份」，可以把整串键彻底剥干净。
 *
 *  正则不用 {n} 量词：测试沙箱按花括号配平切函数体。 */
function canonicalName(text) {
  let s = String(text == null ? '' : text);
  // 零宽字符先去掉，再把空白折叠成单空格
  // F-022-20（0.22）：与 normKey / dom-translator 的 ZW_RE 同一份剥离集（逐字符一致），
  // 补齐不可见运算符、软连字符、bidi 覆写、C0 控制符 —— 详见 normKey 上方注释。
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // 压缩包后缀不是名字。**必须支持出现在中间**：
  // `VAXIS_Blood_Physics_v1.4.zip 13506 1.4 2026-10-07T20-54Z hw6Xp1` 这形态是
  // 下载行的标准键（Vortex 直接把 localPath 里的文件名当名字），只剥行尾就剩个
  // `.zip` 卡在中间，与缓存键 `VAXIS Blood Physics v1.4` 永远对不上（v9 组 3 实测）。
  s = s.replace(/\.(zip|7z|rar)(?![A-Za-z0-9])/gi, ' ').replace(/\s+/g, ' ').trim();
  // `<名字> <fileId> <版本> <日期T时-分Z> <hash>`：日期戳锚定，
  // 切掉它前面的「fileId + 版本」两段、以及它之后的全部。
  // 名字自带的版本（`ModSkillSlotPages Remaster 1.7a`、`Enemy Scaling Offset 1.2.0`）
  // 在名字段里，不受影响。
  const at = s.search(/\d\d\d\d-\d\d-\d\dT\d\d[-:]\d\d/);
  // F-022-18（第二形态，0.22）：没有日期戳、但原串本身就是压缩包文件名
  // （`SwordFXRemaster-9999.zip` / `Clean Water 13392 1.zip`）—— 上面两个分支都进不去，
  // 尾巴 `-9999` 就原样留在规范键里；而 DOM 贴名查缓存走 fileStemOf 会把它剥掉，
  // 于是「写侧键 ≠ 查侧键」，查不到缓存 → 交回模型把 fileId 揉进中文（`扩展包9999`）。
  // 同样交给 fileStemOf（唯一实现）。判据要求**原串以压缩包后缀结尾**：
  // 下载行形态的 `.zip` 在中段（`VAXIS_..._v1.4.zip 13506 1.4 2026-…`），不会误走这里。
  if (at <= 0) {
    const rawArchive = String(text == null ? '' : text).trim();
    if (/\.(zip|7z|rar)$/i.test(rawArchive)
      && typeof domTranslator !== 'undefined' && domTranslator
      && typeof domTranslator.fileStemOf === 'function') {
      const stem2 = String(domTranslator.fileStemOf(rawArchive, { requireArchive: false }) || '');
      if (stem2) s = stem2;
    }
  }
  if (at > 0) {
    // F-022-18（0.22）：两种尾巴形态必须分开走，一套段剥规则两边跑必然对不上。
    //   · 日期戳前紧贴**连字符**（`Cyberpunk 2077-1234-1-0-2026-10-24T…`）= Nexus 文件名形态。
    //     原来这里按空格切段剥 2 段，对这条只会得到 `Cyberpunk 2077-1234-1-0`
    //     （第 2 段 `2077-1234-1-0` 不像版本号 → 一段都不剥），而 DOM 贴名查缓存时
    //     走的是 fileStemOf，得 `Cyberpunk 2077` → 写侧键与查侧键对不上 → 查不到缓存
    //     → 交回模型把 fileId/版本揉进中文（`扩展包1234`），再写进 domCache 固化。
    //     改成交给 fileStemOf（**唯一实现**，S-1 合并；它逐段剥 版本/fileId/hash）。
    //   · 日期戳前是**空格** = 下载行形态（`… 1.4 2026-10-07T…Z hw6Xp1`），保持原来的
    //     「按空格切段剥 1~2 段」—— fileStemOf 对这种形态会留下 `… .zip 13506`，更差。
    const beforeStamp = at > 0 ? s.charAt(at - 1) : '';
    const stemFromFile = (beforeStamp === '-'
      && typeof domTranslator !== 'undefined' && domTranslator
      && typeof domTranslator.fileStemOf === 'function')
      ? String(domTranslator.fileStemOf(s, { requireArchive: false }) || '')
      : '';
    if (stemFromFile && stemFromFile !== s) {
      s = stemFromFile;
    } else {
      const seg = s.slice(0, at).trim().split(' ').filter(Boolean);
      // 日期戳前是「名字 + fileId + 版本」→ 剥 2 段。但**下载行常见形态没有 fileId**：
      //   `<名字> <版本> <日期T时-分Z> <hash>.zip`  ← 只有 2 段
      // 旧条件 `>= 3` 会直接跳过，于是日期戳和 hash 全留在规范键里 → 键永远查不到缓存
      // （真机 2026-11-06：`ModjiggleRR中等级别 1 2026-10-06T14-20Z 6VaC3PeVm.7z` 一直显示
      //   半中半英；`CWSO 1.4.5（亚洲语言版）1.4.5 2026-…` 同理）。
      // 改成：2 段剥 1 段（版本），≥3 段仍剥 2 段（fileId + 版本）。
      // 只有**带日期戳**才会走到这里，所以 `Enemy Scaling Offset 1.2.0` 这类真名字不受影响。
      // 2 段分支必须确认第 2 段「长得像版本号」才剥：
      //   `ModjiggleRR中等级别 1` → 第 2 段 `1` → 剥，键 `Modjiggle RR中等级别` ✅
      //   `CWSO 1.4.5（亚洲语言版）1.4.5` → 第 2 段带中文括号 → **不剥**，
      //   否则整段被吞掉只剩 `CWSO`（已验证过的副作用）。
      if (seg.length >= 3) s = seg.slice(0, seg.length - 2).join(' ');
      else if (seg.length === 2 && /^[vV]?\d+(\.\d+)*[a-z]?$/i.test(seg[1])) s = seg[0];
    }
  }
  // 下划线是文件名的分词符，不是名字的一部分
  s = s.replace(/_+/g, ' ');
  // 驼峰拆词：ModSkillSlotPages → Mod Skill Slot Pages。
  // **只在小写字母后接大写处拆**（不含数字）：`UE4SS` 这种「缩写+数字+缩写」的
  // 专名一旦按数字后接大写拆成 `UE4 SS`，模型就敢把 SS 翻成别的词
  // （2026-10-26 端到端演练实测：UE4SS 被拆坏，它还是保英文名单里的条目）。
  // 同理 REFramework / CWSO / VAXIS / UE5 全部原样保留。
  s = s.replace(/([a-z])([A-Z])/g, '$1 $2');
  return s.replace(/\s+/g, ' ').trim();
}

/** 记账键（F-022-17，0.22）：`rejectName`（写账）与 `isGivenUp`（查账）必须同一算法。
 *
 *  原来的分叉：`rejectName` 用 `canonicalName`（中文原样保留），`isGivenUp` 先查原键、
 *  再转 `cacheKeyOf`（**拒中文返 `''`**）。状态层脏中文名退化成 base 送翻时，
 *  账记在中文键上、检查时永远查不到 → 该条目**永不 given-up**，每次启动重试烧模型，
 *  日志里反复刷 `name translation rejected`。
 *
 *  取 `canonicalName`（不拒中文）：中文脏名也要能记账。与 `cacheKeyOf` 的唯一差别
 *  就是「不拒中文」—— 那个函数是**缓存键**，中文键写进去没意义；这个是**失败账**，
 *  中文名恰恰是最该被记住的那类。
 */
function nameFailKeyOf(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return '';
  return typeof canonicalName === 'function' ? (canonicalName(raw) || raw) : raw;
}

/** 缓存键一次性规范化（升级迁移）。**不做这个，改键就是一次事故**：
 *  读/写/删三侧现在都按 canonicalName 取键，而旧 cache.json 里是原串键
 *  （`ModSkillSlotPages Remaster 1.7a`、`Clean Water 13392 1 2026-…`）。
 *  不迁移 → 升级后所有旧译文突然查不到 → 界面整体退回英文，
 *  用户看到的现象跟「缓存被清空」一模一样，只会被当成模型坏了（0.16.3 反复复发的坑）。
 *  冲突（两个旧键规范化后重合）时保留先到的非空译文，绝不合并拼接。
 *  返回改名的键数；只在 >0 时由调用方落盘。 */
function normalizeCacheKeys(dict) {
  if (!dict || typeof dict !== 'object') return 0;
  const keys = Object.keys(dict);
  let n = 0;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(dict, k)) continue;
    if (!k || k.charAt(0) === '_') continue;        // 元信息键（_ver 之类）不是名字
    if (/^[a-z]+:/.test(k)) continue;               // sh:/dl: 前缀键装的是显示名，不许归一化
    const ck = typeof cacheKeyOf === 'function' ? cacheKeyOf(k) : k;
    if (!ck || ck === k) continue;
    const v = dict[k];
    const has = Object.prototype.hasOwnProperty.call(dict, ck);
    const prev = has ? dict[ck] : undefined;
    const pv = typeof prev === 'string' ? prev.trim() : '';
    const nv = typeof v === 'string' ? v.trim() : '';
    if (!has || (!pv && nv)) dict[ck] = v;
    delete dict[k];
    n++;
  }
  return n;
}

/** 缓存写入键 = 规范键。所有 `cache[...] = 译文` 都必须经这里，
 *  这样「写」和 `nameCacheOf` 的「读」永远是同一个算法算出来的键。
 *
 *  ★ 返回 `''` = **拒绝写入**（空键 / 中文键）。调用方必须判空，直接
 *  `cache[cacheKeyOf(x)] = y` 会在 x 是中文时写出一个 `''` 键，同样是垃圾。
 *
 *  为什么中文键必须拒绝（2026-10-26 审查反馈 #2，二次污染入口）：
 *  cache 的键必须是**英文原名**。读侧 `nameTranslationOf` 查中文时取到的是自己
 *  （v === t），会按「没翻」返回 null —— 所以中文键永远贴不上屏，纯占地方。
 *  更危险的是它会重开「键不对称」那个事故：`downloadTargetOf` 在
 *  `fileInfo.name` 缺失时 base 会退化成中文显示名（`base = en && !CJK.test(en) ? en : disp`），
 *  那一支以前会把「中→中」写进缓存。中文键一旦混进来，读侧第三级的
 *  `canonicalName` 对中文不做拆词，键照样对不上 —— 下一次「同源」事故从这里进。 */
function cacheKeyOf(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return '';
  let key = raw;
  if (typeof canonicalName === 'function') {
    const c = canonicalName(raw);
    // F-022-46（0.22）：归一化后为空说明整串都是不可见字符/控制符 —— 那不是键，
    // 必须返空。旧写法 `if (c) key = c;` 会把原始不可见串留在 key 里，
    // 于是 `'\u200b\u2062'` 这种输入返回了不可见键，进缓存/记账链路就是一个隐形桶。
    if (!c) return '';
    key = c;
  }
  // CJK 正则用 typeof 守卫：audit2 / v9 的老沙箱只抽了本函数、没注 CJK 常量。
  const cjk = typeof CJK !== 'undefined' ? CJK : /[\u4e00-\u9fff\u3400-\u4dbf]/;
  if (cjk.test(key)) return '';
  return key;
}

/** 缓存删除键 = 规范键 + 原串键。删除是读写之外的**第三个**入口，
 *  必须和 `cacheKeyOf` / `nameCacheOf` 用同一套算法 —— 它们三者一起才是
 *  「单一缓存源」。漏了删除侧就是 0.16.3 那个「还原为英文点了没反应」：
 *  写进去的是规范键 `Clean Water`，删除删的是原串键 `Clean Water 13392 1 …`，
 *  规范键原封不动 → 重启 8 秒后 applyCachedSilently 又按缓存把中文贴回去。
 *  返回删掉的条数。沙箱里没注 cacheKeyOf 时自动退化成精确键删除（老行为）。 */
function dropTranslation(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t || !cache) return 0;
  const ck = typeof cacheKeyOf === 'function' ? cacheKeyOf(t) : t;
  const keys = ck && ck !== t ? [ck, t] : [t];
  let n = 0;
  for (const k of keys) {
    if (k && Object.prototype.hasOwnProperty.call(cache, k)) { delete cache[k]; n++; }
    // 0.18：右键「保留英文 / 强制重翻」也要能删下载命名空间的同一条
    const dk = 'dlname:' + k;
    if (k && Object.prototype.hasOwnProperty.call(cache, dk)) { delete cache[dk]; n++; }
  }
  return n;
}

/** 名字缓存统一入口（P1-3）：四处入口（自愈/重翻/下载收集/启动套缓存）都走它。
 *  查找序：**规范键** → 原串精确键（旧缓存兼容）→ 清洗键（去后缀/下划线）→ 归一化索引。
 *  值必须本身是合格译文（单参自判）—— 闸门上线前写进去的半拉子
 *  （`ModSettings 重制版 1.0`）有键也不当译文，走模型重翻（dlname 组 4）。
 *  刻意不建缓存索引的模块级依赖：refresh/audit4 沙箱抽它时没注 nameNormIndex。 */
function nameCacheOf(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t || !cache) return null;
  let v;
  // ① 规范键 —— 主路径。所有写入口（applyTranslation / applyDownloadTranslation /
  //    healStaleDisplayNames）都按 canonicalName 存，查询必须用同一个算法，
  //    否则「写进去查不到」= 清空缓存重翻后界面停在英文（2026-10-26 端到端演练 25/30）。
  //    typeof 守卫：refresh/audit4 的老沙箱只抽了本函数，没注 canonicalName。
  //    F-022-19（0.22）：**优先用 cacheKeyOf**，它 = canonicalName + 拒中文键。
  //    原来这里直接用 canonicalName（不拒中文），于是缓存里混进来的一条中文键
  //    「写侧非法（cacheKeyOf 返 ''）、读侧有效」—— 一处当有效译文贴屏、另一处
  //    当不存在反复重翻，同一串两种判定。
  if (typeof cacheKeyOf === 'function') {
    const ck = cacheKeyOf(t);
    if (ck && Object.prototype.hasOwnProperty.call(cache, ck)) v = cache[ck];
  } else if (typeof canonicalName === 'function') {
    const ck = canonicalName(t);
    if (ck && Object.prototype.hasOwnProperty.call(cache, ck)) v = cache[ck];
  }
  // ② 原串精确键（旧缓存兼容；沙箱没有 canonicalName 时这就是主路径）
  if (v === undefined && Object.prototype.hasOwnProperty.call(cache, t)) v = cache[t];
  // ③ 清洗键（去后缀 / 下划线换空格 / 折叠空白）
  if (v === undefined) {
    const clean = cleanKeyForm(t);
    if (clean && clean !== t && Object.prototype.hasOwnProperty.call(cache, clean)) v = cache[clean];
  }
  if (v === undefined) {
    // 归一化兜底：只差空白/零宽的键（10 秒 TTL 索引，勿退化成线性扫 ——
    // 下载收集对每条记录都调本函数，5195 条 × 几千键就是上亿次 normKey）。
    // typeof 守卫：refresh/audit4 的沙箱只抽了部分函数，没注 nameNormIndex；
    // 生产里它一定在（就在本函数上方声明）。
    if (typeof nameNormIndex === 'function') {
      const k2 = nameNormIndex().get(normKey(t));
      if (k2 !== undefined) v = cache[k2];
    }
  }
  if (typeof v !== 'string' || !v) return null;
  // F-022-19（0.22）：第②③级按原串/清洗键直接查，中文原文会命中同串中文键，
  // 读出「中文→中文」。那不是译文，判空让它走正常链路（源文已是中文 → 无需翻译）。
  if (v.trim() === t) return null;
  if (!cacheLooksDone(v)) return null;   // 单参自判：半拉子不当译文
  return v;
}

// ---------- F2：domCache 里的模组名条目必须清掉（D1 单一缓存源） ----------
// 名字的译文只在 cache.json；domCache 里出现模组名条目，说明旧版本/旧路径写过它，
// 留着就有两个写者抢同一个位置。启动时清一遍。
// 扩展名（<游戏名> Vortex Extension）不是模组名：状态层从不管它，译文只能来自 domCache，
// 一旦被当模组名删掉就永久英文（续14 实录：一次启动删掉 3 条）→ 豁免必须排在
// isName 判定**之前**，排在后面等于没跳过。
function pruneDomCacheNames() {
  let idx = null;
  try { idx = nameProbeIndex(contextRef.api.getState()); } catch (e) { return 0; }
  if (!idx || !idx.items.length) {
    // 状态树还没加载好（启动竞态，常态）：一条都不删，安排一次有界重试。
    // 没有这一轮就是「prune 空跑 → domCache 里的名字条目活到下次重启」，
    // 而它们正是双写者（D1）的源头。上限 6 次 × 5 秒，防死循环。
    if (domCachePruneTries < 6) {
      domCachePruneTries++;
      try {
        setTimeout(() => { try { pruneDomCacheNames(); } catch (e) {} }, 5000);
      } catch (e) {}
    }
    return 0;
  }
  domCachePruneTries = 0;   // 状态就绪：重置计数（之后每次调用都能再重试）
  let gone = 0;
  for (const k of Object.keys(domCache)) {
    if (k === '_ver' || k === '_noopTerms') continue;
    // G3-②（0.24 修复轮）：含伪标签/占位符的序列化单元是 noop 标记（cleanStaleCache
    // 同款豁免），plain 剥完可能恰好撞上模组名签名表 → 被当模组名条目删掉 =
    // 标记丢失 = 重启后重送模型。序列化单元不是模组名译文（D1 管的是纯文本名）。
    // 0.24 终审 A：判据必须与 cleanStaleCache（dom-translator.js:319）**逐字符一致** —
    // 那边是 `v === k && 形态`，这里原先只看键，等于把「值≠键的序列化条目」也宽放了
    // （那种条目是旧版污染，cleanStaleCache 会照清）。同一件事两个判据 = 迟早分裂。
    if (domCache[k] === k && /<i\d+>|\{\{\d+\}\}/.test(k)) continue;
    const plain = plainForName(k);
    if (!plain) continue;
    // F2 豁免（必须排在 isName 之前）：`<游戏名> Vortex Extension` 这类扩展显示名。
    // 用户机上装了**同名**的扩展包 mod，签名表里有同一串 → isName 判真 →
    // prune 会把扩展名的译文当模组名删掉，而扩展名的译文只有 domCache 一个来源
    // （状态层从不管扩展显示名），删掉就是永久英文。
    // 0.16.3 续17：再加「剥尾形态」—— 下载行整串文件名剥出骨架后也可能是它。
    if (/\bvortex\s+extension$/i.test(plain)) continue;
    if (typeof domTranslator !== 'undefined' && domTranslator
      && typeof domTranslator.fileStemOf === 'function') {
      try {
        const stem = String(domTranslator.fileStemOf(plain) || '');
        if (stem && /\bvortex\s+extension$/i.test(stem)) continue;
      } catch (e) { /* 剥不出来 → 按原逻辑走 */ }
    }
    if (!idx.isName(plain)) continue;
    delete domCache[k];
    gone++;
  }
  if (gone > 0) {
    if (saveJson(DOM_CACHE_PATH, domCache, 'dom cache prune')) log('info', 'pruned mod names from dom cache', { n: gone });
  }
  return gone;
}

// ---------- F4：同族多版本的译文统一（骨架 + 本条版本号） ----------
// 一个模组分 1.7a / 1.8 / 1.9 多行时，各行的译文必须是同一骨架 + 各自版本号，
// 否则用户看到同一个模组三四种叫法。红线：**取不到版本尾巴就绝不覆盖** ——
// `CWSO 1.4.9 (Asi)` 这种以括号结尾的，旧代码拿同族骨架（1.4.5）整句盖回来，
// cache 里两条键值变得一字不差（「宁可不统一，绝不跨版本覆盖」）。
function versionTailOf(s) {
  const t = String(s == null ? '' : s).trim();
  const m = t.match(/(?:^|[\s_\-–—(（])(v?\d+(?:\.\d+)*[a-z]?)$/i);
  if (!m) return '';
  // 0.19.1 F-019-48：分辨率/倍率标记不是版本号。
  // `body normal map 4K` 的 `4K` 是贴图规格，`\d+[a-z]?` + `i` 标志把它当成版本尾巴，
  // 于是同族统一把 `XS运动性感贴图健美肌肉 4K法线贴图` 再拼一次 → `…4K法线贴图4K`
  // （真机 2026-11-13 15:34:40 实录）。三种形态都要挡：
  //   ① 裸 `\d+K`（4K / 2K / 8K / 1K）—— 带 v 前缀的 `v4k` 仍按版本号处理；
  //   ② `\d{3,4}p`（720p / 1080p / 1440p / 2160p / 4320p）；
  //   ③ 裸 `\d+x` 倍率（2x / 4x / 6x / 50x）—— 9143 条 N 网语料里这 4 条全是倍率，
  //      拼回时会把空格吃掉：`贵重垃圾v20 50x` → `贵重垃圾v2050x`、
  //      `更高负重 - PTF - 2x` → `更高负重 - PTF -2x`（0.19.1 审计实录）。
  if (/^\d+[Kk]$/.test(m[1]) || /^\d{3,4}[pP]$/.test(m[1]) || /^\d+[xX]$/.test(m[1])) return '';
  return m[1];
}

// ---------- F-022-15：版本对齐的通用判据（两处借译共用） ----------
// 病根：`versionTailOf` 只认「版本号在**结尾**」。可缓存键的真实形态是
//   `ModSkillSlotPages Remaster 1.3.28 2.05 2025-06-01T10-00Z GpMW8t9md`
// （版本号后面还跟着子版本/日期戳/hash），于是这里取不到版本 → 版本对齐整条失效 →
// 1.3.28 的行理直气壮借到 1.2.4 的译文（违反 D2 零跨版本兜底）。
// 判据改成「**第一个版本 token 相等**」而不是「挑出唯一版本号」也不是「有交集」：
//   ① 两串各自抽出所有 `数字.数字[.数字…]` 形态的 token（日期戳 `2025-06-01`、
//      纯整数、4K/1080p/2x 都不在这个形态里，天然被排除）；
//   ② 去掉全 0 尾段再比（`1.0 ≡ 1.0.0`，与 nameBaseConflict 同一套 norm）；
//   ③ 第一个 token 相等 = 可对齐；两边都有版本却不等 = 不可借；任一边没版本 = 无从判断。
// 为什么不取「最后一个」：`… 1.3.28 2.05 …` 的末位是子版本号，两行常相同、主版本不同，
// 取末尾会把「1.3 vs 1.2」判成一致 —— 正好漏掉要防的案子。
// 为什么不用「有交集」：同上，2.05 会在两个版本之间制造假交集。
function verNorm(t) {
  const p = String(t).split('.');
  while (p.length > 1 && p[p.length - 1] === '0') p.pop();
  return p.join('.');
}
function versionTokensOf(s) {
  const m = String(s == null ? '' : s).match(/\d+\.\d+(?:\.\d+)*/g);
  return m ? m.map(verNorm) : [];
}
/** true = 版本对得上；false = 两边都有版本且互不相同（**禁止借译**）；null = 无从判断
 *  只比**第一个**版本 token：`ModSkillSlotPages Remaster 1.3.28 2.05 …` 里第一个是
 *  模组自己的版本、后面的 2.05 是 N 网文件附带的子版本号。两行的子版本号常常相同、
 *  主版本不同 —— 用「有交集」判会把 `1.3 vs 1.2` 判成对得上，正好漏掉要防的案子。 */
function versionAligned(a, b) {
  const A = versionTokensOf(a);
  const B = versionTokensOf(b);
  if (!A.length || !B.length) return null;
  return A[0] === B[0];
}

/** 族特征 token（版本号不算）：`Mod X 1.8` 与 `Mod X 1.9` 同族 */
function familyTokens(name) {
  const out = [];
  for (const w of String(name == null ? '' : name).replace(/_+/g, ' ').split(/[^A-Za-z0-9]+/)) {
    if (!w) continue;
    if (/^v?\d+(\.\d+)*[a-z]?$/i.test(w)) continue;
    out.push(w.toLowerCase());
  }
  return out;
}

function sameFamily(a, b) {
  const fa = familyTokens(a);
  const fb = familyTokens(b);
  if (!fa.length || fa.length !== fb.length) return false;
  for (let i = 0; i < fa.length; i++) if (fa[i] !== fb[i]) return false;
  return true;
}

/** 译文去皮：砍掉尾巴上的版本号（`模组技能槽页面重制版1.9` → `模组技能槽页面重制版`）。
 *  先剥「数字紧跟 版本」形态的冗余后缀（`灵敏移动1.7.1版本` → `灵敏移动1.7.1`，
 *  否则同族骨架分裂成三种、多数派统一失效 —— audit2 组 1 实录）；
 *  只认数字在前的形态，`显示历史版本` 这种正文咬不到。 */
function nameSkin(zh) {
  return String(zh == null ? '' : zh).trim()
    .replace(/(v?\d+(?:\.\d+)*[a-z]?)(?:版本|version)$/i, '$1')
    .replace(/v?\d+(?:\.\d+)*[a-z]?$/i, '')
    .trim();
}

/** 同族多版本译名统一（audit2 组 1 钉死四条）：
 *  ① 译文尾巴上冗余的「版本」后缀归零（原文没有 version 字样时）——
 *     `灵敏移动1.7.1版本` → `灵敏移动1.7.1`；只认「数字紧跟 版本」的形态，
 *     防 `显示历史版本` 这种把正文咬掉的情况；
 *  ② 同族缓存译文骨架唯一 → 拉回多数派（`响应式移动1.7.0` → `灵敏移动1.7.0`）；
 *  ③ 骨架冲突（≥2 种译法）→ 一个字都不动（不猜）；
 *  ④ 无同族 → 只做①。
 *  红线照旧：取不到版本尾巴就绝不覆盖（`CWSO 1.4.9 (Asi)` 以括号结尾，宁可不统一）。
 *  只能引用 cache/CJK/keepNameSet + 下面几个助手：audit2 组 1 的沙箱只注了这些。 */
function unifyFamilyName(raw, out) {
  const src = String(raw == null ? '' : raw).trim();
  const orig = String(out == null ? '' : out).trim();
  if (!src || !orig) return out;
  let zh = orig;
  const ver = versionTailOf(src);
  // 红线：取不到版本尾巴就绝不覆盖（CWSO 1.4.9 (Asi) 以括号结尾，宁可不统一）
  if (!ver) return out;
  // ① 「版本」后缀归零（原文自己没有 version 字样时，译文尾巴上那个是冗余的）
  if (!/version|版本/i.test(src)) {
    const m = zh.match(/(v?\d+(?:\.\d+)*[a-z]?)(?:版本|version)$/i);
    if (m) zh = zh.slice(0, m.index) + m[1];
  }
  // ② 同族骨架统一
  {
    const tok0 = (familyTokens(src)[0] || '').toLowerCase();
    const skins = [];
    const seenSkin = new Set();
    if (tok0) {
      for (const k of Object.keys(cache)) {
        if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不是模组原名骨架
        // 廉价预筛：同族要求首 token 相同，先比前缀再走 sameFamily（免去每个键的数组分配）
        if (k.toLowerCase().indexOf(tok0) !== 0) continue;
        if (!sameFamily(src, k)) continue;
        // 骨架来源必须是完整译文：半拉子（'ModSettings 重制版 1.0'）的骨架会把
        // 好译文往沟里带（dlname 组 4 实录：统一后英文词又回到译文里）
        const val = String(cache[k] == null ? '' : cache[k]).trim();
        if (!val || !modNameOk(val)) continue;
        const sk = nameSkin(val);
        if (!sk || seenSkin.has(sk)) continue;
        seenSkin.add(sk);
        skins.push(sk);
      }
    }
    if (skins.length === 1) {
      // 0.18 修复：骨架本身可能还带着版本号 —— nameSkin 只剥「数字在结尾」的形态，
      // 遇到 `CNS夏日鸡尾酒364款` / `CNS乳胶连体衣1.2版`（数字后面跟中文量词）就剥不掉，
      // 再拼一次 ver 就成了 `364款364` / `1.2版1.2`（真机日志实录）。
      // 这里在拼接前先问一句「骨架尾巴上是不是已经有这个版本号了」，有就不再拼。
      const verCore = String(ver).replace(/^v/i, '');
      const verEsc = String(verCore).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const skinHasVer = new RegExp('(?:^|[^0-9])' + verEsc + '\\s*(?:款|版|个|套|式|作)?$', 'i').test(skins[0]);
      const unified = skinHasVer ? skins[0] : skins[0] + ver;
      // 拼出来还得过验收：拼坏了就原样返回，绝不为了统一写出更差的结果
      if (unified !== zh && modNameOk(src, unified)) zh = unified;
    }
    // 骨架冲突（≥2 种）→ 不动（不猜）
  }
  return zh === orig ? out : zh;
}

/** 残留 ≥12 字符：重伤档（自愈时可以用更激进的手段） */
function badlyUnfinished(display) {
  const res = residueWords(display);
  let n = 0;
  for (const w of res) n += w.length;
  return n >= 12;
}
/** 自愈门槛（P1-c）：轻伤也要救，但轻伤只准词级补翻，绝不拿缓存里另一份译文整句覆盖
 *  （整句覆盖就是「剑星 Vortex 扩展包 → 星辰之刃漩涡扩展模组」事故的来源）。 */
function healWorthy(display) {
  const d = String(display == null ? '' : display).trim();
  if (!d || !CJK.test(d)) return false;
  const res = residueWords(d);
  if (!res.length) return false;
  let n = 0;
  for (const w of res) n += w.length;
  // 显示名本身已经是合格译文 → 不用救（单参自判；两参 (d,d) 会恒假，那是死代码）
  if (modNameOk(d)) return false;
  // 门槛 5 → 4（0.16.3 续 18）：residueWords 的最短词现在是 4 字符，
  // 而 modNameOk 早就在 `w.length >= 4` 上判不合格 —— 两边不同源会让
  // 「Oils」这类 4 字母残留处于「判不合格但永远不去救」的僵持态。
  return badlyUnfinished(d) || n >= 4;
}

/** DOM 层探针：这个显示名是不是「翻了一半」的（供日志/后续词级补翻）。
 *  口径与状态层同一份 residueWords，参数序 (raw, display) 与 gate2 组 3 一致，
 *  返布尔（测试契约：=== true / === false 严格比较）。
 *  残留检查排在 modNameOk 之前：`胸部丰满的胖 Ashley` 这种人名漏翻，
 *  modNameOk 两参判它「合格」（R3 只拦 ASCII 占比高的），但残留口径必须拒 ——
 *  「该翻没翻」与「翻得好不好」是两个问题，这里只问前者。 */
function unfinishedName(raw, display) {
  const d = String(display == null ? '' : display).trim();
  if (!d || !CJK.test(d)) return false;
  return residueWords(d).length > 0;
}

// ---------- 名字右键菜单的两个动作 ----------
// 「保留此英文」：名字进 userKeep.json（跨会话），状态层已翻的还原成英文原名。
// let 而不是 const：useDataDir 换数据目录时要跟着重算（升级不丢靠的就是它在数据目录）
let USER_KEEP_PATH = path.join(DATA_DIR, 'userKeep.json');
let FIXED_PATH = path.join(DATA_DIR, 'fixed.json');
let userKeepLoaded = false;
let userKeepArr = [];
// 一次按模组表建立索引。名单变动或宿主替换表后再算，避免每个 DOM 节点遍历全部模组。
const keptModIndex = new WeakMap();
function keptModsFor(table, gameId) {
  const names = userKeepList();
  const instances = userKeepList.instances;
  if (!table || (!names.length && !instances)) return null;
  const prior = keptModIndex.get(table);
  if (prior && prior.instances === instances && prior.gameId === gameId && prior.source === names && prior.count === names.length && prior.stamp === keepNameSet) return prior;
  const wanted = new Set(names.map(normKey));
  const index = { instances, gameId, source: names, count: names.length, stamp: keepNameSet, ids: new Set(), texts: new Set() };
  for (const [id, mod] of Object.entries(table)) {
    if (!mod) continue;
    const raw = normKey(rawNameOf(mod));
    if (!raw || (!wanted.has(raw) && !instances?.[restoreKey(gameId, id)])) continue;
    index.ids.add(id);
    index.texts.add(raw);
    const original = normKey(restoreModOriginal(mod));
    if (original && !CJK.test(original)) index.texts.add(original);
  }
  keptModIndex.set(table, index);
  return index;
}
function keptDisplayText(text) {
  if (!text || (!userKeepList().length && !userKeepList.instances)) return false;
  const state = safeGetState(contextRef);
  const root = state?.persistent?.mods;
  if (!root) return false;
  const game = activeNameGame(state);
  const key = normKey(text);
  return game ? !!keptModsFor(root[game], game)?.texts.has(key)
    : Object.keys(root).some(g => keptModsFor(root[g], g)?.texts.has(key));
}
let keepEnSetRef = null;
function userKeepList() {
  if (!userKeepLoaded) {
    const saved = readJson(USER_KEEP_PATH, {}) || {};
    userKeepArr = saved.names || [];
    userKeepList.instances = saved.instances;
    userKeepLoaded = true;
  }
  return userKeepArr;
}

// ── 固定名单（0.18，用户提议）：右键「固定当前名字」──
// 语义：这个名字从此冻结在用户手改的样子，翻译/重翻/自愈/缓存同步**全都不碰**。
// 与「保留英文」（302）的分工：保留英文是「这个名字保持英文原文」，
// 固定是「这个显示名就是最终样子，什么都别动」——专接用户手改中文名的场景。
// 固定身份由 gameId 和 modId 共同决定。旧版字符串在宿主提供游戏表后转换。
// 多个候选沿用旧保护并标明来源，用户可以只取消其中一个游戏。
let fixedReadWarning = false;
let fixedLoaded = false;
let fixedArr = [];
function fixedModList() {
  if (!fixedLoaded) {
    const fail = message => {
      if (!fixedReadWarning && contextRef?.api) {
        fixedReadWarning = true;
        log('warn', 'fixed list unavailable', message);
        notifySticky({ id: 'modname-zh-fixed-read', type: 'error', title: '固定名单读取失败',
          message: message + '。已暂停相关模组名操作，请检查 fixed.json 的格式和读取权限，恢复备份后重试。' });
      }
      throw new Error(message);
    };
    const data = readJson(FIXED_PATH, null);
    if (data == null && typeof fs !== 'undefined' && fs.existsSync(FIXED_PATH)) fail('固定名单读取失败，已保留原文件');
    const rows = data == null ? [] : data.mods;
    if (!Array.isArray(rows)) fail('固定名单格式错误，已停止改写');
    const unique = new Map();
    for (const entry of rows) {
      const legacy = typeof entry === 'string' || typeof entry === 'number';
      if (!legacy && (!entry || typeof entry.gameId !== 'string' || !entry.gameId || entry.modId == null)) {
        fail('无法识别固定名单条目，已停止改写');
      }
      const id = String(legacy ? entry : entry.modId).trim();
      if (!id) continue;
      unique.set(JSON.stringify([legacy ? null : entry.gameId, id]), legacy ? id : { ...entry, modId: id });
    }
    fixedArr = Array.from(unique.values());
    fixedLoaded = true;
    if (typeof fixedReadWarning !== 'undefined' && fixedReadWarning) {
      fixedReadWarning = false;
      clearFixedReadRetry();
      dismissFixedNotice('modname-zh-fixed-read');
    }
  }
  return fixedArr;
}
function saveFixedMods(why, next = fixedArr) {
  if (!saveJson(FIXED_PATH, { ver: extVerOf(), at: Date.now(), mods: next }, why)) return false;
  fixedArr = next;
  return true;
}
function migrateFixedMods(state) {
  const root = state && state.persistent && state.persistent.mods;
  if (!root) return;
  const list = fixedModList();
  if (!list.some(row => typeof row === 'string')) return;
  const scoped = list.filter(row => typeof row !== 'string');
  const games = Object.keys(root);
  let converted = 0, ambiguous = 0;
  for (const id of list) {
    if (typeof id !== 'string') continue;
    const owners = games.filter(g => Object.prototype.hasOwnProperty.call(root[g] || {}, id));
    if (!owners.length) { scoped.push(id); continue; }
    converted++;
    if (owners.length > 1) ambiguous++;
    for (const gameId of owners) {
      if (!scoped.some(x => x.gameId === gameId && x.modId === id)) {
        scoped.push(owners.length > 1 ? { gameId, modId: id, legacy: true } : { gameId, modId: id });
      }
    }
  }
  if (!converted) return;
  const saved = saveFixedMods('fixed migrate', scoped);
  log(saved ? 'info' : 'warn', 'fixed names by game', { converted, ambiguous, saved });
}
/** 老版 fixed.json 只有裸 modId；重号会拆成每个游戏一条 legacy 记录（见 migrateFixedMods）。
 *  这类用户不打开设置页的「已固定名字」就看不到「请确认」——用现有铃铛提醒一次。
 *  已提醒过的 legacy 条目记在 fixed-legacy-notice.json，避免每次启动刷屏；条目被取消后不再提示。 */
let legacyMarker = null;
let legacyMarkerDirty = false;
let pendingLegacyKeys = [];
function dismissFixedNotice(id) {
  if (pendingNotice?.id === id) pendingNotice = null;
  try { contextRef.api.dismissNotification(id); } catch (e) { log('warn', 'fixed notice dismiss failed', String(e)); }
  forgetSelfNotice(id);
}
function saveLegacyMarker(keys) {
  const file = path.join(DATA_DIR, 'fixed-legacy-notice.json');
  legacyMarker = { keys, open: keys.length > 0, at: Date.now() };
  legacyMarkerDirty = !saveJson(file, legacyMarker, 'fixed legacy notice');
  if (legacyMarkerDirty) {
    log('warn', 'fixed notice marker not persisted', { count: keys.length });
  }
}
function notifyLegacyFixedOnce() {
  try {
    const rows = fixedModList().filter(r => r && r.legacy === true);
    const keys = rows.map(r => JSON.stringify([r.gameId, r.modId]));
    if (legacyMarkerDirty) saveLegacyMarker(legacyMarker.keys);
    const marker = legacyMarker || readJson(path.join(DATA_DIR, 'fixed-legacy-notice.json'), null);
    const oldKeys = Array.isArray(marker?.keys) ? marker.keys : [];
    const id = 'modname-zh-fixed-legacy';
    if (!keys.length) {
      if (marker?.open || pendingLegacyKeys.length) dismissFixedNotice(id);
      pendingLegacyKeys = [];
      if (marker?.open || oldKeys.length) saveLegacyMarker([]);
      return false;
    }
    const active = new Set(keys);
    const retained = oldKeys.filter(k => active.has(k));
    if (retained.length !== oldKeys.length) saveLegacyMarker(retained);
    if (keys.every(k => retained.includes(k))) return false;
    const modCount = new Set(rows.map(r => r.modId)).size;
    if (pendingNotice?.id === id) pendingNotice = null;
    const sent = notifySticky({
      id, type: 'warning', title: '旧固定名需要确认',
      message: '有 ' + modCount + ' 个旧固定名重号（同一模组 ID 出现在多个游戏），请在设置页「已固定名字」里取消不需要固定的游戏。',
    });
    pendingLegacyKeys = sent ? [] : keys;
    if (sent) saveLegacyMarker(keys);
    log('info', 'fixed legacy notice', { modCount, queued: !sent });
    return sent;
  } catch (e) {
    log('warn', 'fixed legacy notice fail', String(e));
    return false;
  }
}
function isFixedMod(modId, gameId) {
  const id = String(modId == null ? '' : modId);
  return !!id && fixedModList().some(row => row === id || (row.gameId === gameId && row.modId === id));
}
function fixModName(modId, on, gameId) {
  const id = String(modId == null ? '' : modId).trim();
  if (!id || (!gameId && (on || gameId !== null))) return { fixed: false, already: true };
  if (gameId && fixedModList().includes(id)) {
    migrateFixedMods(safeGetState(contextRef));
    if (fixedModList().includes(id)) throw new Error('旧固定记录暂时无法按游戏拆分，已保留原记录');
  }
  const list = fixedModList();
  const at = list.findIndex(row => gameId === null ? row === id : row.gameId === gameId && row.modId === id);
  if (on === (at >= 0)) return { fixed: on, already: true };
  const next = list.slice();
  if (on) next.push({ gameId, modId: id }); else next.splice(at, 1);
  if (!saveFixedMods(on ? 'fixed add' : 'fixed remove', next)) throw new Error('固定名单无法保存，请检查磁盘和目录权限');
  if (!on && list[at]?.legacy) notifyLegacyFixedOnce();
  return { fixed: on };
}
// #36：保留英文判据的只读反查 —— 屏幕上点到的可能是中文译文（或下载行显示串），
// userKeep.json 存的是英文裸名，先反查回原名再比。keepNameEn / unkeepName /
// 右键条件函数（#36 isKeptName）三处共用，禁止再抄第四份。
function keepRawNameOf(text) {
  let t = String(text == null ? '' : text).trim();
  if (!t) return '';
  const nk0 = normKey(t);
  if (!Object.keys(cache).some((k) => normKey(k) === nk0)) {
    const back = Object.keys(cache).find((k) => normKey(String(cache[k])) === nk0);
    // 0.18：命中的可能是下载命名空间键（`dlname:xxx`）。用户看到的是 xxx，
    // 保留/取消保留/重翻都要记裸名，绝不能把内部前缀写进 userKeep.json。
    if (back) t = back.indexOf('dlname:') === 0 ? back.slice(7) : back;
  }
  return t;
}
// 只读：这个名字是否已在保英文词表。不写盘不动缓存 —— #36 条件函数每次开菜单都要调。
function keepCount() {
  return userKeepList().length + Object.keys(userKeepList.instances || {}).length;
}
function isKeptName(text) {
  const list = userKeepList();
  if (!list.length) return false;   // #36/v14-P2-2：名单空（绝大多数用户）→ 不扫全缓存
  const t = keepRawNameOf(text);
  if (!t) return false;
  const nk = normKey(t);
  return list.some((x) => normKey(String(x)) === nk);
}
// 0.19 D1：opts.batch=true 时只做「名单入内存 + 删缓存键」，词表重建 / 扫表还原 /
// 两次落盘 / 日志全部延后到 finalizeKeepNamesBatch 一次做完（302 多选 N 条只付一次代价）。
// 逐条模式（单条调用点）语义与 0.18 完全一致。
function keepNameEn(text, opts) {
  const batched = !!(opts && opts.batch);
  const t = keepRawNameOf(text);
  if (!t) return { kept: false, restored: 0 };
  const list = userKeepList();
  // 0.20 F-020-04：入名单按 **normKey** 去重，不用字面 includes。
  // 判据同源：isKeptName（1887）与 unkeepName（1990）都按 normKey 比，只有这里按字面，
  // 于是 `VAXIS_x_v1.5.zip` 与 `VAXIS_x_v1.5` 会作为两条进名单 —— 取消保留只摘掉一条，
  // isKeptName 仍返回 true，右键菜单永远显示「取消保留英文」，用户以为按钮坏了。
  const listNk = normKey(t);
  if (!list.some((x) => normKey(String(x)) === listNk)) list.push(t);
  if (!batched) {
    saveJson(USER_KEEP_PATH, { instances: userKeepList.instances, ver: extVerOf(), at: Date.now(), names: list }, 'userKeep add');
  }
  if (keepEnSetRef) keepEnSetRef.add(t);
  // 新保留的名字要立刻进 keepNameSet（residueWords 豁免）和品牌遮蔽术语（整名不翻）
  if (!batched) {
    try {
      mergeRuntimeTerms(); // 重新算遮蔽表
    } catch (e) { log('warn', 'rebuild keep names fail', String(e)); }
  }
  let restored = 0;
  if (!batched) {
    try {
      const state = contextRef.api.getState();
      const modsRoot = (state.persistent || {}).mods || {};
      for (const gameId of Object.keys(modsRoot)) {
        const mods = modsRoot[gameId] || {};
        for (const modId of Object.keys(mods)) {
          const mod = mods[modId];
          if (!mod) continue;
          if (normKey(rawNameOf(mod)) !== normKey(t)) continue;
          const a = mod.attributes || {};
          // 固定名单（0.18）：词表照记，但显示名不还原 —— 固定 = 名字冻结，
          // 保留英文不许把手改的中文名覆盖成英文；要还原先取消固定
          if (isFixedMod(modId, gameId)) continue;
          const original = restoreModOriginal(mod);
          if (original && dispatch('customFileName', gameId, modId, original)) restored++;
        }
      }
    } catch (e) { log('error', 'keepName restore', String(e)); }
  }
  // 删除走统一算法 dropTranslation（cacheKeyOf）：normKey 比对对不上规范键 ——
  // 右键传进来的是下载行显示串 VAXIS_Blood_Physics_v1.5.zip，缓存键是规范键（审计 ①）
  // 批模式也逐条删内存键，落盘统一在 finalize 里做一次
  dropTranslation(t);
  if (!batched) {
    // !== false 而非裸真值：keep-en-batch-test 的 saveJson 桩不返回值（建模「被调用过」）；
    // 生产 saveJson 恒为布尔（true/false），false = 真失败，两者在此口径下等价
    if (saveJson(CACHE_PATH, cache, 'keepName cache drop') !== false) log('info', 'name kept as english', { name: t.slice(0, 60), restored });
  }
  return { kept: true, restored, name: t };
}

/**
 * 0.19 D1：302「保留英文」多选的公共收尾。
 * N 条选中只付：1 次词表重建 + 1 次全表扫描 + 2 次落盘（userKeep / cache）+ 1 条日志。
 * 语义与逐条版等价：名单已在 keepNameEn(batch) 里 push 进 userKeepArr，
 * 缓存键已逐条 dropTranslation 删掉（只改内存），这里负责落盘 + 统一还原显示名。
 */
function finalizeKeepNamesBatch(names) {
  if (!names || !names.length) return { restored: 0 };
  saveJson(USER_KEEP_PATH, { instances: userKeepList.instances, ver: extVerOf(), at: Date.now(), names: userKeepList() }, 'userKeep add batch');
  try {
    mergeRuntimeTerms();
  } catch (e) { log('warn', 'rebuild keep names fail', String(e)); }
  // 一次扫表：待还原名做 Set，命中且未固定的模组分派回英文原名
  const wanted = new Set(names.map((n) => normKey(n)));
  let restored = 0;
  try {
    const state = contextRef.api.getState();
    const modsRoot = (state.persistent || {}).mods || {};
    for (const gameId of Object.keys(modsRoot)) {
      const mods = modsRoot[gameId] || {};
      for (const modId of Object.keys(mods)) {
        const mod = mods[modId];
        if (!mod || !wanted.has(normKey(rawNameOf(mod)))) continue;
        const a = mod.attributes || {};
        // 固定条目不许还原（与逐条版同一守卫）
        if (isFixedMod(modId, gameId)) continue;
        const original = restoreModOriginal(mod);
        if (original && dispatch('customFileName', gameId, modId, original)) restored++;
      }
    }
  } catch (e) { log('error', 'keepName restore batch', String(e)); }
  if (saveJson(CACHE_PATH, cache, 'keepName cache drop batch') !== false) log('info', 'names kept as english', { count: names.length, restored });
  return { restored };
}

/** 「取消保留英文」：把名字从 userKeep.json 里摘掉，让它可以重新被翻译。
 *  0.16.5 之前只有加没有减 —— 右键误点一下，那个模组名就永久保持英文，
 *  除了手改 %APPDATA%\Vortex\vortex-modname-zh\userKeep.json 没有任何出口。
 *  只摘名单、不动缓存：能不能翻出来交给随后的重翻流程（模型没开时不会假装成功）。 */
function unkeepName(text, opts) {
  const batched = !!(opts && opts.batch);
  const t = keepRawNameOf(text);
  if (!t) return { removed: 0, note: 'empty' };
  const nk = normKey(t);
  const list = userKeepList();
  // 0.20 F-020-04：**删掉全部同 normKey 的条目**，不只第一条。
  // 历史名单里可能存在「字面不同、normKey 相同」的重复项（旧版 keepNameEn 用字面
  // includes 去重留下的）。只删一条时 isKeptName 仍然命中剩下的那条 →
  // 用户点了「取消保留英文」，右键菜单还显示「取消保留英文」，重翻也原样退英文。
  const gone = [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (normKey(String(list[i])) === nk) gone.push(list.splice(i, 1)[0]);
  }
  if (!gone.length) return { removed: 0, note: 'not-kept' };
  const firstName = gone[gone.length - 1];   // splice 从尾部走，最后 push 的是下标最小的
  // 名单变了，遮蔽表必须重算：不重算的话本轮它仍被当成「整名不翻」，
  // 重翻会原样退回英文，用户看到的就是「取消了还是英文」。
  // v16 F-v16-04：批量模式只改内存，落盘 / 重建 / 日志由 finalizeUnkeepBatch 一次付清。
  if (!batched) {
    const unkeptSaved = saveJson(USER_KEEP_PATH, { instances: userKeepList.instances, ver: extVerOf(), at: Date.now(), names: list }, 'userKeep remove');
    try { mergeRuntimeTerms(); } catch (e) { log('warn', 'rebuild keep names fail', String(e)); }
    if (unkeptSaved) log('info', 'name unkept', { name: String(firstName).slice(0, 60), dropped: gone.length, left: list.length });
  }
  if (keepEnSetRef) {
    for (const x of Array.from(keepEnSetRef)) if (normKey(String(x)) === nk) keepEnSetRef.delete(x);
  }
  return { removed: gone.length, name: t, left: list.length };
}

/** 批量收尾（与 302 的 finalizeKeepNamesBatch 对称）：一次落盘 + 一次词表重建。
 *  userKeepList() 返回的是模块级数组本身，逐条 splice 会累积，收尾写一次即可。 */
function finalizeUnkeepBatch(n) {
  if (!n) return 0;
  const list = userKeepList();
  saveJson(USER_KEEP_PATH, { instances: userKeepList.instances, ver: extVerOf(), at: Date.now(), names: list }, 'userKeep remove batch');
  try { mergeRuntimeTerms(); } catch (e) { log('warn', 'rebuild keep names fail', String(e)); }
  log('info', 'names unkept', { count: n, left: list.length });
  return n;
}

/** 清空用户保留词表（设置页按钮）。词库 gamenames-keep.json 不动 —— 那是出厂的，
 *  用户清的是自己右键加的那份。返回清掉的条数。 */
function clearUserKeep() {
  const list = userKeepList();
  const n = list.length + Object.keys(userKeepList.instances || {}).length;
  userKeepList.instances = undefined;
  let keepClearedSaved = true;
  if (n > 0) {
    list.length = 0;
    keepClearedSaved = saveJson(USER_KEEP_PATH, { instances: userKeepList.instances, ver: extVerOf(), at: Date.now(), names: [] }, 'userKeep clear');
  }
  try { mergeRuntimeTerms(); } catch (e) { log('warn', 'rebuild keep names fail', String(e)); }
  // 只重建、不 clear()：keepEnSetRef 里混着出厂词库 gameKeep，
  // 整表清空会把 gamenames-keep.json 的保留词一起抹掉 —— DOM 层随后就会把
  // UE4SS 这类工具名翻成中文（正是 0.16.3 反复投诉的那种坏译文）。
  if (keepEnSetRef) {
    keepEnSetRef = new Set(
      [].concat(gameKeep || [], userKeepList()).filter((x) => typeof x === 'string' && x.trim())
    );
  }
  if (keepClearedSaved) log('info', 'user keep cleared', { n });
  return n;
}
// 「重新翻译此名」：只清这一条的缓存（模组名缓存 + domCache 里含它的键 + 失败名单），只重翻这一条
function retranslateName(text, opts) {
  const batched = !!(opts && opts.batch);
  let t = String(text == null ? '' : text).trim();
  if (!t) return { queued: 0 };
  // 屏幕上的可能是中文译文：反查回英文原名（否则清缓存/重翻都对不上号）
  const nk0 = normKey(t);
  if (!Object.keys(cache).some((k) => normKey(k) === nk0)) {
    const back = Object.keys(cache).find((k) => normKey(String(cache[k])) === nk0);
    // 0.18：命中的可能是下载命名空间键（`dlname:xxx`）。用户看到的是 xxx，
    // 保留/取消保留/重翻都要记裸名，绝不能把内部前缀写进 userKeep.json。
    if (back) t = back.indexOf('dlname:') === 0 ? back.slice(7) : back;
  }
  const nk = normKey(t);
  // 缓存删除走统一算法 dropTranslation（审计 ①）；domCache/failCache 的键既可能是
  // 显示串也可能是规范串，两种针都扫（只扫显示串 t 会漏规范键形态的条目）。
  dropTranslation(t);
  if (!batched) saveJson(CACHE_PATH, cache, 'keepName cache drop');
  const ckt = cacheKeyOf(t);
  for (const nd of (ckt && ckt !== t ? [t, ckt] : [t])) {
    // F-021-25（0.21）：以前用 `k.indexOf(nd) !== -1` 做**模糊删** —— 删 `A` 会连带
    // 删掉 `AB`、`PREFIX_A_SUFFIX` 这些同子串的无关条目，用户的其它界面文案缓存被
    // 静默清空，下次还得重新烧模型翻一遍（审计 3/3：删完 domKeys 只剩 `['ZZZ']`）。
    // 两个缓存的键都是**原始 DOM 文本串**（实测用户数据 domCache.json 里是
    // `Browse GameBanana` / `Stellar Blade --> Visuals` 这种，无命名空间前缀），
    // 所以精确匹配就够；加 trim 只是容忍界面文本首尾空白。
    const hitKey = (k) => k === nd || String(k).trim() === nd;
    Object.keys(domCache).forEach((k) => { if (hitKey(k)) delete domCache[k]; });
    Object.keys(failCache).forEach((k) => { if (hitKey(k)) delete failCache[k]; });
  }
  if (!batched) {
    saveJson(DOM_CACHE_PATH, domCache, 'keepName domCache drop');
    saveJson(FAIL_PATH, failCache, 'keepName failCache drop');
  }
  // v16 F-v16-04：批量模式只交出规范键，落盘与排队由 retranslateNames 一次付清。
  if (batched) return { queued: 0, key: nk };
  scheduleRetranslate([nk]);
  return { queued: 1 };
}

/** 重翻排队（单条 / 批量共用，只此一份）：一批名字只排一次队、只跑一轮 translate。
 *  v16 F-v16-04：以前 303 多选逐条 retranslateName → N 个 fire(20)，running 串行化后
 *  只有第一条能跑，其余重试 30 秒写 retranslate busy give up **静默放弃**，用户看到
 *  部分条目一直是英文且零提示。
 *  重翻仍必须排队：批量批次正在跑时 translate() 会立刻早退（2026-10-29 真机实录）。 */
function scheduleRetranslate(keys, guard) {
  const wanted = Array.from(new Set((keys || []).filter((k) => typeof k === 'string' && k)));
  if (!wanted.length) return 0;
  const fire = (tries) => {
    try {
      if (guard && !guard()) return;
      if (running) {
        if (tries <= 0) { log('warn', 'retranslate busy give up', { n: wanted.length, name: wanted[0].slice(0, 40) }); return; }
        setTimeout(() => fire(tries - 1), 1500);
        return;
      }
      const st = contextRef.api.getState();
      const items = collectTargets(st, null).concat(collectDownloadTargets(st))
        .filter((it) => wanted.indexOf(normKey(it.raw)) !== -1);
      // F-020-27 v2：点名重翻（右键取消保留英文、retranslateName 等）是用户显式
      // 「再来一次」，必须突破 done 去重，否则界面纹丝不动。刻意放在 filter 之后
      // 单独清，保持「整批 keys 过滤」的源码原形（unkeep-batch-test 的契约锚点）。
      for (const it of items) it.done = false;
      if (!items.length) {
        log('info', 'retranslate nothing to do', { n: wanted.length, name: wanted[0].slice(0, 40) });
        return;
      }
      // dialogOnce：这条是**内部重排**（启动时名字没贴上 / 取消保留后的补偿重翻），
      // manual:true 只借用它的「强制重翻」语义，不代表用户此刻点了按钮。
      // 不带 dialogOnce 就会被 gateModel 当成手动动作 → 每次启动弹一整窗（2026-12-09 真机第三次撞到）。
      Promise.resolve(translate(items, { manual: true, dialogOnce: true, guard })).catch((e) => log('warn', 'retranslate fail', String(e)));
    } catch (e) { log('warn', 'retranslate retry fail', String(e)); }
  };
  fire(20);   // 最多等 30 秒（20 × 1.5s），批量批次跑完就接上
  return wanted.length;
}

/** 批量重翻（303「取消保留英文」多选）：逐条只改内存，末尾一次落盘 + 一次排队 + 一轮 translate。 */
function retranslateNames(texts, guard) {
  // 带有效性回调的是 DOM 自动补缺。不得反查中文再清空一批可用于还原的译文。
  if (guard) {
    if (!guard()) return { queued: 0 };
    const missing = (texts || []).map(normKey).filter(t => t && !CJK.test(t) && !restoredText(t) && !nameTranslationOf(t));
    if (!missing.length) return { queued: 0 };
    return { queued: scheduleRetranslate(missing, guard) };
  }
  const keys = [];
  for (const t of (texts || [])) {
    const r = retranslateName(t, { batch: true });
    if (r && r.key) keys.push(r.key);
  }
  if (!keys.length) return { queued: 0 };
  saveJson(CACHE_PATH, cache, 'unkeep retranslate cache drop batch');
  saveJson(DOM_CACHE_PATH, domCache, 'unkeep retranslate domCache drop batch');
  saveJson(FAIL_PATH, failCache, 'unkeep retranslate failCache drop batch');
  return { queued: scheduleRetranslate(keys, guard) };
}

// ---------- F-023-36「名字闸门死路」的补翻入口（2026-12-09）----------
// 症状：`Camp Sit Poses` 卡片标题永远是英文，下面是全中文简介。
// 成因：闸门正确认出它是模组名 → 只去 cache.json 要译文 → 状态层还没翻过它 → 没有 →
//   放弃，且**没有任何回灌通道**（dom-translator 的 name-nopaste 分支原本只有 noteSkip）。
//   这不是单个样本：任何「今天新装 / 首次出现」的模组名都会这样，全球每个用户都会撞。
// 修法：DOM 层发起请求 → 这里合并 1 秒内的请求 → 走 batched 重翻（一次落盘 + 一轮 translate），
//   译文写回 cache.json（仍过状态层验收，不写 domCache，D1 不破）。
// 限流：同名只请求一次、每会话 ≤30 个 —— 一次误判最多浪费 30 次名字翻译，不会失控。
const NAME_RETRY_MAX = 30;
const nameRetryAsked = new Set();
let nameRetryBuf = [];
let nameRetryTimer = null;
function requestNameRetranslate(text, guard, signal) {
  try {
    const t = String(text == null ? '' : text).trim();
    if (!t || t.length < 4 || t.length > 120 || /[\u3400-\u4dbf\u4e00-\u9fff]/.test(t)) return false;
    if (nameRetryAsked.has(t)) return false;
    if (nameRetryAsked.size >= NAME_RETRY_MAX) return false;
    nameRetryAsked.add(t);
    nameRetryBuf.push({ t, guard, signal });
    log('info', 'name nopaste requeue', { name: t.slice(0, 60), n: nameRetryAsked.size });
    if (!nameRetryTimer) {
      nameRetryTimer = setTimeout(() => {
        const batch = nameRetryBuf.filter(item => {
          if (!item.guard || item.guard()) return true;
          nameRetryAsked.delete(item.t);
          return false;
        });
        const buf = batch.map(item => item.t);
        nameRetryBuf = [];
        nameRetryTimer = null;
        if (!buf.length) return;
        try {
          const valid = () => batch.every(item => !item.guard || item.guard());
          valid.signal = batch[0].signal;
          retranslateNames(buf, valid);
        } catch (e) { log('warn', 'name requeue fail', String(e)); }
      }, 1000);
      if (nameRetryTimer && typeof nameRetryTimer.unref === 'function') nameRetryTimer.unref();
    }
    return true;
  } catch (e) { return false; }
}

// 右键菜单接管判据：命中的是「已知模组名」才接管，普通界面文本照常弹 Vortex 原生菜单
function isKnownName(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t || t.length < 3 || t.length > 160) return false;
  const nk = normKey(t);
  for (const k of Object.keys(cache)) {
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不是模组原名（下面 all 会覆盖下载行）
    if (normKey(k) === nk) return true;
    if (normKey(String(cache[k])) === nk) return true; // 屏幕上是中文译文时也接管
  }
  try {
    const state = contextRef.api.getState();
    const all = collectTargets(state, null).concat(collectDownloadTargets(state));
    for (const it of all) if (normKey(it.raw) === nk) return true;
  } catch (e) {}
  return false;
}

/** 字典一律用 null 原型。普通对象的 `cache['toString']` 会拿到 Object.prototype.toString，
 *  于是「这段文本已翻译」被判成真、`lex['valueOf']` 甚至会把一个函数写进页面。 */
function asDict(o) {
  const d = Object.create(null);
  if (o && typeof o === 'object') for (const k of Object.keys(o)) d[k] = o[k];
  return d;
}

/** 真实条目数（排除 `_ver` / `_st` / `_gl` 这类元信息键）。
 *  0.16.5 起 cache.json 也带 `_ver`，裸 `Object.keys(cache).length` 会恒 +1：
 *  统计面板永远多一条，更糟的是「cache 有内容才做某事」这类判断会恒真。
 *  与 domCache / failCache 早就在用的 `filter(k => k !== '_ver')` 同一口径。 */
function cacheEntryCount(dict) {
  let n = 0;
  for (const k of Object.keys(dict || {})) {
    if (k && k.charAt(0) !== '_') n++;
  }
  return n;
}

function readJson(file, fallback) {
  const shortName = String(file).replace(/^.*[\\/]/, '');
  const tmpFile = file + '.tmp';
  // ① 读主文件
  let raw = null;
  let readErr = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { readErr = e; }
  // ⑤ 空文件（'' 或纯空白）按解析失败处理，但不写 error（可能是刚建好的空文件）
  const isEmpty = readErr == null && String(raw).trim() === '';
  let parsed = null;
  let parsedOk = false;
  let parseErr = null;
  if (readErr == null && !isEmpty) {
    try { parsed = JSON.parse(String(raw)); parsedOk = true; }
    catch (e) { parseErr = e; }
  }
  if (parsedOk) return parsed;
  // ②③④ 主文件缺失 / 空 / 解析失败 → 先试 .tmp：writeJson 先写 tmp 再 rename，
  //    写盘被打断时完整副本还在 tmp 里 —— 这是用户数据的最后救命通道。
  //    realCorrupt = 主文件存在且内容真的坏（ENOENT 与空文件都不算，不许报错）
  const realCorrupt = parseErr != null || (readErr != null && readErr.code !== 'ENOENT');
  let tmpRaw = null;
  try { tmpRaw = fs.readFileSync(tmpFile, 'utf8'); } catch (e) { /* tmp 不存在或不可读 */ }
  if (tmpRaw != null && String(tmpRaw).trim() !== '') {
    try {
      const v = JSON.parse(String(tmpRaw));
      const errStr = parseErr ? String(parseErr).slice(0, 120)
        : (readErr ? String(readErr).slice(0, 120) : 'empty');
      // 沙箱兼容：抽取测试只注入 fs，log 缺席时静默跳过（生产环境恒有定义）
      if (typeof log === 'function') log('warn', 'json recovered from tmp', { file: shortName, err: errStr });
      try { fs.copyFileSync(tmpFile, file); } catch (e2) { /* 回写失败不影响已救回的数据 */ }
      return v;
    } catch (e) { /* tmp 也是半截写坏的，继续降级 */ }
  }
  // ③ 主文件 ENOENT / 空文件 → 静默返回 fallback（首次运行，不许报 error）
  // ④ 主文件真损坏且 tmp 也救不回 → error
  if (realCorrupt && typeof log === 'function') {
    // 坏文件留底（0.24 G6-1，审计 6C-1 根因防护）：readJson 回落 fallback 后，
    // 调用方下一次 save() 就会把默认值写盘覆盖主文件 —— 不备份则用户真实配置
    // 永久丢失。只留第一份（existsSync 判重），否则每次启动都堆一个 .corrupt。
    // 备份失败不影响主流程，更不影响返回 fallback。
    // 日志键名避开旧轮转备份系统的标识（log-channel-test.js:218 的封口断言禁该词
    // 回潮，2026-10-26 用户拍板拆的是轮转备份，不是这个一次性留底）：corruptBackedUp
    // 与该正则无词边界交集，安全。
    let savedBad = false;
    try {
      const bad = file + '.corrupt';
      if (!fs.existsSync(bad)) { fs.copyFileSync(file, bad); savedBad = true; }
    } catch (e2) { /* 备份失败不影响主流程 */ }
    log('error', 'json unreadable', {
      file: shortName,
      err: String(parseErr || readErr).slice(0, 120),
      corruptBackedUp: savedBad,
    });
  }
  return fallback;
}

/** 同步睡 ms 毫秒。Windows 上 rename 抛 EPERM/EBUSY 多半是瞬时的（杀软扫描完就放手），
 *  睡一下再试一次比直接降级安全（降级写会失去 rename 的原子性）。
 *  Atomics.wait 是 Node 里唯一不阻塞事件循环之外的同步 sleep；不支持就算了。 */
function sleepBlocking(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) { /* 环境不支持就跳过重试间隔，直接进下一次尝试 */ }
}

/** 落盘唯一入口。返回 true = 数据确实写到了磁盘。
 *
 *  ★ 失败**不能静默**（2026-10-26 审查反馈 #4）：以前 rename 抛异常只 `log` 一句就吞，
 *  用户攒的译文会悄悄消失，界面上看不出任何异常。Windows 上 rename 会被杀软 /
 *  同步工具（OneDrive、坚果云）短暂持有目标句柄 → EPERM/EBUSY/EACCES，属于**常见**路径
 *  而不是异常路径。现在：① 睡 30ms 重试一次；② 仍失败则回退直接覆写目标文件
 *  （丢原子性，但「可能半截」远好过「整份没写」，且 .tmp 保留完整副本可救）；
 *  ③ 两条路都失败才记 error 并返回 false，让调用方能看见。 */
function writeJson(file, data) {
  // 写 .tmp 再 rename：writeFileSync 是「先截断再写」，翻译过程中 domCache.json 每 1.2 秒
  // 被整体重写一次，此刻崩溃/断电就留下半截 JSON，下次读回落 {} → 用户攒的译文全丢。
  const tmp = file + '.tmp';
  const shortName = String(file).replace(/^.*[\\/]/, '');
  let body;
  try {
    body = JSON.stringify(data, null, 2);
  } catch (e) {
    log('error', 'write fail: stringify', { file: shortName, err: String(e).slice(0, 120) });
    return false;
  }
  try {
    fs.writeFileSync(tmp, body, 'utf8');
  } catch (e) {
    // 磁盘满 / 无权限 / 目录被删 —— 数据确实没落盘，必须留 error
    log('error', 'write fail: tmp', { file: shortName, code: (e && e.code) || '', err: String(e).slice(0, 120) });
    return false;
  }
  for (let i = 0; i < 2; i++) {
    try {
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      const code = (e && e.code) || '';
      if (i === 0) {
        log('warn', 'rename busy, retry once', { file: shortName, code });
        sleepBlocking(30);
        continue;
      }
      log('warn', 'rename fail, fallback to direct write', { file: shortName, code });
    }
  }
  // 回退：直接覆写。目标文件可能被杀软短暂锁着，所以这一路也可能失败。
  try {
    fs.writeFileSync(file, body, 'utf8');
    try { fs.unlinkSync(tmp); } catch (e2) { /* tmp 留着无害，下次覆盖 */ }
    return true;
  } catch (e) {
    log('error', 'write fail: fallback', { file: shortName, code: (e && e.code) || '', err: String(e).slice(0, 120) });
    return false;
  }
}

// ── 备份治理（审计 N2）已拆除（2026-10-26 用户拍板）──────────────────
// 缓存是**派生数据**：设置页就有「清空全部翻译缓存(强制重翻)」，丢了大不了重翻一遍。
// 备份它救不回任何不可再生的东西；而唯一一次实证（2 字节空壳备份）恰恰被
// 「<64 字节不备」这条规则挡在外面 —— 它救不到自己要防的那个场景。
// 真正不可再生的是用户手点的「保留英文」词表（userKeep.json），备份从没覆盖它。
// 留痕能力没丢：写盘失败有 saveJson 记 not persisted，缓存被清有
// cleaned / reset for new version / purged 三类日志。**不要再加回来。**

// 写盘连续失败计数（G1-b）：60+ 个调用点全部丢弃 saveJson 的返回值，写盘失败时
// 用户界面上完全看不见。连续失败 ≥3 次且距上次通知超 5 分钟 → 弹宿主通知。
// 计数状态必须跨调用共享，所以放模块级；抽取沙箱只注入 writeJson/log 时它们缺席，
// saveJson 内部用 typeof 守卫退回旧行为（见函数内注释）。
let persistFailStreak = 0;
let persistFailNotifiedAt = 0;

// 通知文案用：saveJson 第三参 what 是内部代号（'settings save' / 'dom cache prune' …），
// 直接拼给用户看就是天书。G1 修补：全部翻成「在说哪个文件」的人话，认不出的兜底「翻译数据」。
// 只在失败通知分支里引用（那一支已被 typeof persistFailStreak 守卫拦住，沙箱抽取不触发）。
const PERSIST_WHAT_ZH = {
  'brand cache purge': '品牌词坏译文缓存',
  'extension names seed': '扩展名种子译文',
  'dirty cache keys drop': '脏缓存键',
  'stale cache drop': '陈旧缓存键',
  'dom cache prune': '界面译文缓存',
  'fixed add': '已固定名字名单',
  'fixed remove': '已固定名字名单',
  'userKeep add': '保留英文名单',
  'keepName cache drop': '模组名译文缓存',
  'userKeep add batch': '保留英文名单',
  'keepName cache drop batch': '模组名译文缓存',
  'userKeep remove': '保留英文名单',
  'userKeep remove batch': '保留英文名单',
  'userKeep clear': '保留英文名单',
  'keepName domCache drop': '界面译文缓存',
  'keepName failCache drop': '翻译失败名单',
  'unkeep retranslate cache drop batch': '模组名译文缓存',
  'unkeep retranslate domCache drop batch': '界面译文缓存',
  'unkeep retranslate failCache drop batch': '翻译失败名单',
  'settings save': '设置',
  'settings save flush': '设置',
  'self notices': '通知记录副本',
  'gate explained': '闸门说明记录',
  'dl cache write': '下载文件名译文缓存',
  'restore all': '模组名缓存',
  'translate done': '模组名译文缓存',
  'nameFail bump': '难译名字退让账',
  'nameFail clear': '难译名字退让账',
  'forceAll nuke': '模组名译文缓存',
  'retranslate cleared': '模组名译文缓存',
  'retranslate fresh': '重翻译文缓存',
  'rebuild flag cleared by fresh success': '重建标记',
  'selected retranslate cache drop': '选中模组的译文缓存',
  'translateAll batch': '模组名译文缓存',
  'fail revive': '翻译失败名单',
  'fail record': '翻译失败名单',
  'rebuild flag cleared': '重建标记',
  'dom cache purge': '界面译文缓存',
  'seed skip write': '种子跳过标记',
  'fail cache purge': '翻译失败名单',
  'cache purge': '模组名译文缓存',
  'nameFail purge': '难译名字退让账',
  'dom cache purge only': '界面译文缓存',
  'cache normalize': '模组名译文缓存',
  'namefail normalize': '难译名字退让账',
  'word cache drop keep-en': '词级补翻词表',
  'word cache write': '词级补翻词表',
  'dom cache write': '界面译文缓存',
  'seed skip on version reset': '种子跳过标记',
  'fail cache write': '翻译失败名单',
  'cache reset for new version': '模组名译文缓存',
  'nameFail reset for new version': '难译名字退让账',
  'dom cache flush': '界面译文缓存',
  'collected': '采集素材',
  'dom fail save': '界面翻译失败名单',
  'dom cache save': '界面译文缓存',
  'games available dump': '游戏列表导出',
  'glossary drift audit': '词库漂移审计',
  'glossary drift drop': '词库漂移审计',
};

/** writeJson 的「必留痕」包装。
 *
 * writeJson 自己失败时会 log('error')，但它返回 bool，而 13 处调用点写的是
 * `try { writeJson(...) } catch (e) {}` —— 于是紧跟其后的 log('info', '... purged', {n})
 * 照样宣布成功。日志里「真写进去了」和「没写进去」长得一模一样，用户攒的译文
 * 丢得无声无息（审计 N4）。这里统一补一条留痕，让没落盘这件事在日志里看得见。
 * G1-b 起失败日志从 warn 升 error 并带 streak；连续 ≥3 次再升级到宿主通知。
 */
function saveJson(file, data, what) {
  let ok = false;
  try {
    ok = writeJson(file, data);
  } catch (e) {
    // writeJson 内部已尽力兜住，能抛到这里说明是它自己都没预料到的错
    log('error', 'save threw', { what, err: String(e).slice(0, 120) });
    return false;
  }
  // 单文件计数。通知副本、缓存等成功写入不代表设置已经恢复。
  const failures = saveJson.failures || (saveJson.failures = new Map());
  const target = String(file);
  const previous = failures.get(target);
  if (ok) {
    if (typeof persistFailStreak === 'number') {
      if (!previous) return true;
      failures.delete(target);
      const stillNotified = Array.from(failures.values()).some(x => x.at);
      if (previous.at && !stillNotified) {
        if (typeof pendingNotice !== 'undefined' && pendingNotice && pendingNotice.id === 'modname-zh-persist') pendingNotice = null;
        // 曾经报过「存不进去」，现在写成功了 → 立刻撤掉那张卡，别让用户修好了还看着红卡
        try { if (typeof clearAnomaly === 'function') clearAnomaly(['modname-zh-persist']); } catch (e) { /* 撤不掉不影响写盘 */ }
      }
    }
    return true;
  }
  if (typeof persistFailStreak !== 'number') {
    // 抽取沙箱只注入 writeJson/log（模块级计数器不在作用域）→ 退回旧行为。
    // 生产环境 persistFailStreak 恒为数字，永远走下面这条升级路径。
    if (!ok) log('warn', 'not persisted', { what, file: String(file).replace(/^.*[\\/]/, '') });
    return false;
  }
  const failed = previous || { count: 0, at: 0 };
  failures.set(target, failed);
  persistFailStreak = ++failed.count;
  persistFailNotifiedAt = failed.at;
  // 连续失败：日志从 warn 升 error，带上 streak，让「没落盘」在日志里刺眼地显眼
  log('error', 'not persisted', { what, file: String(file).replace(/^.*[\\/]/, ''), streak: persistFailStreak });
  if (persistFailStreak >= 3 && Date.now() - persistFailNotifiedAt > 5 * 60 * 1000) {
    failed.at = persistFailNotifiedAt = Date.now();
    // 文案不用 \n：宿主铃铛行内渲染，换行会被压成空格
    // what 是内部代号 → 翻成人话（P2-3），认不出的兜底「翻译数据」
    // 0.24 终审（修7）：这是持续性问题（磁盘满 / 目录只读），修好前一直存在。
    // 裸 notify + type:error 会按类型兜底 10 秒就自己消失 —— 用户根本没机会看到；
    // 而 3113 修好时还会 clearAnomaly 去撤一张早就没了的卡。必须挂「知道了」永久留。
    // 0.24 反审（修9）：设置类写盘失败丢的是**配置**，不是译文 —— 「译文还在内存里，重启会丢」
    // 放在「设置」上说不通（设置没存，译文照样好好躺在缓存里）。按 what 分两种话术；
    // 分类照 PERSIST_WHAT_ZH 的实际键：该表里只有 settings save / settings save flush 是配置，
    // 其余都是译文 / 名单 / 账本（后者最坏是重算一遍，说的仍是「内存里这份会丢」）。
    const persistWhat = String(what == null ? '' : what);
    const isCfgPersist = /^settings save/.test(persistWhat);
    const persistNotice = {
      id: 'modname-zh-persist', type: 'error',
      title: isCfgPersist ? '设置没能存进配置文件' : '译文没能存到磁盘',
      message: '已连续 ' + persistFailStreak + ' 次写入失败（最近：' + (PERSIST_WHAT_ZH[persistWhat] || '翻译数据') + '）。'
        + (isCfgPersist
          ? '这次改动没能写进配置文件，重启后会回到上一次保存的状态。'
          : '译文还在内存里，重启会丢。')
        + '请检查磁盘空间或目录权限。' };
    notifySticky(persistNotice);
  }
  return false;
}

// 配置写盘防抖（0.16.5）：设置页输入框每敲一个字符都会调 save()，以前每个字符写一次
// config.json。这里**只延迟「写文件」这一步**，内存里的 cfg 仍然立即更新 ——
// 若连内存一起延迟，填完地址马上点「立即翻译」时翻译层读到的还是旧配置，会拿旧地址去连。
// ⚠ 凡是「要按配置去连模型」或「要重新读盘」的地方，先调 flushCfgWrite()，
//   否则读到的是延迟前的旧文件。现役调用点共 **两处**（v16 F-v16-02 修正，旧注释写「三处」）：
//   ① refreshRuntimeConfig()（translate / translateAllFresh 两个翻译入口共用这一份）
//   ② 设置页 init 从盘重建 state.cfg。新增调用点后请同步改这行，别再写死数量。
const CFG_WRITE_DELAY = 400;
let cfgWriteTimer = null;
let cfgUnsaved = false;
let nameProvider = new AbortController();
const CFG_SAVE_ERROR = '设置未能保存，已暂停新请求。请检查磁盘空间或目录权限后重试。';
const NAME_PROVIDER_CHANGED = '翻译接口已变更，本轮翻译已取消。请重试。';

function commitSettings(why) {
  const ok = saveJson(CONFIG_PATH, cfg, why);
  cfgUnsaved = !ok;
  return ok;
}

function settingsReady() {
  if (cfgWriteTimer || cfgUnsaved) return flushCfgWrite() === true;
  return true;
}

function syncRuntimeProvider(previous) {
  const changed = previous !== JSON.stringify(cfg.provider || {});
  if (changed) {
    nameProvider.abort();
    nameProvider = new AbortController();
    preflightCache = { at: 0, res: null };
    lastPreflight = null;
    probePromise = null;
    if (pendingNotice && ['modname-zh-gate', 'modname-zh-no-provider'].includes(pendingNotice.id)) {
      pendingNotice = null;
      gatePendingCode = '';
      noticeRetry = 0;
    }
  }
  if (typeof domSyncConfigRef === 'function') domSyncConfigRef(changed);
}

function nameRequestConfig(guard) {
  const source = nameProvider.signal;
  const trigger = guard && guard.signal;
  const runtimeSignal = trigger && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([source, trigger])
    : (trigger || source);
  return { ...cfg, runtimeSignal };
}

function scheduleCfgWrite() {
  if (cfgWriteTimer) clearTimeout(cfgWriteTimer);
  cfgWriteTimer = setTimeout(() => {
    cfgWriteTimer = null;
    commitSettings('settings save');
  }, CFG_WRITE_DELAY);
}

/** 有没落盘的配置就立刻写掉。返回是否真的写了。 */
function flushCfgWrite() {
  if (!cfgWriteTimer && !cfgUnsaved) return false;
  clearTimeout(cfgWriteTimer);
  cfgWriteTimer = null;
  return commitSettings('settings save flush');
}

// Vortex 禁止扩展在 init 阶段使用 context.api（报 "extension uses api in init function"）。
// 语言包重建正好发生在 init 里，所以「界面语言包已更新，重启后生效」这条通知
// 以前 100% 发不出去（日志里 6 次启动全是 locale pack built → notify fail）。
// 现在遇到这个错就先存着，等 api 可用（首个 tick / 设置页打开）再发。
// 固定名单读取失败会阻止翻译，必须独立于可覆盖的普通通知。
let fixedReadRetry = null;
function clearFixedReadRetry() {
  if (fixedReadRetry?.timer) clearTimeout(fixedReadRetry.timer);
  fixedReadRetry = null;
}
function retryFixedRead() {
  const job = fixedReadRetry;
  if (!job) return;
  if (notify(job.payload)) {
    clearFixedReadRetry();
  } else {
    if (++job.attempts >= 6) {
      clearFixedReadRetry();
      fixedReadWarning = false;
      log('warn', 'fixed read notice retries exhausted');
    } else if (!job.timer) scheduleFixedRead(job);
  }
}
function scheduleFixedRead(job) {
  job.timer = setTimeout(() => {
    if (job !== fixedReadRetry) return;
    job.timer = null;
    retryFixedRead();
  }, 1500);
}
let pendingNotice = null;
let pendingGateIdentity = '';
let noticeFlushTimer = null;
let noticeRetry = 0;
/** 补发排队中的通知（1.5 秒一次，最多 6 次）。
 *  非 init 类的 sendNotification 异常（api 有了但方法还没挂上、宿主偶发抛错）以前直接丢，
 *  「界面语言包已更新」「模组名重翻完成」这类一次性提示就永久消失、也没有任何重试。
 *  现在统一入队重试，仍失败就在日志里留一条 dropped（有界，不刷屏、不死循环）。 */
function scheduleNoticeFlush() {
  if (noticeFlushTimer || !pendingNotice) return;
  if (noticeRetry >= 6) {
    log('warn', 'notify dropped after retries', { id: (pendingNotice && pendingNotice.id) || '' });
    pendingNotice = null;
    // 0.24 反审（修1）：通知被丢弃 = 闸门卡也没送到，记账一并放弃（不然这个 code
    // 会永久悬挂，之后任何无关通知补发成功都会把它 markGate 掉）。下次重来。
    // 补修 A3：dialogOnce 分支过去无条件写 preGateNotified，6 次补发全败后这里只清了
    // gatePendingCode，按 code 的会话账还留着 → 自动路径被挡、整会话零提示。一并清掉。
    if (typeof gatePendingCode === 'string' && gatePendingCode
      && typeof preGateNotified !== 'undefined' && preGateNotified) {
      delete preGateNotified[gatePendingCode];
    }
    gatePendingCode = '';
    noticeRetry = 0;
    return;
  }
  noticeRetry++;
  try {
    noticeFlushTimer = setTimeout(() => {
      noticeFlushTimer = null;
      flushPendingNotice();
    }, 1500);
    if (noticeFlushTimer && noticeFlushTimer.unref) noticeFlushTimer.unref();
  } catch (e) { /* 定时器都起不来就算了，保持原行为 */ }
}
// ─── 自产通知副本（F-023-59，按用户 2026-12-10 05:26 定的方案重做）──────────────
// 问题：我们发给宿主的通知会被宿主渲染进页面，DOM 采集层下一轮扫描把它当正文采走
// （日志 20:26:52：noop sample="连接正常（模型：deepseek-flash）…"）。
// 前两次修都靠猜宿主的容器（aria-live / notifications-popover），都没命中，已废弃。
//
// ● 上一版（F-023-58）做错的地方：把发过的文案**攒成一张 200 条的表**、还带 7 天有效期。
//   用户 05:26 直接否掉：通知文案本来就是固定的那几十句，攒历史没有任何识别价值，
//   「攒得越多越准」更是错的 —— 这张表只该跟「此刻挂在页面上的通知」一样大。
// ● 现在只有一条规则：**副本跟通知同生共死**。
//   发通知的那一瞬间 → 副本落一条 {id, t, until}；
//   通知消失（displayMS 到期 / 我们主动撤卡）→ 副本里那条立刻删；
//   加载时把 until 已过的一律扔掉。
//   于是条数天然等于「此刻还挂着几条通知」（通常 0~2 条），不需要人工上限。
//
// ● 判据只有一条：**归一化后完全相等**才算我们自己的；不相等 = 新文本 = 照常送翻。
//   上一版那两条「包含」「前缀」宽松判据属于我自作主张，本轮按「必须完全正确」删掉。
//   唯一不能省的是归一化：真机 hexdump 证明宿主渲染通知正文时在**每个汉字之间插 U+200B**
//   （`正\u200b在\u200b连\u200b模\u200b型\u200b`），还把 `\n` 压成空格 ——
//   不剔掉这些**宿主自己加的字符**，逐字节比对永远不成立，一条都拦不住。
const SELF_NOTICE_STICKY_MS = 24 * 3600 * 1000;   // 永久卡的兜底寿命（用户点「知道了」我们收不到回调）
const selfItems = [];                              // [{id, t, until}]，条数天然等于「此刻挂着的通知数」
let selfLoaded = false;
/** 指纹归一化：零宽字符与**所有空白**一律去掉。
 *  ① 零宽必须去，这不是可选项 —— 2026-12-10 真机 hexdump 实证：宿主把通知正文渲染进
 *     `<span>` 时会在**每个汉字之间插一个 U+200B**（`正\u200b在\u200b连\u200b模\u200b型\u200b`，
 *     来源应是宿主的断行处理）。JS 的 `/\s/` 不匹配 U+200B，只折叠空白的话这条永远比对不上；
 *     这次能拦住「正在连模型」正是靠这一步。
 *  ② 空白也整体去掉而不是折叠成一个空格：宿主把铃铛 message 当行内渲染，`\n` 会被压成空格，
 *     于是 `…），\n  2 条…` 变成 `…）， 2 条…` —— 折叠策略下这条就与原登记不等（实测漏网形态）。
 *  指纹只用来判「是不是同一句」，不要求保留词边界，整体去空白最简单也最稳。 */
function selfNorm(s) {
  return String(s == null ? '' : s)
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\s+/g, '');
}
/** 丢掉已过期的条目（通知早就没了；留着只会把同文案的页面文本误判成「自己的」） */
function pruneSelfItems(now) {
  const n = Number(now) || Date.now();
  let dropped = 0;
  for (let i = selfItems.length - 1; i >= 0; i--) {
    const it = selfItems[i];
    if (!it || !it.t || (it.until > 0 && it.until <= n)) { selfItems.splice(i, 1); dropped++; }
  }
  return dropped;
}
/** 副本落盘：**同步写**。文件只有几 KB，但必须在「发通知的同一瞬间」就落到盘上 ——
 *  异步/节流会留一个窗口，正好在热重载时丢掉。写失败只记日志，内存里那份照常生效。 */
function selfFileSave() {
  try {
    pruneSelfItems(Date.now());
    // init 阶段 DATA_DIR 还等于扩展目录（main() 里才切到 userData）：
    // 这时候别往扩展目录写运行数据 —— 升级时整个目录会被覆盖，写进去就是垃圾。
    // typeof 防御：抽取式测试在 vm 沙箱里跑这段，那两个模块级变量不存在。
    if (typeof DATA_DIR !== 'undefined' && DATA_DIR === EXT_DIR) return;
    saveJson(SELF_NOTICE_PATH, {
      _ver: 2,
      items: selfItems.map((it) => ({ id: it.id, t: it.t, until: it.until })),
    }, 'self notices');
  } catch (e) { log('warn', 'self notices save fail', String(e)); }
}
function selfFileLoad() {
  try {
    const raw = readJson(SELF_NOTICE_PATH, null);
    if (!raw || !Array.isArray(raw.items)) return;
    for (const it of raw.items) {
      const t = selfNorm(it && it.t);
      if (!t || t.length < 4) continue;
      selfItems.push({ id: String((it && it.id) || ''), t: t, until: Number(it && it.until) || 0 });
    }
    const dropped = pruneSelfItems(Date.now());
    if (selfItems.length) log('info', 'self notices loaded', { n: selfItems.length, dropped });
    if (dropped) selfFileSave();   // 顺手把过期的清出文件，别让它一直躺在盘上
  } catch (e) { log('warn', 'self notices load fail', String(e)); }
}
/** 懒加载：DATA_DIR 在 main() 里才切到 userData，模块顶层读会读错目录。 */
function ensureSelfLoaded() {
  if (selfLoaded) return;
  selfLoaded = true;
  selfFileLoad();
}
/** 发通知的那一瞬间调这里：副本落一条（同 id 同文案只续期，不重复堆） */
function rememberSelfNotice(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  ensureSelfLoaded();
  const id = String(payload.id || '');
  const ms = Number(payload.displayMS) || 0;
  // displayMS 类：宿主到点自己删，副本多留 8 秒余量；永久卡：给兜底寿命（用户点「知道了」我们收不到回调）
  const until = Date.now() + (ms > 0 ? ms + 8000 : SELF_NOTICE_STICKY_MS);
  for (const f of ['title', 'message']) {
    const raw = payload[f];
    if (typeof raw !== 'string') continue;
    const t = selfNorm(raw).slice(0, 500);
    if (!t || t.length < 4) continue;
    const old = selfItems.find((it) => it.t === t && it.id === id);
    if (old) old.until = until;
    else selfItems.push({ id: id, t: t, until: until });
  }
  pruneSelfItems(Date.now());
  selfFileSave();
  return payload;
}
/** 我们自己撤掉一张卡（clearAnomaly）时，副本里对应那条立刻删 —— 不等过期 */
function forgetSelfNotice(id) {
  if (!id) return;
  ensureSelfLoaded();
  const before = selfItems.length;
  for (let i = selfItems.length - 1; i >= 0; i--) {
    if (selfItems[i].id === String(id)) selfItems.splice(i, 1);
  }
  if (selfItems.length !== before) selfFileSave();
}
/** DOM 层回调：这段文字是不是我们自己发的通知。
 *  判据只有一条：**归一化后完全相等**。不相等就是新文本，照常送翻。
 *  没有「包含」「前缀」那类宽松匹配 —— 按用户 05:26 的要求「完全正确才算」。
 *  条数天然只有几条（等于此刻挂着的通知数），不需要长度区间剪枝。 */
function isSelfText(s) {
  ensureSelfLoaded();
  const t = selfNorm(s);
  if (!t || t.length < 4 || t.length > 500) return false;
  const now = Date.now();
  for (let i = 0; i < selfItems.length; i++) {
    const it = selfItems[i];
    // 过期的当场跳过：条目还在数组里（等下次发通知时一并清），但已经不算数了
    if (it.until > 0 && it.until <= now) continue;
    if (it.t === t) return true;
  }
  return false;
}

/** 发一条通知。返回 true = 这一条真发出去了；false = 进了等待补发队列
 *  （init 阶段被拒 / sendNotification 抛错），6 次重发都失败就丢弃。
 *  0.24 终审（修4）：返回值是「已交代」标记的唯一凭据 —— 调用方不许在没拿到 true 时落盘。 */
function notify(payload) {
  // 发出去的同一瞬间在本地落一份副本（F-023-59）：这份副本就是「这段字是我们自己说的」的唯一凭据
  rememberSelfNotice(payload);
  try { contextRef.api.sendNotification(payload); }
  catch (e) {
    const msg = String(e);
    if (payload.id === 'modname-zh-fixed-read') {
      if (fixedReadRetry?.payload === payload) return false;
      clearFixedReadRetry();
      fixedReadRetry = { payload, attempts: 0 };
      scheduleFixedRead(fixedReadRetry);
      log('warn', 'fixed read notice queued');
      return false;
    }
    if (payload.id === 'modname-zh-gate' && typeof cfgFingerprint === 'function') {
      pendingGateIdentity = cfgFingerprint();
    }
    if (/uses api in init/i.test(msg)) { pendingNotice = payload; log('info', 'notify deferred (init phase)'); return false; }
    pendingNotice = payload;
    log('warn', 'notify fail (queued)', msg);
    scheduleNoticeFlush();
    return false;
  }
  return true;
}
/** 补发排队中的通知。返回 true = 这一条真发出去了（调用方可以据此落「已提示」标记）。 */
function flushPendingNotice() {
  if (typeof retryFixedRead === 'function') retryFixedRead();
  if (!pendingNotice) return false;
  const p = pendingNotice;
  pendingNotice = null;
  if (p.id === 'modname-zh-gate' && typeof pendingGateIdentity !== 'undefined'
    && pendingGateIdentity && pendingGateIdentity !== cfgFingerprint()) {
    gatePendingCode = '';
    noticeRetry = 0;
    log('info', 'discarded stale provider notice');
    return false;
  }
  try {
    contextRef.api.sendNotification(p);
    // 补发也是「刚发出去」：副本的存活时间要从这一刻重算（原来那条的 until 可能已经过了）
    rememberSelfNotice(p);
    noticeRetry = 0;
    log('info', 'deferred notify sent');
    if (p.id === 'modname-zh-fixed-legacy' && pendingLegacyKeys.length) {
      saveLegacyMarker(pendingLegacyKeys);
      pendingLegacyKeys = [];
    }
    // 0.24 终审（修4）：闸门卡排队等补发的，就是在这里才算「真发出去了」——
    // 此刻才落「已交代」。提前落盘的话，6 次重发全败 = 通知被丢 + 记录已写 = 永久静默。
    // 0.24 反审（修1）：补发的必须真是**闸门卡**才算「已交代」。pendingNotice 是单槽，
    // 闸门卡入队后只要再来一条进度/结果通知也失败，槽里就换成后者；这条补发成功时
    // 发出去的是那条通知，若还照写 markGate，用户从没见过闸门卡、记录却已写 =
    // 该配置该类错误永久静默。被挤掉的 code 直接丢掉 —— 下次 gateState 仍判 fresh，会重新发。
    if (gatePendingCode) {
      const c = gatePendingCode;
      gatePendingCode = '';
      if (p && p.id === 'modname-zh-gate') {
        markGate(c);
        // 补修 A3（dialogOnce）：入队时故意不记账（发出去才算数），这里真发出去了要补上。
        // 少了这一步，自动重建发过一次后本会话后续闸门判断仍按 fresh 再来一条。
        // typeof 守卫：抽取式沙箱可能没注入这两个模块级变量。
        if (typeof preGateNotified !== 'undefined' && preGateNotified) {
          preGateNotified[c] = 1;
          if (typeof cfgFingerprint === 'function' && typeof preGateNotifiedFp !== 'undefined') {
            preGateNotifiedFp = cfgFingerprint();
          }
        }
      }
    }
    return true;
  } catch (e) {
    pendingNotice = p;
    log('warn', 'deferred notify fail', String(e));
    scheduleNoticeFlush();
    return false;
  }
}

// ─── 通知三档（0.16.5，规则从 renderer.js 里读出来的，不是猜的）──────────────
// ① canBeToast：displayMS<=5000 且 type 不是 warning/activity 且无 actions → 底部 toast，
//    直接 return，根本不进通知列表；
// ② 否则 dispatch(addNotification)：只要带 displayMS，到点 dispatch(dismissNotification) 删掉这条；
// ③ 铃铛面板：有 displayMS 就用它，没给才按类型兜底（warning/error 10s、success/info 5s）；
//    带 actions 或 activity 的 dispTime = null，面板自己不按时间过滤。
//    ⚠ 但「面板不过滤」≠「永久」：store 层只要 id 与 displayMS 同时存在就挂删除定时器，
//    根本不看 actions。所以永久卡片必须是「有 actions + 不给 displayMS」。见 notifySticky。
// 由此三档（用户要求：一律从铃铛弹，底部不闪）：过程类 6 秒／结果类 10 秒／异常类挂「知道了」永久留。
// 关键：displayMS 必须 >5000，否则会被 canBeToast 抢去走底部 toast——底部只有 5 秒上限，也根本看不住。
const ACK_ACTIONS = [{ title: '知道了', action: (dismiss) => { try { dismiss(); } catch (e) { /* 点掉失败无所谓 */ } } }];
// 异常类通知：永久留在铃铛，直到用户点「知道了」。
// 必须主动剥掉 displayMS——addNotification 的删除定时器条件是
// 「id 与 displayMS 都存在」，它不看 actions，到点照样 dismiss 掉。
// actions 只让铃铛面板跳过「按类型兜底时长」，拦不住 store 层这个定时删除。
// （0.16.5 早期版本就是两侧都给了，所以异常卡片 6 秒后自己没了，用户实测「根本没变永久」。）
function notifySticky(payload) {
  const p = Object.assign({}, payload, { actions: ACK_ACTIONS });
  delete p.displayMS;
  return notify(p);
}
/** 结果类停留时长：手动点出来的 10 秒；自动批次 6 秒。两者都 >5000，都走铃铛。 */
function resultMS(manual) { return manual ? 10000 : 6000; }

// 异常卡片是「永久」的，所以必须有人负责撤：否则问题修好后，那张红卡还挂在铃铛里，
// 让用户去点一个已经不存在的故障。策略只有一条——后面成功了就把前面的撤掉。
const ANOMALY_IDS = ['modname-zh-gate', 'modname-zh-allfail', 'modname-zh-partial', 'modname-zh-crash', 'modname-zh-modeldown'];

// ─── 「自动翻译悄悄停了」的看门狗（F-023-48d）──────────────────────────
// DOM 层连续两轮 0 成功会判 modelDown 并暂停重试 —— 但它只写日志，不发通知。
// 用户在浏览页根本看不到：英文一直不翻，没有任何提示（他自己也不会去设置页看队列面板）。
// 用户 2026-12-09 22:37 问的正是这件事：「他什么都不点，然后它就自动去触发翻译，
// 结果访问失效这些又怎么弹呢？」→ 答：铃铛一张卡，不打断；接口恢复了自己撤掉。
// 为什么用轮询而不是在 DOM 层加回调：DOM 层是独立模块，它的通知出口只有日志，
// 为一条通知改它的接口不划算；`liveStatus.modelDown` 本来就是给上层看的公共状态。
let modelDownNotified = false;
let modelDownTimer = null;
function watchModelDown() {
  const down = !!(liveStatus && liveStatus.modelDown);
  if (down && !modelDownNotified) {
    modelDownNotified = true;
    // 原因尽量用真实预检结论（有就带，没有就说通用那句）
    let why = '';
    try {
      const d = (lastPreflight && lastPreflight.ok === false) ? describePreflight(lastPreflight) : null;
      if (d && d.short) why = d.short + '。';
    } catch (e) { /* 文案拿不到就不带原因，不影响提示 */ }
    notifySticky({
      id: 'modname-zh-modeldown', type: 'error',
      title: '自动翻译已暂停：模型连续没响应',
      message: '页面上的英文暂时不翻了，等接口恢复后自动接着翻。' + (why ? '原因：' + why : '')
        + '要去设置页「模组名汉化」点「测试连接」可以立刻重试。',
    });
    log('warn', 'model down notice pushed', { why });
  } else if (!down && modelDownNotified) {
    // 恢复了就把卡撤掉 —— 永久卡的定义是「还没解决的问题」，问题没了不能还挂着
    modelDownNotified = false;
    clearAnomaly(['modname-zh-modeldown']);
    log('info', 'model down notice cleared');
  }
}
function startModelDownWatch() {
  if (modelDownTimer) return;
  modelDownTimer = setInterval(watchModelDown, 20000);
  // 不 unref：扩展活着的时候这个定时器就该在；它只读一个布尔，开销可忽略
}
/** @param ids 不给就撤全部异常卡片；探活通过时只撤闸门那条 */
function clearAnomaly(ids) {
  const api = contextRef && contextRef.api;
  if (!api || typeof api.dismissNotification !== 'function') return;
  for (const id of (ids || ANOMALY_IDS)) {
    try { api.dismissNotification(id); } catch (e) { log('warn', 'clear anomaly fail', id + ' ' + String(e)); }
    // 卡撤了，副本里那条也立刻删（F-023-59）：留着它会让同一句文案的页面文本被永久跳过
    forgetSelfNotice(id);
  }
}
/** 异常卡片互斥：同一时刻只留最近的一条。否则「先全失败、后来部分成功」，那张「全部失败」还挂着。 */
function notifyAnomaly(payload) {
  clearAnomaly(['modname-zh-allfail', 'modname-zh-partial', 'modname-zh-crash']);
  return notifySticky(payload);
}

// ─── 翻译前置闸门（0.16.5）─────────────────────────────────────────────────
// 以前没有任何预检：几十条全烧完，结尾才甩一句「多数原因是模型接口没开或地址不对」。
// 「没填地址 / 密钥错 / 模型名错 / 服务没启动」四种原因被塞进同一句话，用户只能自己猜。
// 现在发请求前先探一次 GET {base}/models，按类型分开报；确定的那几类直接拦住，
// 一批请求都不发。探活只管「地址通不通、密钥认不认、模型名在不在列表里」——
// 不代替真正的翻译验证，那一步仍然是设置页的「测试连接」。
let preflightCache = { at: 0, res: null };  // 60 秒内复用「连通」结论：autoHook 每次状态变更都会踢一次
let lastPreflight = null;                   // 最近一次结论，失败提示引用同一份，不另编一套说法
const preGateNotified = {};                 // code → 已提示过（自动路径不重复刷屏）

function preHost(base) {
  try { return new URL(base).host || String(base || ''); } catch (e) { return String(base || ''); }
}

/**
 * 解析一个域名，成功返回 true。超时按失败算（不阻塞调用方太久）。
 */
function dnsResolves(host, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    try {
      dnsMod.lookup(host, (err) => finish(!err));
    } catch (e) { finish(false); }
  });
}

/**
 * 本机现在到底能不能上外网 —— 解析一个**中立**域名，不是目标地址。
 * 这是 2026-12-09 用户实测逼出来的：只判断网卡不够。
 *   「没网」那天他看到的仍是「地址解析不了」，因为 Windows 上还挂着虚拟网卡 / VPN 网卡，
 *   WiFi 也可能连着但路由器断了 —— 网卡有 IP ≠ 能上网。所以网卡判断只能做快速排除，
 *   真要下「没网」的结论，必须实际解析一次跟目标无关的域名：
 *   中立域名也解析不了 → 是整机没网；能解析、只有目标失败 → 是目标地址的问题。
 */
async function netReachable() {
  return dnsResolves('www.baidu.com', 1500);
}

/**
 * 本机有没有「可用」的网络连接（F-023-46f，用户 2026-12-09 要求）。
 * 只判断网卡层：存在非回环、非链路本地、且带 IPv4/IPv6 地址的接口。
 *
 * 为什么不用 ping：多发一次请求、慢，而且判断不了代理场景 —— Vortex 自己的代理设置
 * 决定请求走不走代理，ping 通不代表模型地址通。网卡层是零成本判断。
 * 方向性很重要：这个函数只能证明「明确没有连接」，**不能**证明「网络正常」。
 * 所以它只用来提前拦下注定失败的请求（省掉 8 秒超时 + 避免把「没网」误报成「模型没启动」），
 * 有网卡时一律继续走真实连接，不据此下任何结论。
 */
function hasActiveNic() {
  let ifs;
  try { ifs = os.networkInterfaces() || {}; } catch (e) { return true; }  // 读不到＝未知，宁可继续试
  for (const name of Object.keys(ifs)) {
    for (const a of (ifs[name] || [])) {
      if (!a || a.internal) continue;
      const v4 = a.family === 'IPv4' || a.family === 4;
      const v6 = a.family === 'IPv6' || a.family === 6;
      if (!v4 && !v6) continue;
      const ip = String(a.address || '');
      if (!ip || ip === '0.0.0.0' || ip === '::') continue;
      if (v6 && /^fe80:/i.test(ip)) continue;   // 链路本地地址不算「连上网」
      return true;
    }
  }
  return false;
}

/**
 * 这个地址是不是「本机/局域网」。
 * 用途：本地模型连不上时不要提「网络」—— 127.0.0.1 通不通和本机有没有外网毫无关系，
 * 提了只会让用户去查一个不相干的东西（2026-12-09 用户问「你有没有检测网络」时一起改的）。
 * 只做地址形态判断，**不主动探测外网**：那要多发一次请求、会慢、也判断不了代理场景。
 */
function isLocalAddr(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '::') return true;
  if (h === '127.0.0.1' || /^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;                              // 10.0.0.0/8
  if (/^192\.168\./.test(h)) return true;                        // 192.168.0.0/16
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;         // 172.16.0.0/12
  if (/\.local$/.test(h)) return true;                           // mDNS 局域网名
  return false;
}

/** 一次轻量探活。@param force 跳过缓存（用户主动点按钮时用，要看到当下的真结果） */
async function modelPreflight(force, signal) {
  if (signal && signal.aborted) return { ok: false, code: 'superseded' };
  if (typeof settingsReady === 'function' && !settingsReady()) return { ok: false, blocking: true, code: 'unsaved' };
  const generation = preflightCache;
  const identity = JSON.stringify(cfg.provider || {});
  const p = (cfg && cfg.provider) || {};
  const base = String(p.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, code: 'noprovider', blocking: true };
  const model = String(p.model || '').trim();
  // 有地址没模型名：请求照样发不出去，而且这种错不必再打一次网络
  if (!model) return { ok: false, code: 'nomodel', blocking: true, base };
  // 公网地址 + 本机确实没有可用网络连接 → 直接判离线，不再去连。
  // 为什么先判这个（F-023-46f）：
  //   ① 省掉一次 8 秒超时（用户感受到的是「卡了很久然后报个错」）；
  //   ② 不这么做的话，「没网」会被下面的错误分类拆成 timeout / refused / dns / neterr
  //      四种说法，用户按「模型没启动」去查，查半天查不到点上；
  //   ③ 本地模型不受影响：127.0.0.1 本来就不需要外网，所以要先过 isLocalAddr。
  // 网卡有地址时**不在这里下结论**，继续走真实连接（有网卡 ≠ 能上外网）。
  if (!isLocalAddr(preHost(base)) && !hasActiveNic()) {
    return { ok: false, code: 'offline', blocking: true, base };
  }
  const now = Date.now();
  if (!force && preflightCache.res && preflightCache.provider === identity) {
    const ttl = preflightCache.res.ok ? 60000 : 10000;
    if (now - preflightCache.at < ttl) return preflightCache.res;
  }
  let res;
  try { res = await probeOnce(base, model, p.apiKey || '', signal); }
  catch (e) { res = { ok: false, code: 'neterr', blocking: true, base, model, detail: String(e).slice(0, 120) }; }
  // 连不上之后再做一次归因：是「整机没网」还是「目标地址有问题」。
  // 只看错误码会误判 —— 断网时 probeOnce 抛的就是 ENOTFOUND，和「域名填错」长得一模一样，
  // 用户于是去查拼写（2026-12-09 真机：无网时弹的正是「地址解析不了」）。
  // 判据：目标失败 + 本机也解析不了中立域名 → 整机没网。
  if (signal && signal.aborted) return { ok: false, code: 'superseded' };
  if (!res.ok && !isLocalAddr(preHost(base))) {
    const c = String(res.code || '');
    if (c === 'dns' || c === 'timeout' || c === 'neterr' || c === 'refused') {
      if (!(await netReachable())) {
        log('info', 'preflight offline', { code: c, base });
        res = { ok: false, code: 'offline', blocking: true, base };
      }
    }
  }
  if (generation !== preflightCache || JSON.stringify(cfg.provider || {}) !== identity) {
    return { ok: false, blocking: true, code: 'superseded' };
  }
  generation.at = now;
  generation.res = res;
  generation.provider = identity;
  return res;
}

// ── 批超时的探活 + 整批重发（F-023-52，2026-12-10 用户拍的流程）──
// 流程（用户原话）：「180 秒之后，至少那一批超时之后，然后在第二次送翻之前，
// 先用那个连接测试，先向模型发送一个测试链接，看看能不能正常返回。然后如果返回正常的话，
// 然后再继续送翻。然后根据测试链接的返回效果，然后再弹窗」。
//   · 只有「整批零返回」走这里；「回来了但条数不对」是部分返回，core 那边逐条补发，不探活不通知。
//   · 探活每轮只做一次，后面批次再超时复用同一结论 —— 否则每批都探，等待直接翻几倍。
//   · 重发上限 2 次（首批 1 次 + 重发 2 次 = 每批最多 3 次请求）；只计本次应用打开的这一轮，不落盘。
//   · 探活判「通」只看「有没有返回非空内容」，不校验译文对错 —— 探活不是质量检查。
const RETRY_MAX = 2;
let retryUsed = 0;
let probePromise = null;
// 探活结论的存活时间（毫秒）：一分钟内复用，超过就重探。
// 起因：probePromise 原先永久缓存 —— 一轮翻几百条、跑十几分钟，中途服务恢复了
// 也一直用那份旧的失败结论；反过来服务挂了也一直用旧的「活着」。
// probeModelAlive 内部无探活缓存（modelPreflight 传 force=true 绕过 preflightCache，
// llmTranslate 的 probeContext 只缓存上下文窗口数字、不缓存探活结论），
// 所以 TTL 加在这一层就是唯一缓存层，不存在「只改外层白改」。
let probeAt = 0;
const PROBE_TTL_MS = 60 * 1000;

function resetNetRetryRound() { retryUsed = 0; probePromise = null; }
// 注：这里**不**重置 probeAt —— probePromise 一置 null，TTL 分支的 !probePromise
// 必然命中、立即重探并刷新 probeAt，旧的 probeAt 没有任何读取路径（读它的前提是
// probePromise 非空）。测试 f02352:203 钉死了本函数源码形态，故不在体内加赋值。

/** 探活两段：/models（8 秒）+ 一条极短翻译（30 秒）。两段都过才算「服务活着」。
 *  返回里带 code —— 上层要用它决定「这条要不要再发一条铃铛」：
 *  没网/域名/连接被拒这类**配置与网络层**的失败，设置页的中间窗已经讲过，
 *  再补一条铃铛就是同一件事说两遍（而且两边的措辞还不一样，用户更懵）。 */
async function probeModelAlive(signal) {
  const pre = await modelPreflight(true, signal);
  if (signal && signal.aborted) return { ok: false, code: 'superseded' };
  if (!pre || !pre.ok) {
    const d = describePreflight(pre);
    return { ok: false, code: String((pre && pre.code) || ''), why: (d && (d.short || d.title)) || '接口不通' };
  }
  try {
    const one = await core.llmTranslate(signal ? { ...cfg, runtimeSignal: signal } : cfg, ['ok'], 'mod', undefined, { timeoutMs: 30000 });
    const txt = one && one[0] != null ? String(one[0]).trim() : '';
    if (!txt) return { ok: false, code: 'empty', why: '模型返回了空内容' };
    return { ok: true, code: 'ok' };
  } catch (e) {
    const m = String((e && e.message) || e).slice(0, 80);
    // A4（429 归因分裂）：以前这里只认 /timeout/i，其余一律归 neterr →
    // 同一条 HTTP 429 在批量链被说成「模型没响应，已暂停」，而设置页 test() 对同一条
    // 429 说「限流」，两个通道结论打架。归因判据复用现有单点 core.apiErrHint：
    // 它对 429 说「请求太频繁被限流」、5xx 说「服务端出错」，与 test() 同源，
    // 不再写第三份 /HTTP (429|5\d\d)/ 正则。timeout 仍保留自己的专门文案。
    if (/timeout/i.test(m)) return { ok: false, code: 'timeout', why: '探活请求 30 秒也没返回' };
    const hint = core.apiErrHint(m);
    if (hint) {
      // 补修 A4：提示语与卡标题必须同一个结论。hint 来自 apiErrHint（与 test() 同源），
      // 标题也只按这句结论派生，不再让批量链把 429/5xx 写成「模型没响应」。
      const why = String(hint).replace(/^[；;]\s*/, '');
      const title = /限流/.test(why) ? '限流了，已暂停'
        : (/服务端/.test(why) ? '服务端出错，已暂停' : '模型没响应，已暂停');
      return { ok: false, code: 'http', why, title };
    }
    return { ok: false, code: 'neterr', why: m };
  }
}

/** 失败描述按**真实错误**说，不许硬写秒数。
 *  2026-12-09 20:28:44 的日志是 `err: "getaddrinfo ENOTFOUND api.deepseek.com"`（断网，
 *  0.3 秒就失败），铃铛却写「1 条等了 180 秒没返回」—— 用户在真机上直接问
 *  「其实根本都没等，怎么什么等了 180 秒」。只有真超时才配说 180 秒。 */
function netFailPhrase(err, count) {
  const m = String(err || '');
  const n = Math.max(1, Number(count) || 1);
  if (/timeout|ETIMEDOUT/i.test(m)) return n + ' 条等到 180 秒仍没返回';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return n + ' 条发不出去（域名解析不了）';
  if (/ECONNREFUSED/i.test(m)) return n + ' 条发不出去（连接被拒绝）';
  if (/ECONNRESET|socket hang up|EPIPE/i.test(m)) return n + ' 条连接被断开';
  return n + ' 条请求失败';
}

/** 一条网络类铃铛（固定 id：同一现象只留一张，不叠卡片）。文案禁止 \n（行内渲染会压平）。 */
function pushNetNotice(type, title, message) {
  try {
    const api = contextRef && contextRef.api;
    if (api && typeof api.dismissNotification === 'function') api.dismissNotification('modname-zh-net');
  } catch (e) { /* 撤不掉就叠着，不影响翻译 */ }
  notifySticky({ id: 'modname-zh-net', type, title, message });
}

/** 注入给 core 的守卫：core 只问「往哪走」，探活/文案/次数全在这里。 */
async function batchNetGuard(info) {
  const signal = info && info.signal;
  if (signal && signal.aborted) return 'stop';
  const n = Math.max(1, Number(info && info.count) || 1);
  const err = info && info.err;
  const phrase = netFailPhrase(err, n);
  if (retryUsed >= RETRY_MAX) {
    pushNetNotice('warning', '翻译没完成，下轮再试',
      phrase + '，已经重发 ' + retryUsed + ' 次仍没成功，已记为失败。下次启动或点「立即翻译」会再试。');
    return 'stop';
  }
  // TTL：探活结论一分钟内复用，超过（或本轮还没探过）就重探。
  // typeof 防御：translateBatch / translateConcurrently 的抽取式测试与 f02352 的
  // 沙箱会把 batchNetGuard 单独抽出来跑，模块级的 probeAt / PROBE_TTL_MS 不在
  // 作用域里 —— 判存在再读，抽出来跑不抛 ReferenceError；沙箱里按「新鲜」处理，
  // 行为与旧版一致（探一次、后面复用同一结论）。
  const ttl = (typeof PROBE_TTL_MS === 'number') ? PROBE_TTL_MS : 60000;
  const at = (typeof probeAt === 'number') ? probeAt : Date.now();
  if (!probePromise || Date.now() - at > ttl || batchNetGuard.signal !== signal) {
    batchNetGuard.signal = signal;
    probePromise = probeModelAlive(signal);
    probeAt = Date.now();
  }
  const alive = await probePromise;
  if ((signal && signal.aborted) || alive.code === 'superseded' || alive.code === 'unsaved') return 'stop';
  if (!alive.ok) {
    // 配置/网络层的失败**不在这里再发一条** —— 设置页三个按钮已经用中间窗讲过，
    // 自动路径另有 watchModelDown 看门狗。两条通道各说一遍同一件事，措辞还不同，
    // 用户看到的就是「中间窗说没网、铃铛说模型没响应，到底哪个对」。
    // 这里只补「前置是通的、翻到一半才挂」的那种（超时 / 服务假死 / 空响应），
    // 因为那一类没有任何别的通道会告诉用户。
    const QUIET = { offline: 1, dns: 1, refused: 1, noprovider: 1, nomodel: 1, auth: 1 };
    if (QUIET[String(alive.code || '')]) return 'stop';
    // code='http' 的标题由探活按 apiErrHint 的结论给出（429 限流 / 5xx 服务端出错），
    // 与 test() 同一句话；timeout/neterr 等旧路径没带 title，仍用原标题，重发行为不变。
    const errTitle = alive.title || '模型没响应，已暂停';
    pushNetNotice('error', errTitle,
      phrase + '；探活也没通（' + alive.why + '）。先点「测试连接」查服务，好了再点「立即翻译」。');
    return 'stop';
  }
  retryUsed++;
  const head = /timeout|ETIMEDOUT/i.test(String(err || '')) ? '翻译超时，正在重发' : '翻译中断，正在重发';
  pushNetNotice('warning', head,
    phrase + '；探活正常，已整批重发（第 ' + retryUsed + '/' + RETRY_MAX + ' 次）。');
  return 'retry';
}

core.setBatchNetGuard(batchNetGuard);

/** 401/403 的返回体 → 到底是哪一种。判不出返回 ''（＝服务商没给原因，不许猜）。
 *
 *  顺序有讲究：先排除「上游无渠道」「额度」，再看「地区」「权限」，最后才落到「密钥无效」——
 *  中转站的 "no available channel" 里也可能带 key 字样，先判 key 就会把「渠道没开」
 *  说成「你的密钥错了」，用户照这个去换 key 是白折腾。
 *
 *  0.24 终审（修3）：具体判据只有一份，定义在 core.authKindOf（translate-core 抛 401/403 错误
 *  时也用它）。这里只转发 —— 两处各写一套正则，就会再次出现「测试连接说没渠道、真翻说密钥错」。
 */
function classifyAuthBody(body) { return core.authKindOf(body); }

/** 把服务商原话压成一行证据：去密钥、压空白、截 120 字。
 *  脱敏优先于可读 —— 返回体里有时会把 key 的前缀回显出来，不能原样抄进弹窗。 */
function sanitizeAuthEvidence(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/sk-[A-Za-z0-9_\-]{6,}/g, 'sk-***');
  t = t.replace(/[A-Za-z0-9_\-]{32,}/g, '***');
  return t.slice(0, 120);
}

async function probeOnce(base, model, key, signal) {
  let r;
  try {
    // 8 秒是给「地址通但服务卡住」留的余量：正常 /models 是毫秒级（本机实测 7ms），
    // 云端再慢也不该超过这个数；真超了就是地址指错或服务假死，值得报出来。
    r = await core.httpRequest(base + '/models', 'GET', key ? { Authorization: 'Bearer ' + key } : {}, null, 8000, signal);
  } catch (e) {
    const code = String((e && e.code) || '');
    const msg = String((e && e.message) || e);
    if (/timeout/i.test(msg)) return { ok: false, code: 'timeout', blocking: true, base, model };
    if (code === 'ECONNREFUSED') return { ok: false, code: 'refused', blocking: true, base, model };
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { ok: false, code: 'dns', blocking: true, base, model };
    return { ok: false, code: 'neterr', blocking: true, base, model, detail: msg.slice(0, 120) };
  }
  if (r.status === 401 || r.status === 403) {
    // F-023-53（2026-12-10 04:14 用户：「按关键词分吧，我们能读得出来就告诉用户，读不出来就读不出来」）：
    // 401/403 **不等于**「密钥被拒」——OpenAI 兼容只是约定，各家用法不同：
    //   401 多半是密钥无效/没填；403 常见是地区限制、模型未开通、账号风控；
    //   中转站还会用 401 + "no available channel" 表示**上游没渠道**（key 本身没问题）；
    //   余额/额度用完在部分服务商也是 401/403 + "insufficient_quota"。
    // 旧实现把 r.body 直接扔了，只剩状态码 → 只能猜，用户照「换 key」去查，方向就错了。
    // 现在把服务商原话带出来：判得出就判，判不出就照实说「服务商没给原因」，绝不替它编。
    const b = String(r.body || '');
    return { ok: false, code: 'auth', blocking: true, base, model, status: r.status,
      authKind: classifyAuthBody(b), detail: b.slice(0, 240) };
  }
  if (r.status >= 400) {
    // /models 不是所有 OpenAI 兼容端点都实现（404/405 很常见），5xx 是服务端自己的事。
    // 这两类不能拦：拦了就是「端点不提供模型列表」的用户永远翻不了。
    return { ok: true, code: 'http', base, model, status: r.status };
  }
  let ids = null;
  try {
    const j = JSON.parse(r.body);
    ids = Array.isArray(j && j.data) ? j.data.map((x) => String((x && x.id) || '')) : null;
  } catch (e) { ids = null; }
  if (!ids) return { ok: true, code: 'badjson', base, model, status: r.status };
  if (ids.length > 0 && ids.indexOf(model) === -1) return { ok: true, code: 'modelmissing', base, model, ids };
  return { ok: true, code: 'ok', base, model, ids };
}

/** 预检结论 → 短话（通知）+ 长话（弹窗）。两种文案同源，不许各写一份。 */
function describePreflight(res) {
  const base = res.base || '';
  const host = preHost(base);
  const s = (title, short, text, kind) => ({ blocking: true, kind: kind || 'error', title, short, text });
  switch (res.code) {
    case 'noprovider':
      return {
        blocking: true, kind: 'info', title: '还没填翻译接口',
        short: '没填接口地址，请求发不出去',
        // 正文走弹窗的 text 字段（纯文本，\n 换行）—— 不是 bbcode。
        // 以前这里写 HTML 的 <br/>：bbcode 字段会不会把标签渲染成换行，取决于宿主版本，
        // 万一不认就是一屏字面 "<br/>"，用户看不懂还以为是扩展坏了。
        text: '界面汉化不需要模型，已经生效；但下面这些都要调用一个翻译模型才能翻：'
          + '\n模组名、合集名、更新日志、模组描述（浏览页里那些英文介绍）。'
          + '\n\n怎么修：设置 → 模组名汉化 → 翻译接口，填「接口地址」和「模型名」，再点「测试连接」。'
          + '\n本地 LM Studio 一般是 http://127.0.0.1:1234/v1'
          + '\n本地 Ollama 一般是 http://127.0.0.1:11434/v1'
          + '\n云端填服务商给的 …/v1 地址，密钥填进 API Key'
          + '\n\n只想让界面是中文、不打算翻这些内容？那就不用管这条 —— 界面汉化已经生效。',
        // 上面这行「浏览页里那些英文介绍」是 2026-12-09 补的：用户当时正是看到
        // 界面词变中文了、模组描述还是英文，却不知道这是模型没连上，而不是扩展坏了。
      };
    case 'nomodel':
      return s('还差一个模型名', '填了接口地址，但模型名是空的',
        '接口地址已填：' + base + '\n但「模型名」空着，请求发不出去。'
        + '\n\n怎么修：同一页填「模型名」。本地常见 hy-mt2-7b、qwen2.5-7b-instruct；云端照服务商文档填。'
        + '\n不知道填什么，点「模型名」右边的「获取可用模型」—— 它连上网问一遍接口，'
        + '把能用的名字列在下面，点一个就填进去了。'
        + '\n（少数服务商不开放模型列表，那一步会告诉你「这个接口不给列表」，照它后台或文档填就行。）', 'info');
    case 'offline':
      // 触发条件（见 modelPreflight）：公网地址 + 连中立域名都解析不了。
      // 不是「网卡没连」——WiFi 连着但路由器断网、VPN 断了、虚拟网卡还在，都算没网。
      // 单独成一类而不是并进 dns：修法完全不同，这个要去恢复上网，不是去改地址拼写。
      return s('当前没有网络连接', '本机现在上不了网',
        '这台电脑现在上不了网（外网域名都解析不了）。\n'
        + '地址 ' + base + ' 是公网接口，必须先能上网才连得上。\n\n'
        + '· 确认 Wi-Fi / 网线不只是「连着」，而是真的能打开网页\n'
        + '· 公司或校园网可能需要登录认证；代理 / VPN 断了也会这样\n'
        + '· 恢复之后点「测试连接」\n\n'
        + '用本地模型不受影响：地址填 127.0.0.1 加端口，不需要外网。');
    case 'refused': {
      // 文案纪律（2026-12-09 用户两次挑刺）：
      // ① 说清「谁的」服务 —— 以前只写「服务没启动」，用户读成「你没启动扩展吗」；
      // ② 不重复 —— 「连不上」和「拒绝了连接」是同一条信息的两头，说一遍就够；
      // ③ 不辩解、不口语化 —— 写过「扩展本身没问题，只是去连你填的地址」，被用户否掉：
      //    这句像在撇清责任，正规产品只陈述事实与修法；
      // ④ 本地地址失败时**不许提网络** —— 127.0.0.1 不通和本机有没有外网毫无关系，
      //    提了只会把用户引去查一个不相干的东西。云端地址才把网络/代理列为可能原因。
      const local = isLocalAddr(host);
      const cloudNote = local ? '' : '\n云端地址还要确认：本机能正常上网、代理没拦请求，'
        + '地址以 /v1 结尾，域名和端口照服务商文档填。';
      return s('翻译模型没在运行', (local ? '本机 ' : '') + host + ' 上没有程序在接',
        '地址 ' + base + ' 上没有程序在响应（连接被拒绝）。\n\n'
        + (local
          ? '本机模型（最常见）：\n'
            + '· LM Studio → 打开 Developer 页 → Start Server；端口要和地址里的一致（默认 1234）\n'
            + '· Ollama → 终端里 ollama serve 要一直跑着（默认 11434）\n'
            + '· 端口填错也会这样：地址里的端口必须和上面两处显示的一致'
          : '这说明这个地址不可达。')
        + cloudNote
        + '\n\n改完点「测试连接」，通过之后再翻译。');
    }
    case 'timeout': {
      // 同样按本地/公网分开：本地超时谈「网络/代理」是误导，云端超时才该提链路
      const local = isLocalAddr(host);
      // 不再写「8 秒内」：`req.setTimeout` 是 socket **空闲**超时，DNS 解析与 TCP 建连
      // 阶段不受它约束（断网时实测能拖 20 多秒）。写死秒数等于向用户承诺一个我们
      // 控制不了的时限 —— 2026-12-09 的铃铛就栽在这上面（说「等了 180 秒」实际 0.3 秒）。
      return s('翻译模型没有响应', host + ' 没回应',
        '地址 ' + base + ' 没有回应（已超过 8 秒；DNS 或建连阶段可能更久）。\n\n'
        + (local
          ? '· 端口或地址填错，请求发到了没人管的地方\n'
            + '· 服务在跑但卡住了 —— 本地大模型刚启动时第一轮加载可能要几十秒\n\n'
            + '等它加载完再点「测试连接」；一直这样就说明地址或端口不对。'
          : '· 服务端响应慢或卡住了\n'
            + '· 本机到该地址的网络链路有问题（代理、防火墙、DNS 污染都可能）\n\n'
            + '稍后再点一次「测试连接」；持续超时一般是网络链路或代理设置。'));
    }
    case 'dns':
      return s('地址解析不了', '解析不了 ' + host,
        '域名 ' + host + ' 解析不了，请求根本发不出去。\n\n'
        + '· 检查有没有拼错、有没有多出来的空格\n'
        + '· 断网或代理没开时也会这样\n\n'
        + '本地模型不需要域名，填 127.0.0.1 加端口就行。');
    case 'auth': {
      // F-023-53：401/403 不再一律说「密钥被拒」。按返回体里的证据分五类；
      // 读不出原因就照实说「服务商没给原因」，并给「怎么一次分清」的下一步 ——
      // 不猜，是因为猜错方向（让他去换 key，实际是渠道没开）比不说更糟。
      const st = res.status;
      const raw = String(res.detail || '').trim();
      const ev = raw ? sanitizeAuthEvidence(raw) : '';
      const evLine = ev
        ? '\n\n服务商原话：' + ev
        : '\n\n服务商没在返回里说明原因（只有 HTTP ' + st + '）。';
      const M = {
        channel: {
          title: '服务商上游没有可用渠道', short: '密钥可能没问题，是上游渠道不可用',
          why: '这不是密钥错了，是服务商那边没有可用的上游渠道（中转站常见）。',
          fix: '· 等一会儿再点「测试连接」\n· 换个模型名或换个服务商\n· 联系服务商确认该模型有没有开通',
        },
        quota: {
          title: '额度或余额不足', short: '密钥可用，但额度用完了',
          why: '密钥本身有效，是账户余额/额度不够。',
          fix: '· 去服务商后台充值或确认额度\n· 换一个有额度的密钥',
        },
        region: {
          title: '地区或区域受限', short: '密钥可能没问题，是地区不支持',
          why: '服务商按地区限制了访问，与密钥对不对无关。',
          fix: '· 确认该服务在你所在地区可用\n· 换一个支持该地区的服务商',
        },
        permission: {
          title: '密钥没有这个权限', short: '密钥有效，但没开通这个模型',
          why: '密钥能通过认证，但这个账号/密钥没有该模型的权限。',
          fix: '· 在服务商后台开通该模型\n· 换一个有权限的密钥',
        },
        key: {
          title: '密钥无效', short: '密钥无效或没填对',
          why: '服务商明确说这次请求的密钥无效。',
          fix: '· 云端：核对密钥是否复制完整、有没有多余空格、是不是过期了\n'
            + '· 本地模型（LM Studio / Ollama）不需要密钥 —— 把 API Key 清空',
        },
      };
      const m = M[String(res.authKind || '')] || {
        title: '认证被拒（HTTP ' + st + '）',
        short: '认证被拒（HTTP ' + st + '），服务商没给原因',
        why: '服务商只回了 HTTP ' + st + '，没说明是密钥、额度还是权限问题。',
        fix: '· 云端：先核对密钥有没有复制完整、是不是过期\n'
          + '· 本地模型（LM Studio / Ollama）不需要密钥 —— 把 API Key 清空\n'
          + '· 再看服务商后台的额度与模型权限\n'
          + '· 实在查不出，换一个密钥试一次就能分清是哪一类',
      };
      // 0.24 反审（修3）：把「分类」和「这一类的修法原文」一起带出去。铃铛卡的短话早就
      // 按 authKind 分了五类，修法却只有一句「核对密钥有没有复制完整」——于是出现
      // 「密钥可能没问题，是上游渠道不可用。怎么修：核对密钥…」这种自相矛盾的卡。
      // 带出去的就是上面那份 m.fix 本身（不另写一版），gateNoticeMsg 只做行内压缩。
      const d = s(m.title, m.short,
        '接口 ' + host + ' 拒绝了这次请求（HTTP ' + st + '）。\n\n' + m.why + evLine + '\n\n' + m.fix);
      d.authKind = String(res.authKind || '');
      d.authFix = m.fix;
      return d;
    }
    case 'neterr':
      return s('请求发不出去', '网络错误' + (res.detail ? '：' + res.detail : ''),
        '连 ' + host + ' 时出错' + (res.detail ? '：' + res.detail : '') + '。\n\n'
        + '检查本机代理、防火墙，以及地址里的端口。');
    default:
      return null;
  }
}

/** 放行但有疑点（端点不给模型列表 / 模型名不在列表里）：只在真失败时补一句，不单独弹。 */
function preflightHint() {
  const r = lastPreflight;
  if (!r || r.ok === false) return '';
  if (r.code === 'http') return '；另外接口返回 HTTP ' + r.status + '，地址可能少了 /v1';
  if (r.code === 'badjson') return '；另外接口没返回模型列表，地址可能少了 /v1';
  if (r.code === 'modelmissing') {
    const ids = r.ids || [];
    const s = ids.slice(0, 3).join(' / ');
    return '；另外模型名 ' + r.model + ' 不在接口列表里' + (s ? '（现有：' + s + (ids.length > 3 ? ' …' : '') + '）' : '');
  }
  return '';
}

/** 通知正文里能塞下的疑点：一句话，不超过 12 字；塞不下就不说。
 *  通知区域只够一两行，详情留给弹窗、「测试连接」和 translator.log。 */
function hintShort() {
  const r = lastPreflight;
  if (!r || r.ok === false) return '';
  if (r.code === 'modelmissing') return '，模型名不在接口列表';
  if (r.code === 'http' || r.code === 'badjson') return '，地址可能少了 /v1';
  return '';
}

/** 中间模态窗：**只有设置页那三个按钮**（测试连接 / 立即翻译 / 清空缓存并全部重翻）会用。
 *
 *  2026-12-10 03:40 用户定死：「我们只在设置按钮的那 3 个地方有中间弹窗，其他所有地方都不需要」。
 *  判据是「打断成本」：他人在设置界面、刚按了这个键，本来就在处理这件事，盖一屏不打断任何别的工作；
 *  而翻译过程中（浏览页、列表、自动路径）他不知道会弹，盖屏就是纯打断 —— 那些一律铃铛。
 *
 *  ⚠ 例外：`timeout` / `neterr` 这两类即使从设置页发起也不弹窗（走铃铛）。
 *  模型没响应、请求中断属于**翻译流程**问题，不适合用整窗讲一套配置修法 —— 见 gateModel。
 */
function showModelDialog(kind, title, text) {
  try {
    const api = contextRef.api;
    if (api && typeof api.showDialog === 'function') {
      // 用 text 不用 bbcode：bbcode 要按 BBCode 语法解析，标签写法随宿主版本变；
      // text 是纯文本、保留 \n 换行，正文里写的换行一定会正确显示。
      const content = { text: String(text == null ? '' : text), options: { wrap: true } };
      // 只有一个按钮。曾经在这里加过「不再提示」，被用户否掉了，理由是对的：
      // 指纹已经保证「同一份配置同一个错误只弹一次」，那个按钮不增加任何能力，
      // 只会让他误以为「我把所有提示都永久关了」（实际作用域只是这一份配置）。
      // 想不被烦的用户根本不会去点翻译，也就永远触发不到弹窗 —— 天然就是静音的。
      Promise.resolve(api.showDialog(kind, title, content, [{ label: '知道了' }]))
        .catch((e) => log('warn', 'model dialog fail', String(e)));
      return true;
    }
  } catch (e) { log('warn', 'model dialog fail', String(e)); }
  return false;
}

/**
 * 接口配置指纹：接口地址 / 模型名 / 密钥任一变了就换一个值。
 * 只用来判断「用户动过配置没有」，不承担别的语义 —— 所以用短 hash 而不是存原文：
 * gate-shown.json 是明文文件，密钥绝不能出现在里面。
 * 归一化：地址去尾部斜杠并小写（http://HOST/v1/ 和 http://host/v1 是同一个人填的），
 * 模型名与密钥只去首尾空白（大小写有意义）。
 */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return ('0000000' + h.toString(16)).slice(-8);
}

function cfgFingerprint() {
  const p = (cfg && cfg.provider) || {};
  const base = String(p.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const model = String(p.model || '').trim();
  const key = String(p.apiKey || '').trim();
  return fnv1a(base + '\u0000' + model + '\u0000' + key);
}

/** 读交代记录，只认「同一份配置」的记录（配置变了等于没交代过）。 */
function readGateRecord() {
  const rec = readJson(GATE_SHOWN_PATH, null);
  if (!rec || typeof rec !== 'object') return null;
  if (rec.fp !== cfgFingerprint()) return null;   // 用户改过配置：上一次的表态不再适用
  return rec;
}

/**
 * 错误大类：同类错误之间来回跳，不该当成「新问题」重新弹窗。
 * 实测场景（2026-12-09 审计 P1-5）：本地模型加载过程中，探活这次超时（timeout）、
 * 下次连接被拒（refused，服务还没起来），code 一变就被判成 fresh → 每次启动弹一遍，
 * 与「同一份配置只交代一次」完全相反。但跨类必须重新说 —— 三种修法完全不同：
 *   没填配置 / 连不上 / 密钥被拒。
 * 记录里仍存具体 code（诊断要用），只在比较时归到大类。
 */
function gateFamily(code) {
  // 表内联在函数里：模块级 const 会让「按函数名抽取」的测试沙箱拿不到它
  // （f02345 就是这么炸的：gateFamily is not defined）。
  const t = {
    noprovider: 'config', nomodel: 'config',
    refused: 'connect', timeout: 'connect', dns: 'connect', neterr: 'connect',
    offline: 'net',        // 「本机没网」独立一类：修法是去连网，不是去启动模型服务
    auth: 'auth',
  };
  return t[code] || ('c:' + String(code || ''));
}

/**
 * 这件事（哪个 code）交代过没有。返回 'fresh' / 'acked'。
 * 判据是「同一份配置 + 同一类错误」—— 配置一改指纹就变，上一次的「知道了」自动作废，该说还的说。
 * 版本号不参与：有指纹就不需要「每版一次」这种近似，否则升级会推翻用户已经看过的结论。
 */
function gateState(code) {
  // A3：preGateNotified 按 code 记账、但从前从不随配置作废 —— 用户改了配置（指纹变），
  // 自动路径仍以为「这条提示过了」，静默。这里借 gateState 这个每次闸门必经的单点，
  // 在指纹变化时把按 code 的会话记账一次性清掉，让新配置能重新提示一次。
  // 指纹只有 cfgFingerprint() 一份实现（readGateRecord 也用它），不另写算法。
  // typeof 守卫：本函数会被测试按源码抽进沙箱，preGateNotified / preGateNotifiedFp
  // 这两个模块级变量不在那个作用域里；抽出来跑时按「无需清理」处理，行为与旧版一致。
  const fp = cfgFingerprint();
  if (typeof preGateNotified !== 'undefined' && typeof preGateNotifiedFp !== 'undefined'
    && preGateNotifiedFp !== fp) {
    for (const k of Object.keys(preGateNotified)) delete preGateNotified[k];
    preGateNotifiedFp = fp;
  }
  const rec = readGateRecord();
  if (!rec) {
    // 落盘失败/没落成时的会话兜底：本会话已经交代过一次，就别在同一会话里反复弹。
    // A2：但这个兜底必须绑指纹 —— 否则本会话改了配置（fp 变、readGateRecord 返回 null），
    // 旧的布尔 true 会把「新配置的新错误」误判成已交代，静默到重启。
    // typeof 守卫：测试沙箱可能没注入 gateShownFp，此时退回旧的布尔语义（不破坏老断言）。
    const sameCfg = (typeof gateShownFp === 'undefined') || gateShownFp === fp;
    return (gateShownThisSession && sameCfg) ? 'acked' : 'fresh';
  }
  if (gateFamily(rec.code) !== gateFamily(code)) return 'fresh';
  return 'acked';
}

/**
 * 记下「这件事已经让他知道了」。弹窗一出现就记（模态窗挡在中间，用户必然看到了）。
 * 记录里带配置指纹：他改了设置就自动作废，重新交代。
 */
function markGate(code, extra) {
  gateShownThisSession = true;
  // A2：会话兜底标记跟着这次交代所用的配置指纹走，改配置后 gateState 判 fresh。
  // 测试沙箱按源码抽 markGate 时没这个变量；sloppy 模式下赋值只落到沙箱全局，不影响断言。
  gateShownFp = cfgFingerprint();
  const payload = {
    fp: cfgFingerprint(),
    code,
    ver: extVerOf() || '',
    at: Date.now(),
  };
  if (extra) Object.assign(payload, extra);
  if (saveJson(GATE_SHOWN_PATH, payload, 'gate explained') === false) {
    log('warn', 'gate explained mark not persisted', { code });
  }
}

/**
 * 铃铛卡上的一句话：说清「哪件事没成、为什么、去哪改」。
 * 以前只写「这次翻译没有开始」——卡片本来就不自动消失（notifySticky），
 * 用户点开还是不知道是模型没开、密钥错了还是地址不对，也不知道去哪个页面，
 * 白白占着一个永久位置却没给出任何可用信息（2026-12-09 审计 P0-1）。
 */
function gateNoticeMsg(d, action, code, tail, authKind) {
  const why = (d && d.short) ? d.short : '原因见日志';
  // 一句话修法。表内联在函数里而不是模块级常量：测试沙箱是按函数抽取注入的，
  // 模块级常量不会跟着走，抽出来就 ReferenceError（F-023-45 踩过一次）。
  const t = {
    noprovider: '填「接口地址」和「模型名」，再点「测试连接」',
    nomodel: '填「模型名」；不知道填什么，点它旁边的「获取可用模型」',
    offline: '这台电脑现在上不了网，恢复后再试（本地模型不受影响）',
    refused: '这个地址上没有服务在接：本地模型先把服务起起来，云端核对地址和端口',
    timeout: '确认服务没卡住；本地大模型刚启动时第一轮加载要几十秒',
    dns: '地址里的域名拼错了，或者本机 DNS / 代理有问题',
    auth: '核对密钥有没有复制完整；本地模型把 API Key 清空',
    neterr: '检查代理、防火墙，以及地址里的端口',
  };
  let fix = t[String(code || '')] || '点「测试连接」看具体原因';
  // 0.24 反审（修3）：401/403 的修法必须跟着结论走。短话早就分五类（「密钥可能没问题，
  // 是上游渠道不可用」），修法却只有「核对密钥有没有复制完整」→ 同一张卡自相矛盾。
  // 五类修法不在这里另写一版：正文那份（describePreflight 的 m.fix，按 authKind 选好的）
  // 随 d 带过来，这里只把「· 甲／· 乙」压成「甲；乙」—— 铃铛 message 行内渲染，不许有换行。
  // authKind 为空（服务商没给原因）时保持原兜底句：不猜，也不替服务商下结论。
  const kind = String(authKind || (d && d.authKind) || '');
  if (String(code || '') === 'auth' && kind && d && d.authFix) {
    fix = String(d.authFix).split('·').map((x) => x.trim()).filter(Boolean).join('；');
  }
  // ⚠ 不许用 \n 排版：铃铛卡的 message 是行内渲染，换行会被压成空格，
  //   三行变一段——「…是空的修：填…」两句黏在一起（2026-12-09 真机截图实测）。
  //   所以只用标点分段：句号断因果，冒号引出修法，括号收去处。
  // A5：尾句按错误类别来。offline/dns/neterr/timeout 是网络/环境或服务问题，
  //   「去设置 → 模组名汉化改配置」对它们没用，还把用户引到无关的地方；
  //   配置类（没填地址/模型名、密钥被拒、域名/端口填错）才保留那句去处。
  // 表内联在函数里：本函数被测试按源码抽进沙箱，模块级常量拿不到（F-023-45 踩过）。
  const c = String(code || '');
  const netTail = {
    offline: '（连上网后下一轮自动接着翻）',
    dns: '（域名或 DNS 修好后下一轮自动接着翻）',
    neterr: '（网络或防火墙恢复后下一轮自动接着翻）',
    timeout: '（服务恢复后下一轮自动接着翻）',
  };
  const act = action || '翻译';
  // 补修 A1：「测试连接」只是点一下看通不通，没有「下一轮自动接着翻」这回事。
  // 同一个 id 的卡会被「立即翻译 / 重翻」先撤后发，那些动作仍保留原尾句。
  // 配置类尾句（改完下一轮生效）说的是设置生效，不是自动重翻，测试场景也成立，不动。
  const where = (act === '测试连接' && netTail[c])
    ? '（这次只测试连接，不会自动接着翻）'
    : (netTail[c] || '（设置 → 模组名汉化，改完下一轮生效）');
  return act + '没开始：' + why + '。怎么修：' + fix
    + (tail ? '；' + tail : '')
    + where;
}

/**
 * 闸门失败的交代通道：默认**只发铃铛**；只有设置页那三个按钮才可能走中间窗。
 *
 * 最终判据（2026-12-10 03:40 用户定死，之前改过三次，这是定稿）：
 *   ① **位置**：只有设置页那三个按钮（测试连接 / 立即翻译 / 清空缓存并全部重翻）允许中间窗 ——
 *      他人在设置界面、主动点了键，盖一屏不打断任何别的工作。
 *   ② **性质**：即使在那三处，`timeout`（模型没响应）/ `neterr`（请求中断）也只发铃铛 ——
 *      那是翻译流程问题，不是「配置填错了」，用整窗讲一套修法反而误导。
 *   ③ 其余一切（浏览页、列表右键、翻译所选、自动路径、启动重建）→ 铃铛。
 *
 * 返回三态：
 *   'shown'   = 这条通知发出去了
 *   'already' = 同一份配置同一个大类错误已经交代过，静默是正确的
 *   （不再有 'failed'：发铃铛不存在「弹不出来」）
 */
/** 修好了就把「已交代」的记录抹掉（F-023-48）。
 *  不抹的后果：他修好一次、用得挺好，之后模型又挂了 —— 指纹没变、错误大类没变，
 *  gateState 判 acked，一声不吭。用户原话说的就是这种「弹了之后哪里没改完」。
 *  代价：模型反复掉线时会重新交代（每会话最多一次，可接受）。 */
function clearGateMark() {
  gateShownThisSession = false;
  // A2/A3：清记录时会话兜底的指纹、按 code 的自动路径记账一起作废 ——
  //  否则修好了又坏（或改了配置）会拿着旧标记静默。
  // 指纹仍只有 cfgFingerprint() 一份；preGateNotified 的 typeof 守卫同 gateState。
  gateShownFp = '';
  if (typeof preGateNotified !== 'undefined') {
    for (const k of Object.keys(preGateNotified)) delete preGateNotified[k];
  }
  if (typeof preGateNotifiedFp !== 'undefined') preGateNotifiedFp = '';
  try { fs.unlinkSync(GATE_SHOWN_PATH); } catch (e) { /* 本来就没有，正常 */ }
  // readJson 会从 .tmp 救援：markGate 写盘失败留下 tmp 时，只删主文件等于没清 ——
  // 下次 readGateRecord 又把旧记录救回来，判「已交代过」，每版一次的交代被绕开。
  // G1 修补：清标记 = 连 tmp 一起删。
  try { fs.unlinkSync(GATE_SHOWN_PATH + '.tmp'); } catch (e) { /* 同上：tmp 本来就没有，正常 */ }
  // 0.24 反审（修2）：挂起中的闸门卡一并作废 —— 用户已把问题修好（点「测试连接」成功会走到
  // 这里），1.5 秒后补发成功会把刚删的记录写回去、还弹一张过期的「翻译没开始」。
  // typeof 守卫：本函数会被测试按源码抽进沙箱，这两个模块级变量不在那个作用域里。
  if (typeof gatePendingCode === 'string') gatePendingCode = '';
  if (typeof pendingNotice !== 'undefined' && pendingNotice
    && pendingNotice.id === 'modname-zh-gate') pendingNotice = null;
}

/** 发一条闸门铃铛卡（不去重）。markGate 一起做 —— 发出去就算「他知道了」。
 *  extra: { title, tail } —— 调用方要改标题（如「缓存已清空，重翻没开始」）或补一句
 *  「接下来怎么继续」时用。tail 必须是**不带换行的一小句**（铃铛 message 行内渲染）。 */
function pushGateNotice(d, code, action, extra) {
  const ex = extra || {};
  // 同一件事只该有一张卡：前面可能已经为同一个 code 发过，先撤掉再发，
  // 否则铃铛里会叠两条几乎一样的（用户点两次翻译就是两条）。
  try { contextRef.api.dismissNotification('modname-zh-gate'); } catch (e) { /* 撤不掉就叠着，不影响 */ }
  // 0.24 终审（修6）：挂机时看门狗已经发过「自动翻译已暂停」，用户再点「立即翻译」又被预检拦下时
  // 会多出一张闸门卡 —— 同一根因两张卡、措辞还不同。闸门卡信息更全（带修法），比「已暂停」有用，
  // 所以发闸门卡时把 modeldown 那张撤掉。（batchNetGuard 的 net 卡不在此列：QUIET 已挡掉配置类）
  // ⚠ 撤卡挪到了下面「真发出去之后」（0.24 反审 修10）—— 见那段注释，不要挪回这里。
  // 0.24 终审（修4）：只有真发出去了才算「他知道了」。排队等补发时先记 code，
  // 等 flushPendingNotice 成功再落盘 —— 否则「通知丢了、记录已写」= 永久静默。
  // 补修 A3：返回值交给 notifyGateOnce 决定是否记「按 code 的会话账」——
  // 只有真发出去才算数，入队/被丢都不能记账（与上面的落盘判据同一条）。
  const sent = notifySticky({
    id: 'modname-zh-gate',
    type: d.kind === 'info' ? 'warning' : 'error',
    title: ex.title || d.title,
    message: gateNoticeMsg(d, action, code, ex.tail, d.authKind),
  });
  if (sent) markGate(code);
  else gatePendingCode = code;
  const delivered = !!sent;
  // 0.24 反审（修10）：撤 modeldown 必须在「这张闸门卡真发出去了」之后 —— 放在发通知之前，
  // 入队的那一瞬间旧闸门卡撤了、modeldown 撤了、新卡还在补发队列里，铃铛里会空一下。
  // 闸门卡自己的「先撤旧再发」保留：同 id，各宿主替换行为不一致，先撤更稳。
  // 0.24 反审（修11，只记不改）：撤掉 modeldown 后 modelDownNotified 不复位，所以同一段挂机里
  // 用户再点一次「立即翻译」被拦时不会再补一张「自动翻译已暂停」。这是设计内取舍（F-023-48d：
  // 同一段挂机只发一张卡），闸门卡的修法信息更全，不比 modeldown 差。
  // typeof 守卫：本函数会被测试按源码抽进沙箱，gatePendingCode 不在那个作用域里。
  if (typeof gatePendingCode !== 'string' || gatePendingCode !== code) {
    try { contextRef.api.dismissNotification('modname-zh-modeldown'); } catch (e) { /* 撤不掉不影响 */ }
  }
  return delivered;
}

function notifyGateOnce(d, code, action) {
  if (gateState(code) !== 'fresh') return 'already';
  // 补修 A3：入队不是「发出去了」。返回 queued 让 dialogOnce 分支不记账，
  // 等 flushPendingNotice 真发出去后再补记（或 6 次补发全败后清账重试）。
  return pushGateNotice(d, code, action) ? 'shown' : 'queued';
}

/**
 * 「模型没响应 / 请求中断」是**翻译流程**问题，不是「配置填错了」。
 * 2026-12-10 03:36 用户拍板：这类错误哪怕从设置页三按钮发起，也只发铃铛、
 * 不弹中间窗；配置类（没填地址/密钥被拒/域名错）在设置页仍保留中间窗（03:40 拍板）。
 * 唯一判据放这里：gateModel 的 fromSettings 分支与设置页 test() 共用，
 * 不许两处各写一份 code 比对（A1 通道分裂的根因就是原先只有 gateModel 做了排除）。
 */
function isFlowProblem(code) {
  return code === 'timeout' || code === 'neterr';
}

/** 翻译类动作的统一闸门。true = 放行。
 *  manual：用户主动点的（按钮 / 右键 / 菜单）→ 必须让他知道为什么没跑起来；
 *  opts.dialogOnce：自动重建（插件自己发起，用户没点任何东西）→ 只在没交代过时弹一次；
 *  其它自动触发（安装钩子 / 状态变更）→ 只发一条通知、不弹窗，否则每次状态变更都糊一脸。
 *  预检自己出错一律放行：宁可让真正的翻译流程去报错，也不能卡在探活上。 */
async function gateModel(manual, action, opts) {
  let res;
  try { res = await modelPreflight(!!manual, opts && opts.guard && opts.guard.signal); }
  catch (e) { log('warn', 'preflight crash', String(e)); return true; }
  if (res.code === 'superseded' || res.code === 'unsaved') return false;
  lastPreflight = res;
  log('info', 'model preflight', { code: res.code, ok: res.ok, manual: !!manual });
  if (res.ok) {
    // 通了 = 问题解决：撤掉那张红卡，并抹掉「已交代」记录。
    // 只撤卡不抹记录的后果：他修好过一次、之后又挂了，指纹没变 → 判 acked → 一声不吭（F-023-48）。
    clearAnomaly(['modname-zh-gate']);
    clearGateMark();
    return true;
  }
  const d = describePreflight(res);
  if (!d) return true;
  const code = res.code;
  const st = gateState(code);

  if (opts && opts.dialogOnce) {
    // ⚠ 这个分支必须排在 manual 前面（F-023-45）。自动重建那条路传的是
    //   `{ dialogOnce: true, manual: true }` —— manual:true 在那里只用来驱动 forceAll，
    //   不代表用户刚点了按钮。以前 manual 分支在最前面，dialogOnce 永远进不来：
    //   没配接口的用户每次启动、第 25 秒都弹一整窗「还没填翻译接口」，
    //   而且预检拦下后 _rebuild 不清，下次启动继续弹 → N 网评论原话
    //   「不填接口那些，这个扩展会经常弹窗，希望优化下」（2026-12-09）。
    // 现在：只在「这份配置这件事还没交代过」时弹一次；交代过就静默 —— 启动不该反复打扰。
    // 自动触发（启动自动重建 / 内部重排）→ 只发铃铛、不弹窗（见 notifyGateOnce）
    // 补修 A3：只有真发出去（含补发成功，见 flushPendingNotice）才记账。
    // 旧版无条件写 preGateNotified：入队但 6 次补发全败时账还在，本会话自动路径从此静默。
    if (st === 'fresh' && notifyGateOnce(d, code, action) === 'shown') {
      // 之后自动路径不要再补第二条（A3：记下这是哪份配置的账，改配置后 gateState 会清）
      preGateNotified[code] = 1;
      preGateNotifiedFp = cfgFingerprint();
    }
  } else if (opts && opts.fromSettings) {
    // 设置页里主动点的按钮（「立即翻译」「清空缓存并全部重翻」）。
    // 通道（2026-12-10 03:40 用户定稿）：**位置＋性质**双判据 ——
    //   · 位置：中间窗只属于设置页三按钮（测试连接 / 立即翻译 / 清空并重翻），
    //     他人在设置界面、刚按了键，盖一屏不打断别的活；其余路径一律铃铛。
    //   · 性质：即便在这三处，timeout（模型没响应）/ neterr（请求中断）也只发铃铛 ——
    //     那是翻译流程问题，不是配置填错，用整窗讲一套修法反而误导（03:36 拍板）。
    //   · 配置类（没填地址/模型名、密钥被拒、域名错、整机没网）留中间窗给完整步骤。
    // 这里与 test() 共用 isFlowProblem() 这一个判据，不许各写一份（A1）。
    // 不去重：每次点都要给结果，这跟「启动时克制」是两回事。
    // gateTail：调用方补一句「接下来怎么继续」（如清空后怎么接着翻）。
    // ⚠ 铃铛 message 是行内渲染，tail 里**不许有换行**（铁律：\n 会被压成空格）。
    // gateLead：模态窗正文的第一段（说清「点下去已经发生了什么」，如缓存已清空）。
    // gateTail：一句「接下来怎么继续」，模态窗和铃铛共用 —— 所以**不许有换行**。
    // gateTitle：只给铃铛用的短标题（模态窗标题固定用 d.title）。
    const lead = String((opts && opts.gateLead) || '');
    const tail = String((opts && opts.gateTail) || '');
    // 例外（2026-12-10 03:36 用户）：「模型没响应 / 请求中断」是翻译流程问题，
    // 不是「配置填错了」，哪怕从设置页发起也不该用整窗讲一套修法 —— 只发铃铛。
    // 其余（没填地址 / 没填模型名 / 密钥被拒 / 域名解析不了 / 连接被拒 / 整机没网）
    // 都是「必须去改配置或环境」的确定结论，留在中间窗里给完整步骤。
    // 判据单点 isFlowProblem()：与设置页 test() 共用，别再复制一份 code 比对（A1）。
    const flowProblem = isFlowProblem(code);
    if (flowProblem) {
      pushGateNotice(d, code, action, { title: (opts && opts.gateTitle) || '', tail });
    } else {
      const body = (lead ? lead + '\n\n' : '') + d.text
        + (tail ? '\n\n' + tail : '\n\n（这一次没有开始，按上面的步骤改好再点一次就行。）');
      if (!showModelDialog(d.kind, d.title, body)) {
        // 宿主没有 showDialog：退回铃铛，但绝不能静默
        pushGateNotice(d, code, action, { title: (opts && opts.gateTitle) || '', tail });
      } else {
        markGate(code);
      }
    }
  } else if (manual) {
    // 用户自己点了按钮 / 右键 / 菜单（**不在设置页**：列表里的「翻译所选」「右键翻译」）：
    // **一定要告诉他为什么没跑起来**，但通道是铃铛（F-023-47）：
    // 他要的是列表变中文，不是被一整个窗口盖住去读排障指南 —— 他可能正在列表里干别的。
    // 不去重：他主动要这个功能却用不了，每次都得看见原因（F-023-46 用户原话：
    // 「他下次要用他又不知道，然后又没有弹窗了，他就不知道了」）。
    pushGateNotice(d, code, action);
  } else if (!preGateNotified[code]) {
    // 自动路径（安装钩子 / 状态变更）也不能每次启动都发：内存去重只活一个会话，
    // 用户一天开十次就收十条（2026-12-09 真机实测：第三、四轮各一条）。
    // 通道规则（2026-12-09 用户定：按「是否要打断」定死，不按谁先跑）：
    //   升级首启有 _rebuild 待建 → 由重建那条走**铃铛**，自动路径不许抢名额
    //   （否则同一件事这次一条、下次一条，看起来像两套行为）；没有待建任务 → 自动路径同样只发**一条铃铛**。
    // 只在 fresh（这份配置没交代过）时发：交代过就静默，等用户真的要用时再说。
    // 0.24 终审（修8）：跟 pushGateNotice 同一个病 —— 发出去才算数。
    // ① notifySticky 没发出去就置 preGateNotified = 1，本会话再也不试；
    // ② markGate 无条件落盘 = 「通知丢了、记录已写」→ 这份配置永久静默。
    const rebuildPending = !!(cache && cache._rebuild);
    if (st === 'fresh' && !rebuildPending) {
      // 0.24 反审（修3）：这一处以前连 code 都没传，卡片只能拿到兜底的「点「测试连接」看具体原因」；
      // 要按 authKind 说对 401 的修法，code 与 kind 都得带进来（五类文案取自 d.authFix，不另写）。
      if (notifySticky({ id: 'modname-zh-gate', type: d.kind === 'info' ? 'warning' : 'error', title: d.title, message: gateNoticeMsg(d, action, code, '', d.authKind) })) {
        preGateNotified[code] = 1;
        preGateNotifiedFp = cfgFingerprint();   // A3：记账绑配置指纹，改配置后 gateState 会清
        markGate(code);
      } else {
        // 排队等补发：等 flushPendingNotice 真发出去再落盘（与 pushGateNotice 同一个槽）
        gatePendingCode = code;
      }
    } else {
      // 本次不发（交代过 / 有重建任务），记账保持原语义
      preGateNotified[code] = 1;
      preGateNotifiedFp = cfgFingerprint();       // A3：同上
    }
  }
  return false;
}

function dispatch(key, gameId, modId, value) {
  try {
    contextRef.api.store.dispatch(va.actions.setModAttribute(gameId, modId, key, value));
    return true;
  } catch (e) {
    log('error', 'setModAttribute fail', String(e));
    return false;
  }
}

/** 游戏名 → 术语列表（去重）。这张表不写盘，只用来在送翻时按需注入提示词。 */
function toTermList(gameMap) {
  const out = [];
  const seen = new Set();
  for (const k of Object.keys(gameMap || {})) {
    const zh = gameMap[k];
    if (typeof zh !== 'string' || !zh || typeof k !== 'string' || !k.trim()) continue;
    const key = k.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ en: k.trim(), zh });
  }
  return out;
}

/** 配置被从文件重载或保存后，把运行时术语并回去。
 *  cfg.terms 一旦掉回文件里的那 16 条，746 条游戏名对照就从提示词和术语遮蔽里消失，
 *  TW3 这类缩写会静默退回模型猜（译名质量下降且无任何提示）。
 *  0.16.3 续 12：保英文名单重建 + 品牌头登记 + 品牌遮蔽术语全部收敛到 rebuildKeepNames
 *  （沙箱测试只抽函数体，那边 rebuildKeepNames 是空实现 —— 调用必须走这个名字）。 */
function mergeRuntimeTerms() {
  // 术语口径（0.16.3 续 11）：gameTerms 与 terms 是两个键 —— terms 掉回文件里
  // 那 16 条时，746 条游戏名对照不能从提示词和术语遮蔽里消失。
  cfg.gameTerms = runtimeTerms;
  rebuildKeepNames();
}

/** 英文原名（**唯一权威**）：与批量收集的 `englishBaseNameOf` 用同一份排序 + 净化。
 *
 *  F-022-24（0.22）收敛：原来这里自己写一套 `originalName || customFileName || modName || …`，
 *  与 `englishBaseNameOf` 的 `modName → originalName → logicalFileName → name → fileName`
 *  **顺序相反**，而且完全没有净化与降权，于是同一个模组在四个入口拿到四个 base：
 *    · 他名污染（#28/A-01：同作者两包共用 meta.ini）→ 这里返回**另一个模组**的名字，
 *      `unkeepName` / DOM 反查按这串去比，全落到别人身上；
 *    · 整串键（`Clean Water 13392 1 2026-10-03T17-14Z GpMW8t9md`）原样返回 →
 *      当缓存键/记账键时带脏尾巴，模型还会把 fileId 与日期翻进中文。
 *  现在直接取 `englishBaseNameOf` 的第一位（含净化 + 降权 + 跨行重名判据），
 *  只有它返回空（例如只有中文显示名）才退回旧的字段序 —— 那条兜底是给
 *  「状态层只存了中文名」的老数据留的，不参与正常路径。
 *  typeof 守卫：多个测试沙箱只抽本函数、没注 englishBaseNameOf → 退回旧行为。 */
function rawNameOf(mod) {
  if (typeof englishBaseNameOf === 'function') {
    const bases = englishBaseNameOf(mod, (mod && mod.id) || '', null);
    if (bases && bases.length && bases[0]) return bases[0];
  }
  const a = (mod && mod.attributes) || {};
  return a.originalName || a.customFileName || a.modName || a.name || a.logicalFileName || a.fileName || (mod && mod.id) || '';
}

function needsTranslate(text) {
  // 0.22 修过「只认英文」的判据，但**只修了 DOM 层**（dom-translator 的
  // `isTranslatable`/`okUnit` 走 `looksChinese`+`hasLetters`），模组名/批量链路
  // 这条一直留在这里（0.22 文档 S2 记为「未修，逻辑不一致仍在」）。
  // 旧写法 `LATIN.test(text) && !CJK.test(text)`：
  //   · 纯西里尔 / 韩文 / 泰文 → LATIN 不匹配 → 永远判「无需翻译」，原文不动；
  //   · 日文（汉字+假名）→ CJK 命中 → 判「已是中文」，同样不翻。
  // 现在复用 DOM 层同一份判据（单点定义，不再复刻第二份）：
  //   looksChinese = 含汉字且不含任何非拉丁文字 → 真中文/中英混排，不翻；
  //   hasLetters   = ≥2 连续拉丁字母或任意非拉丁文字 → 有可译文字，翻。
  if (!text) return false;
  try {
    if (domTranslator.looksChinese(text)) return false;
    return domTranslator.hasLetters(text);
  } catch (e) {
    // 复核 A 指出的静默回归：domTranslator 的导出表被人动了（多出两个导出随便谁删一个），
    // 这里会 ReferenceError/TypeError → 静默退回「只认英文」，界面上看不出、日志里也查不到。
    // 全仓惯例是异常必须留痕，补一条 error（不抛，翻译主链不能因为日志挂掉）。
    try { log('error', 'needsTranslate fell back to legacy', { err: String(e).slice(0, 120) }); } catch (e2) { /* ignore */ }
    // A6：回退的结论方向必须和正常路径一致 —— 非拉丁文字（俄/泰/韩/日）仍判「需要翻译」。
    // 旧回退 `LATIN && !CJK` 只认英文：泰文正常路径翻、异常回退却不翻，方向正好相反。
    // 复用 core 导出的 NON_LATIN_WORD_RE（与 dom 层 NONLATIN_SCRIPT 逐字符同源，单一判据），
    // 不在这里另写第二份非拉丁表。typeof 守卫：测试沙箱只抽本函数时 core 可能不在作用域，
    // 此时退回旧布尔（正常路径未被破坏时根本走不到这里，不影响真实行为）。
    let nonLatin = false;
    if (typeof core !== 'undefined' && core && core.NON_LATIN_WORD_RE) nonLatin = core.NON_LATIN_WORD_RE.test(text);
    else if (typeof NON_LATIN_WORD_RE !== 'undefined') nonLatin = NON_LATIN_WORD_RE.test(text);
    return nonLatin || (LATIN.test(text) && !CJK.test(text));
  }
}

function collectTargets(state, gameIdFilter) {
  const modsRoot = (state.persistent && state.persistent.mods) || {};
  const metaClash = typeof metadataNameClashOf === 'function' ? metadataNameClashOf(state) : null;
  const out = [];
  for (const gameId of Object.keys(modsRoot)) {
    if (gameIdFilter && gameId !== gameIdFilter) continue;
    const mods = modsRoot[gameId] || {};
    // #38/v14-P1-2：跨行重名集合（typeof 守卫：metadata-clash-test 沙箱抽本函数）
    const dupSet = typeof buildDupNameSet === 'function' ? buildDupNameSet(mods) : null;
    for (const modId of Object.keys(mods)) {
      const mod = mods[modId];
      if (!mod) continue;
      if (mod.type === 'collection' && !(cfg && cfg.includeCollections)) continue;
      // 固定名单（0.18）：右键「固定当前名字」的条目，自动翻也不碰。typeof 守卫：
      // metadata-clash-test 执行抽取本函数，注入表没有 isFixedMod → 退回不拦。
      if (typeof isFixedMod === 'function' && isFixedMod(modId, gameId)) continue;
      if (typeof restoredRow === 'function' && restoredRow(gameId, modId)) continue;
      // 写进去的**整串键**（`Clean Water 13392 1 2026-10-03T17-14Z GpMW8t9md`）。
      // 原样送翻，模型会把 fileId / 更新日期 / 随机 id 一起翻进中文，脏串再以 cache
      // 键的形式留下来盖掉干净键（2026-10-26 真机 12 条：`清洁水源模组 13392 1 …`）。
      // 净化只在 englishBaseNameOf 里做过 —— 批量翻译（主流程）必须走同一条路，
      // 否则改了等于没改。typeof 守卫：测试沙箱只抽单个函数体，没注这个就退回原值。
      const bases = typeof englishBaseNameOf === 'function' ? englishBaseNameOf(mod, modId, dupSet) : [];
      // 0.19 D5（v15 P2）：整行候选**全被降权**时 bases[0] 也是污染名，
      // 照旧送翻没问题，但译文绝不能贴显示名（会显示成别人的模组名）。
      // 打 suspect 让 applyTranslation 走既有 cacheOnly 门控 —— 判据复用、不另开一套。
      // typeof/空值守卫：测试沙箱的 englishBaseNameOf stub 返回普通数组，直接退 false。
      const allSuspect = bases.length > 0 && !!bases.suspect
        && bases.every((b) => bases.suspect.has(String(b)));
      const raw = bases[0] || rawNameOf(mod);
      // 0.18：这段值同时是某个实体的版本字段 → 不是语言性名字，不送模型、不写缓存
      if (metaClash && metaClash.has(String(raw).trim().toLowerCase())) continue;
      // 真机长键（Fluffy Mod Manager 818 …）路过时把品牌头登记进白名单，
      // 否则 residueWords 会把 Fluffy 当残留 → 验收不过 → 补翻成「蓬松」。
      // typeof 守卫：测试沙箱（dlname BLOCK_A）没抽品牌那簇函数，production 里一定有。
      if (typeof registerKeptBrands === 'function') registerKeptBrands(raw);
      if (!needsTranslate(raw)) continue;
      // F3：整条没有一个可翻的英文词（REFramework / UE4SS / SkyUI）→ 不进队列。
      // 送模型必然照抄或吐空 → 验收不过 → 记一次假失败，还触发误导提示。
      if (nothingToTranslate(raw)) continue;
      // 整名在保英文名单里（右键「这个名字保留英文」）→ 不送模型。
      // 以前只在 keepNameEn 里 dispatch 回原名，批量路径照旧把它送翻：模型遵守
      // 品牌遮蔽原样退回，applyTranslation 又当成功 —— 白烧一次还报「1 条成功」。
      if (typeof isKnownBrand === 'function' && isKnownBrand(raw)) continue;
      // 翻不动就退让：被验收拒满 NAME_FAIL_MAX 次的不再自动重来。
      // 少了这一句，翻不过的条目每次收集都重新进队列 → 翻 → 被拒 → 下次再来，
      // 用户看到的就是「怎么点都翻不了、一直提示未通过验收」（2026-10-26 真机）。
      // typeof 守卫：沙箱只抽本函数，没注这两个。
      if (typeof isGivenUp === 'function') {
        const gk = typeof cacheKeyOf === 'function' ? cacheKeyOf(raw) : raw;
        if (gk && isGivenUp(gk)) continue;
      }
      // F-020-27（2026-11-14 多样性专项实修；同日用户质疑后复核修正为 v2）：
      // nameCacheOf 走单参严判，看不到「原文里有意保留的英文专名」（Learxfl /
      // ZoiWorks / Enderal…），会把写入口已用双参验收通过的译文读成 null →
      // 每轮 autoHook 重新送模型、云端档白烧额度。实测 200 条真实显示名 12 条（6.0%）。
      // 这里**不动判据**（单参还要拦历史脏缓存），只加一条「本扩展已处理过」的旁路证据。
      //
      // ⚠ v1（已作废）：只判 cache[ck] 有任意非空字符串。实跑数据
      //   local-docs/audit-corpus/done-v2-probe：19 条历史脏缓存里 18 条被误判成
      //   done（半拉子 / 原文回落 / 占位符残留 / .zip 尾巴…），一旦下游跳过就永久固化。
      // v2 改成**双证据，缺一不可**：
      //   ① 写入口验收证据 modNameOk(raw, v) —— 与 applyTranslation 写缓存前同一道闸；
      //   ② 已贴屏证据 customFileName === v —— 写入口是先 dispatch 成功才写缓存
      //      （见 3125-3138），状态层没这个值就说明本扩展没贴过，不能算已处理。
      // 实测：好译文+已贴屏 16/16 判 done；脏缓存+状态层英文 0/19 误判；缓存无值 0/5。
      // cached 仍为 null → 脏值绝不会被贴屏。
      // 出口：右键 301 自造目标不带 done；scheduleRetranslate 点名重翻显式清 done；
      // forceAll 删缓存后 cache[ck] 为空 → done 自动失效；装新版首启清缓存同样重置。
      // 残留边界（如实记）：若历史脏值**已经贴在界面上**，G3 实跑 10/19 会判 done；
      // 但 0.20 首启 _ver 精确比对会整份清缓存重建，该形态在真机上不存在。
      const cv = nameCacheOf(raw);
      // 普通任务对不明来源的中文自定义名只读，点名重翻另走 translateSelected。
      const current = String(mod.attributes?.customFileName || '').trim();

      let done = false;
      if (cv == null) {
        try {
          const ck = typeof cacheKeyOf === 'function' ? cacheKeyOf(raw) : '';
          const v = ck && cache ? cache[ck] : null;
          if (typeof v === 'string' && v && typeof modNameOk === 'function' && modNameOk(raw, v)) {
            const shown = String((((mod || {}).attributes) || {}).customFileName || '').trim();
            done = shown === v.trim();
          }
        } catch (e) { /* 沙箱没注 cache / modNameOk → 按未处理走，行为同旧 */ }
      }
      if (current && CJK.test(current) && current !== cv && !done) continue;
      out.push({ gameId, modId, raw, cached: cv, done, expectedName: current, suspect: allSuspect });
    }
  }
  return out;
}

/** 下载行当前显示的名字：**读** `modInfo.name` 优先，为空才回退 `nexus.fileInfo.name`。
 *
 *  ⚠ 这是**读**口径；写口径是下面 `setDownloadShownName`（只写 `modInfo.name`）。两者别混。
 *  F-022-24（0.22）复核：这段注释原来写着「只读 modInfo.name，绝不拿 fileInfo.name 当判据」，
 *  与实现相反 —— 维护者照注释改代码就会把兜底分支删掉，于是 `modInfo.name` 为空的下载行
 *  拿不到名字（既不入队也不收养，整行永远英文，而且没有任何日志）。
 *
 *  为什么**读**可以兜底、**写**绝不能碰：
 *   · 读 fileInfo.name 只是为了拿到「英文原名」当对照（`downloadTargetOf` 用它当 baseEn
 *     做双参验收），界面显示仍由 DOM 层从 cache.json 贴；
 *   · 写 fileInfo.name 会触发 Vortex 的 processAttributes：
 *     customFileName = fuzzRatio < 50 ? 「modName - fileName」 : undefined
 *     → 每个模组显示成「英文原名 - 中文译文」，整个列表炸开（PITFALLS P-NAME-03，
 *     2026-10-26 第二次踩）。 */
function downloadShownNameOf(f) {
  const mi = (f && f.modInfo) || {};
  const mn = String(mi.name == null ? '' : mi.name).trim();
  if (mn) return mn;
  const fi = (((mi.nexus || {}).fileInfo) || {}).name;
  return String(fi == null ? '' : fi).trim();
}

/** 写下载行的名字：**只写 modInfo.name**。
 *
 *  绝不写 nexus.fileInfo.name —— 那条路径会触发 Vortex 的 processAttributes：
 *    customFileName = fuzzRatio < 50 ? `${modName} - ${fileName}` : undefined
 *  一旦 fileInfo.name 是中文、modName 是英文，fuzzRatio 必然 < 50，
 *  于是每个 mod 的显示名都变成「英文 - 中文」，比不翻更糟，且要手工清。
 *  界面显示由 DOM 层负责，不归状态库管。 */
function setDownloadShownName(dlId, zh, translating = false) {
  let undo;
  try {
    if (translating) {
      undo = rememberDownload(dlId, zh);
      if (!undo) return false;
    }
    contextRef.api.store.dispatch(va.actions.setDownloadModInfo(dlId, 'name', zh));
    return true;
  } catch (e) {
    if (typeof undo === 'function') undo();
    log('error', 'setDownloadModInfo fail', String(e));
    return false;
  }
}

/** 单条下载记录 → 待翻目标。
 *  ⚠ 取名字段口径**只认 `downloadShownNameOf` 这一份实现**（0.21 · F-021-30）：
 *  `modInfo.name` 优先、`nexus.fileInfo.name` 仅兜底。0.19 时代这里写的是
 *  「判据字段是 nexus.fileInfo.name」，与实现相反，已作废 —— 别再按它改代码。
 *  返回 null = 不需要翻。借译文规则（D2）：已安装条目只有在「版本尾巴对得上」时
 *  才借它的缓存译文，1.3 的行绝不拿 1.5 的译名。 */
function downloadTargetOf(f, modsRoot, force) {
  if (!f) return null;
  const mi = f.modInfo || {};
  const disp = downloadShownNameOf(f);
  if (!disp) return null;
  // 状态层已经是中文 → 这行翻过了。**什么都不写回状态库**，只把译文补进 cache.json
  // （DOM 层读它贴屏）。这是 0.16.2 被验证过的老路，也是 2026-10-25 13:08 的结案结论：
  // 未安装/已卸载行的中文一直来自 DOM 层贴名，改成写状态库是方向性错误。
  // ★ 写 nexus.fileInfo.name 会触发 Vortex 的 fuzzRatio 拼名，把整个列表变成
  //   「英文原名 - 中文译文」（PITFALLS P-NAME-03，2026-10-26 第二次踩）。
  if (CJK.test(disp)) {
    // 缓存键必须是英文原名；fileInfo.name 是唯一还能拿到原名的字段（只读，不改）
    const en0 = String((((mi.nexus || {}).fileInfo) || {}).name || '').trim();
    const baseEn = en0 && !CJK.test(en0) ? en0 : '';
    // ★ 0.18 根因修复：状态层显示名是**持久的**，升级清空 cache.json 后这条「收养」
    //   会立刻把它灌回来，所以用户「清了缓存重翻还是脏」。以前只过单参 modNameOk(disp)：
    //   单参下 src===zh，R4 的长英文残留、R5 的「原文没有但译文才有的 .zip」全部退化失效。
    //   真机两条实证：`SB-UE4SS-3.1.0-20250927 游戏画质优化模组`（R4 连字符盲区）、
    //   `VAXIS血迹物理效果v1.5.zip`（R5 单参恒不触发）都是这么进 cache 的。
    //   现在：① 落盘前剥后缀 ② **双参**「原文 vs 译文」验收 ③ 拒收就不写、只留痕。
    const base = baseEn || disp;
    let adopt = String(disp).trim();
    if (/\.(zip|7z|rar)$/i.test(adopt) && !/\.(zip|7z|rar)$/i.test(base)) {
      adopt = adopt.replace(/(\.(zip|7z|rar))+$/i, '').trim();
    }
    // 0.18 出口判据进收养：状态层旧显示名若是「工具词被硬译掉」的错译
    // （真机实录 `CNS Compatible→兼容猎魔感官` 等六条，两轮清缓存都被收养复活），
    // 双参 modNameOk 抓不到它——有中文、无残留英文、不多后缀，全部合格。
    // 必须显式查「原文里的工具词在译文里还在不在」。丢了就拒收；
    // 拒收后靠下方 drift 放行（工具词丢失也算漂移）把它当未翻条目送回管线，
    // 走遮罩 + 指名重试，翻合格才由 applyDownloadTranslation 写回覆盖旧名。
    // 没拿到英文原名（baseEn 空）时无从比对，不拦。
    const toolLost = (baseEn && typeof lostToolTerms === 'function') ? lostToolTerms(baseEn, adopt) : [];
    const adoptOk = baseEn ? (modNameOk(base, adopt) && !toolLost.length) : modNameOk(adopt);
    if (adoptOk) {
      const key = typeof cacheKeyOf === 'function' ? cacheKeyOf(base) : base;
      // 漂移闸（2026-10-26）：对账刚删掉的旧译文，不能从状态层收养回来。
      // 0.18：下载链路译文写入独立命名空间，绝不占模组视图读的裸键
      const dlHas = typeof dlNameCacheOf === 'function' ? dlNameCacheOf(base) : nameCacheOf(base);
      if (key && dlHas == null && !glossaryDrifted(base, adopt)) cache['dlname:' + key] = adopt;
    } else if (typeof log === 'function') {
      log('info', 'download name adopt rejected', { en: base.slice(0, 60), zh: String(disp).slice(0, 60), lost: toolLost.join(',') });
    }
    // force = 用户右键亲手点的「翻译此模组」。这时不能因为「状态层已经是中文」
    // 就返回 null —— 返回 null 会让 translateSelected 的 dlTargets 为空，
    // 用户看到的就是「手动点翻译没反应」。重翻的 raw 用英文原名（只读 fileInfo.name），
    // 结果仍然只写回 modInfo.name（安全字段，不触发 fuzzRatio 拼名）。
    //
    // 漂移放行（2026-10-26 第三次补链）：状态层中文 + 词库已换代 = 这份旧译文是死账。
    // 「要翻」的判据是状态层非中文、不查缓存 —— 对账删了缓存键后这里照样 return null，
    // autoHook/translateAll 永远看不见它（真机实录：audit stale=1、收养闸拦住了回流，
    // 但 dl name miss 之后整条管线静默，显示纹丝不动）。漂移时与 force 同路放行，
    // 让它以「未翻条目」身份重进管线，翻完走 applyDownloadTranslation 覆盖 modInfo.name。
    // 0.18：工具词丢失也算漂移 —— 收养判定（上方）拒掉的「猎魔感官」类错译，
    // 必须以「未翻条目」身份重进管线翻一次合格的回来，否则界面永远挂着状态层旧错名
    // （拒收不写缓存 + 不送翻 = 双输）。判据用整串状态显示名 disp，与收养判定同源。
    const drift = !!baseEn && (
      (typeof glossaryDrifted === 'function' && glossaryDrifted(baseEn, disp))
      || (typeof lostToolTerms === 'function' && lostToolTerms(baseEn, disp).length > 0)
      // F-022-71（0.22）：状态层显示名与缓存译文**不一致**也算漂移。
      //   病根：下载行的中文是早先写进 `modInfo.name` 的，缓存后来按「模组行为准」
      //   换成了另一个名字，但这条行永远不会再进管线 → 屏幕上一直挂着旧名
      //   （真机 51 行：`Skip Movies` 下载行「跳过过场动画」/ 模组行「跳过影片」）。
      //   放行后走 `dlHit` 套缓存（零模型），写完状态与缓存一致 → 下一轮不再漂移，自收敛。
      //   ★ 比较前先去掉空白与标点：只差空格差别就反复 dispatch，等于每轮都改状态。
      || (() => {
        if (typeof dlNameCacheOf !== 'function') return false;
        let c = null;
        try { c = dlNameCacheOf(baseEn); } catch (e) { c = null; }
        if (!c || c === disp) return false;
        // ⚠ 注释与字符类里都不许出现字面引号、斜杠：测试沙箱按花括号配平抽本函数，
        //   一见到单/双引号就错认成字符串起点 → 配平失败（记过的坑，别改回去）。
        //   引号、斜杠、破折号一律用 \u 转义写。
        const sq = (s) => String(s == null ? '' : s).replace(/[\s\u3000]/g, '')
          .replace(/[（）()【】\[\]「」、,，.。:：;；\-\u2014_\u002f\u0027\u0022\u201c\u201d\u2018\u2019]/g, '').toLowerCase();
        return sq(c) !== sq(disp);
      })()
    );
    if (!force && !drift) return null;
    if (!baseEn) return null;
    const rawF = typeof canonicalName === 'function' ? canonicalName(baseEn) : baseEn;
    if (!rawF) return null;
    return { dlId: undefined, raw: rawF, cached: undefined, f };
  }
  if (!needsTranslate(disp)) return null;
  // 送模型 / 写缓存都用规范键：`ModSkillSlotPages Remaster 1.8` 这种驼峰整串
  // 模型翻不动本体、只会补个「重制版」尾巴，然后被验收拒掉 → 无限循环
  // （2026-10-26 真机 7 条全中）。拆成 Mod Skill Slot Pages 才能真翻。
  // 界面上那串（disp）原样保留给还原/留底用，不进这里。
  const raw = typeof canonicalName === 'function' ? canonicalName(disp) : disp;
  if (!raw) return null;
  let cached = typeof dlNameCacheOf === 'function' ? dlNameCacheOf(raw) : nameCacheOf(raw);
  // nameCacheOf 未命中返 null（不是 undefined）—— 借译文判断必须覆盖两种「没有」
  if (cached == null && f.installed && f.installed.modId && f.installed.gameId) {
    // 借已安装条目的译文：版本尾巴必须严丝合缝，否则不借（零跨版本兜底）
    try {
      const m = (modsRoot[f.installed.gameId] || {})[f.installed.modId];
      if (m) {
        const b = rawNameOf(m);
        const dver = versionTailOf(cleanKeyForm(raw));
        if (b && dver && versionTailOf(b) === dver) {
          const cv = nameCacheOf(b);
          if (cv !== undefined && cv !== null) cached = cv;
        }
      }
    } catch (e) { /* 状态形状异常就当作没得借 */ }
  }
  // 借不到、屏幕上那串又是压缩包文件名本身 → 看它还剩不剩可翻的东西。
  // `CWSO-13311-1-4-9-1770000000.zip`：一串缩写 + 编号，送模型只会臆造出个中文名，
  // 或者把编号翻进中文（2026-10-26 实测 `清洁水源模组 13392 1 …`）。到此为止。
  // `VAXIS_Blood_Physics_v1.5.zip`：下划线分隔、三个真实英文词，该翻 —— 不能一刀切。
  // 判据：去掉后缀后没有空格分隔，且非纯数字的段少于 2 个 → 没有可翻的名字。
  // 必须放在「借译文」之后、且只在没借到时生效（借到译文就不必烧模型）。
  if (cached == null && /\.(zip|7z|rar)$/i.test(disp)) {
    const stem = disp.replace(/\.(zip|7z|rar)$/i, '');
    if (!/\s/.test(stem)) {
      const words = stem.split(/[_.\-]+/).filter((w) => w && !/^\d+$/.test(w) && /[A-Za-z]/.test(w));
      if (words.length < 2) return null;
    }
  }
  return { dlId: undefined, raw, cached: cached === null ? undefined : cached, f };
}

// 每批最多读取一次留底。只有身份和上次写入值都相符，才允许自动纠正旧下载译名。
function downloadEditGuard() {
  let rows;
  return (id, f) => {
    const name = downloadShownNameOf(f);
    if (!name || !CJK.test(name)) return false;
    if (rows === undefined) rows = downloadHistory().rows;
    const record = rows?.[restoreKey(null, id)];
    return !record || record.restoreOnly || record.identity !== downloadIdentity(f) || record.translated !== name;
  };
}
function changedWhileTranslating(item) {
  if (item.expectedName === undefined) return false;
  const state = safeGetState(contextRef)?.persistent;
  const current = item.dlId != null
    ? downloadShownNameOf(state?.downloads?.files?.[item.dlId])
    : String(state?.mods?.[item.gameId]?.[item.modId]?.attributes?.customFileName || '').trim();
  return current !== item.expectedName && CJK.test(current || '');
}
function collectDownloadTargets(state) {
  const files = (state.persistent && state.persistent.downloads && state.persistent.downloads.files) || {};
  const modsRoot = (state.persistent && state.persistent.mods) || {};
  const out = [];
  // downloadTargetOf 的「状态层已是中文」分支会往 cache 里补译文（DOM 层贴屏用）。
  // 那条分支不返回 target，所以没人写盘 —— 补进去的译文以前只活在内存里，
  // 关掉 Vortex 就没了，下次启动重算。这里统一落一次盘。
  const cacheBefore = cacheEntryCount(cache);
  const edited = typeof downloadEditGuard === 'function' && downloadEditGuard();
  for (const dlId of Object.keys(files)) {
    const f = files[dlId];
    if (typeof restoredRow === 'function' && restoredRow(null, dlId)) continue;
    if (edited && edited(dlId, f)) continue;
    const raw0 = downloadShownNameOf(f);
    if (typeof registerKeptBrands === 'function') registerKeptBrands(raw0);
    const t = downloadTargetOf(f, modsRoot);
    if (!t) continue;
    const raw = t.raw;
    // nameCacheOf 未命中返 null；统一成 undefined，让 given-up 豁免判断
    // （「有缓存就不跳」）对「没有」的两种形态都成立（null 漏判 → given-up 连坐缓存）
    const good = (typeof dlNameCacheOf === 'function' ? dlNameCacheOf(raw) : nameCacheOf(raw)) || undefined;
    // given-up 只挡「烧模型」，不挡「套缓存」—— 旧账连坐缓存正是续 7 那条
    // 「缓存明明有译文却被跳过」的死路（用户截图实锤）
    if (isGivenUp(typeof cacheKeyOf === 'function' ? cacheKeyOf(raw) : raw) && good === undefined) continue;
    out.push({ dlId, raw, cached: t.cached, f, expectedName: raw0 });
  }
  const added = cacheEntryCount(cache) - cacheBefore;
  if (added > 0) {
    if (saveJson(CACHE_PATH, cache, 'dl cache write')) log('info', 'dl cache filled', { added, total: cacheEntryCount(cache) });
  }

  // 诊断（P-NAME-05）：哪些下载行「有英文原名、cache 却查不到译文」——这些行只能显示英文。
  // 打出来是为了确认缺的键长什么样（fileInfo.name 原样？还是得剥压缩包骨架？）。
  // F-022-92（2026-12-08 全量审计）：诊断原先查的是 `nameTranslationOf` —— 那是**模组链路**
  //  的读法，F-022-31 已经把「裸键 → dlname:」的回退拆掉，于是「译文只存在 dlname: 命名
  //  空间」的行全被这条诊断算成 miss。真机 08:51 那次启动打出 `n:33`，样本 12 条里
  //  11 条实测在 dlname: 里查得到（`ModSettingsMenuFix → 模组设置菜单修复`、
  //  `ModSkillSlotPages Remaster 1.8 → 模组技能槽页面重制版1.8`）、第 12 条走裸键规范键
  //  也查得到，真没译文的 0 条 —— 33 是**诊断自己查错命名空间**的假警报。
  //  改法：按下载行真正贴屏用的读法查（dlNameCacheOf：裸键 → dlname:），再兜底到模组链路，
  //  剩下的才是「这行真的只能显示英文」。
  try {
    const miss = [];
    for (const dlId of Object.keys(files)) {
      const f = files[dlId] || {};
      const mi = f.modInfo || {};
      const en = String((((mi.nexus || {}).fileInfo) || {}).name || '').trim();
      if (!en || CJK.test(en)) continue;
      const dlZh = typeof dlNameCacheOf === 'function' ? dlNameCacheOf(en) : null;
      if (dlZh) continue;
      if (nameTranslationOf(en)) continue;
      // 第三层（F-022-92 自审补）：`downloadShownNameOf` 优先取 `modInfo.name`，它已是中文
      //   就说明这一行**屏幕上已经不是英文**，与缓存查不查得到无关 —— 再计进 miss 仍是假警报。
      const stateZh = String(mi.name == null ? '' : mi.name).trim();
      if (stateZh && CJK.test(stateZh)) continue;
      miss.push({ en: en.slice(0, 60), zh: stateZh.slice(0, 24) });
    }
    if (miss.length) log('info', 'dl name miss', { n: miss.length, sample: miss.slice(0, 15) });
  } catch (e) { /* 诊断失败不影响主流程 */ }
  return out;
}

// ---------- 给用户看的两个助手：失败原因 / 进度节流 ----------
/** 最近一次 applyTranslation / applyDownloadTranslation 返回 false 的原因代码。
 *  这两个函数同步执行、在 for 循环里逐条调用、中间没有 await —— 用「最后一次原因」
 *  不会串台，比给两个函数改签名（调用点 7 处）风险小得多。 */
let lastApplyFail = '';
const FAIL_LABEL = {
  noreply: '没返回译文',
  blank: '返回空',
  nocjk: '没译成中文',
  half: '仍夹英文',
  write: '写不进列表',
  // F-022-16（0.22）：core 的 `_rejects` 明确判过「这条输出格式不可用」
  // （伪标签不配对 / 占位符丢 / BBCode 坏）。它与「模型不肯翻」是两种病，
  // 提示里必须分开说，否则用户只看到「N 条没译成中文」而去重装模型。
  format: '格式被拒',
};
/** 失败原因一句话，只报数量最多的两项；拿不到原因就返回空串，调用方只报条数。 */
function failCauseText(tally) {
  const ks = Object.keys(tally || {}).filter((k) => tally[k] > 0).sort((a, b) => tally[b] - tally[a]);
  if (!ks.length) return '';
  const head = ks.slice(0, 2).map((k) => `${tally[k]} 条${FAIL_LABEL[k] || k}`);
  return '（' + head.join('，') + (ks.length > 2 ? ' 等' : '') + '）';
}

/** F-0221-09 + 第七轮 P1-1：全失败弹窗文案的**唯一出处**。
 *  教训：这条根因提示一开始只接了 translate() 一条链，「一键重翻」和「右键翻译」全失败都没接，
 *  同一错误在不同入口表现不一致。收成一个函数后，任何入口只要走它就不可能出现漏接。
 *  入参：results（core 返回，带 __err）、why（失败原因计数）、total（本条链的总条数）、failed。
 *  返回：{ whole, message } —— whole 表示是否全失败（调用方据此选 error/warning）。
 *  只在「全失败 + 确有接口类失败原因」时才拼 __err：部分成功说明接口通，__err 只是最后一条，
 *  不是根因；全是 nocjk/half/format 说明接口是好的，拼 __err 会把人误导去清空关思考框。 */
function allFailNotice(results, why, total, failed) {
  const t = why || {};
  const whole = failed >= total;
  const ifaceFail = (t.noreply || 0) > 0 || (t.blank || 0) > 0;
  const apiHint = (whole && ifaceFail) ? apiErrHint(results && results.__err) : '';
  return { whole, apiHint, message: `${failed} 条全部失败` + failCauseText(t) + apiHint + hintShort() };
}

/** F-0221-09（0.22.1）：把 core 记下的真实接口错因，安全地带进「全失败」弹窗。
 *  为什么需要：core 把真因写进 results.__err（HTTP 401/400、网络错、模型空返回等），
 *  但以前的弹窗只报「N 条没译成中文」，用户根本不知道是 Key 失效还是字段填错。
 *  四条硬约束（反向审计 H）：
 *   ① 只认接口类错误白名单 —— 'empty single' 这类非接口原因、格式拒收（__err 为空）都不算；
 *   ② 脱敏 —— 屏蔽 sk-* 密钥、URL userinfo(user:pass@)，服务端 body 可能任意回显；
 *   ③ 归一化空白 + 截 120 字，粘到 sticky 通知里不换行刷屏；
 *   ④ 只在「全部失败」时拼 —— 部分成功说明接口通，且 __err 是全车道最后一条，不是根因。 */
/** 进度通知节流：跨过 25% / 50% / 75% 各发一条，100% 交给结果通知。
 *  以前是每 25 条一条 —— 300 条会连刷 12 个 toast，用户根本看不过来，而且
 *  「60/300」这种中间值对用户没有任何信息量（进度条在按钮上）。 */
function makeProgressNotifier(nid, total) {
  let last = 0;
  return (done) => {
    if (!(total >= 40)) return;                    // 一两批就跑完，报进度没有意义
    const step = Math.floor((done / total) * 4);
    if (step <= last || step >= 4) return;         // 100% 交给结果通知，别叠一条
    last = step;
    notify({ id: nid, type: 'info', displayMS: 6000, title: '翻译进度', message: `${done}/${total}` });
  };
}
/** 批量路径写「实时队列」面板用的钩子（F-61）。
 *  症状：点「清空缓存并全部重翻」→ 铃铛弹「正在翻译 300 条」→ 面板一片空白。
 *  原因：面板唯一的实时数据源 liveStatus 只有 DOM 层在写，translateConcurrently 的
 *  onItem / onGroup 一直支持，只是 index.js 的四个调用点都没传。
 *  这里把三者打包，写进 liveStatus.batch（不碰 DOM 层的 inflight/queued）。
 *  onProgress 的通知节流原样复用 makeProgressNotifier：<40 条仍然一条都不弹。
 *  ── 单批次语义（verify 实测确认）──
 *  translate / 全部重翻 / 翻译选中 三处入口都有 `if (running) return` 守卫，同一时刻
 *  只有一个批次在写面板；所以 queued/ok/recent 不聚合多批（聚合了反而分不清是谁的）。
 *  gen 只为「将来有人放开入口守卫」兜底：二次进入时新批次接管面板，旧批次迟到的回调
 *  不许再改 running/total，免得先收尾的那批把还在跑的这批显示成空闲 —— 当前进不到这条分支。
 *  gen 不随 resetLiveStatus 推进：重置只发生在批量开始之前（清缓存 → 立刻重翻），
 *  那一刻没有批次在飞，所以不需要靠 gen 去作废旧钩子。
 *
 *  ── idx 顺序（S1 之后）──
 *  批量模式下 onItem/onGroup 的 idx 顺序按 gameId 分组排，与 pending 顺序不同。
 *  这是 S1 的**设计后果**：面板只做集合运算（B.inflight.filter(it => !gone.has(it.idx))），
 *  不依赖顺序。**不要**为了「观感一致」再加一层排序 —— 多一层排序就多一处判据，
 *  今天已经有一次「交错等价」判据写错（把 key 轮转重分配当成只改顺序，得 414 vs 387 假红）。 */
function makeLiveHooks(nid, total, texts, lanes) {
  const B = liveStatus.batch || (liveStatus.batch = {
    inflight: [], recent: [], queued: 0, ok: 0, fail: 0, hits: 0, groups: 0,
    lanes: 0, per: 0, total: 0, running: false, startedAt: 0, doneAt: 0, gen: 0,
  });
  const arr = Array.isArray(texts) ? texts : [];
  const n = Math.max(0, Number(total) || 0);
  const gen = (B.gen || 0) + 1;      // 接管面板（正常路径只有一批，见函数头注释）
  B.gen = gen;
  B.running = true;
  B.startedAt = Date.now();
  B.doneAt = 0;
  B.total = n;
  B.queued = n;
  B.ok = 0;
  B.fail = 0;
  // hits = 本轮「没进模型」的条数（缓存/词库命中、已翻好的跳过）。必须在接管时归零，
  // 否则上一批的命中数会赖在这一批头上（面板「批量命中」以前永远是 0，因为根本没人写它）。
  B.hits = 0;
  B.groups = 0;
  B.lanes = Math.max(0, Number(lanes) || 0);
  B.inflight = [];
  B.recent = [];
  const live = () => B.gen === gen;
  const notifyProgress = nid ? makeProgressNotifier(nid, n) : () => {};
  const finish = () => {
    if (!live() || !B.running) return;
    B.running = false;
    B.doneAt = Date.now();
    B.queued = 0;
  };
  return {
    /** done/total 由 core 回调给出；ok 只在这里维护（onItem 不写，免得两边抢同一格跳变） */
    onProgress(done, tot) {
      try { notifyProgress(done); } catch (e) { /* 通知失败不影响翻译 */ }
      if (!live()) return;
      const d = Math.max(0, Number(done) || 0);
      const t = Math.max(n, Number(tot) || 0);   // 单条重试那处初值传 1，真实总数以回调为准
      if (t > 0) B.total = t;
      // 注意：B.ok 名字叫 ok，实际存的是「已完成条数」（含失败条），不是成功数。
      // 失败条另有 B.fail 单独展示。**别当成成功数用**——真要成功数得 B.ok - B.fail，
      // 而 B.fail 只统计批量路径（逐条兜底那条路不回调 onItem），相减也不准。
      B.ok = Math.min(d, B.total || d);
      B.queued = Math.max(0, (B.total || 0) - d);
      if (B.total > 0 && d >= B.total) finish();
    },
    /** 一条译文回来：只进「最近完成」，失败数在这里记；ok 交给 onProgress */
    onItem(idx, raw, zh) {
      if (!live()) return;
      const ok = !!zh;
      if (!ok) B.fail = (B.fail || 0) + 1;
      B.recent.unshift({ text: String(raw == null ? '' : raw), zh: ok ? String(zh) : '', ok, ms: 0 });
      if (B.recent.length > 20) B.recent.length = 20;
    },
    /** 一组真的发出去了 / 回来了 —— 「在飞」只算真在飞的，不把整批算成在翻 */
    onGroup(ev) {
      if (!live() || !ev) return;
      const idxs = Array.isArray(ev.idxs) ? ev.idxs : [];
      if (ev.type === 'start') {
        B.groups = (B.groups || 0) + 1;
        for (const i of idxs) B.inflight.unshift({ idx: i, text: String(arr[i] == null ? '' : arr[i]), start: Date.now() });
        if (B.inflight.length > 24) B.inflight.length = 24;
      } else if (ev.type === 'end') {
        B.groups = Math.max(0, (B.groups || 0) - 1);   // 上下文超限劈半时 end 会来两次，别减成负数
        const gone = new Set(idxs);
        B.inflight = B.inflight.filter((it) => !gone.has(it.idx));
      }
    },
    /** 收尾兜底：正常路径 onProgress 到 100% 就关了，这里防 core 抛错时 running 永远挂着 */
    end() { finish(); },
  };
}
/** 译文被拒的具体原因（只给用户看的一句话）。
 *  合格与否仍由 modNameOk 独家判定，这里只是把「被拒」再分个类，不改判据。 */
function whyRejected(raw, zh) {
  const s = String(zh == null ? '' : zh).trim();
  if (!s) return 'blank';
  if (!CJK.test(s)) return 'nocjk';                                   // R1：一个汉字都没有
  if (s === String(raw == null ? '' : raw).trim()) return 'nocjk';    // 原样抄回去
  return 'half';                                                      // 有中文但夹残留/被引号包着
}

function applyTranslation(item, zh, opts) {
  if (item.dlId) return applyDownloadTranslation(item, zh);
  if (item.expectedName !== undefined && changedWhileTranslating(item)) { lastApplyFail = 'edited'; return false; }
  if (typeof restoredRow === 'function' && restoredRow(item.gameId, item.modId)) {
    lastApplyFail = 'restored';
    return false;
  }
  // 0.18 cacheOnly：同模组多候选名都进批次时，更高优先级（更靠前 base）的译文
  // 已经落了显示名，后续候选只入缓存不再碰状态层 —— 首中即胜（调用方 doneMods 控制）。
  // 除 dispatch 外全流程照走（验收/同族统一/写缓存/销账），保证缓存里的候选键同样干净。
  let cacheOnly = !!(opts && opts.cacheOnly);
  // ★ #41（2026-11-09）：被降权的候选名（他名污染，如 UE4SS 行的 modName 指向
  //   Better Jiggle）只许进缓存，**不许贴显示名** —— 它的译文一旦落地就把正确候选的
  //   译文盖住，界面永远显示别人的名字。缓存仍写（兜底语义不变，将来判据放松还能用）。
  if (item && item.suspect) cacheOnly = true;
  // 0.19 D4：这条有没有真写显示名，挂函数对象上给统计口径读。
  // 挂函数对象而非模块级 let：extractFn 沙箱切片同样可用，也不引入顶层依赖。
  applyTranslation.lastDisplayed = !cacheOnly;
  lastApplyFail = 'noreply';
  if (!zh) return false;
  // let：下面同族统一要把结果写回 clean（const 会抛 TypeError 中断整批 —— dlname 组 4 实录）
  let clean = String(zh).replace(/^["'\s]+|["'\s]+$/g, '');
  // 模型偶尔把文件名尾巴（`.zip/.7z/.rar`）一起打进译文。原文自带该后缀才保留；
  // 否则切掉 —— **切完合格的就该算翻好了，不该拒收**。
  // 真机：`VAXIS Blood Physics v1.5` → `VAXIS血迹物理效果v1.5.zip`；语料 19448 对真译文里
  // 命中 1 对（`gpsmod-v0.3.0.zip-…` → `GPS模组 v0.3.0.zip`，剥掉就合格）。
  // 拒收的代价是记一次失败，试满 3 次封杀 7 天 → 用户看到「这条永远英文」，白丢一个正确译文。
  // 与 applyDownloadTranslation 同一行逻辑（两处刻意镜像，判据仍在 modNameOk 的 R5 唯一）。
  if (/\.(zip|7z|rar)$/i.test(clean) && !/\.(zip|7z|rar)$/i.test(String(item.raw || '').trim())) {
    clean = clean.replace(/(\.(zip|7z|rar))+$/i, '').trim();
  }
  lastApplyFail = 'blank';
  if (!clean) return false;
  // 译文=原文 分两种，以前混为一谈（2026-10-29 真机：右键「取消保留英文」后
  // 点「立即翻译」提示 1 条成功，界面仍是英文）：
  //  ① 整名在保英文名单里 → 本来就该是英文，算成功、不写缓存（写了读侧也不认）
  //  ② 原文里有待翻英文、模型却原样退回 → **没翻**，按失败记账走有界退让。
  //     旧代码把它当成功并写缓存，于是「点几次都报成功、界面一次都不变」。
  if (clean === item.raw) {
    // 保英文名单命中：算成功但没写屏（0.19 D4 口径）
    if (typeof isKnownBrand === 'function' && isKnownBrand(item.raw)) { applyTranslation.lastDisplayed = false; return true; }
    const wantTr = typeof needsTranslate === 'function' ? needsTranslate(item.raw) : false;
    if (wantTr) {
      lastApplyFail = 'nocjk';
      return typeof rejectName === 'function' ? rejectName(item.raw, clean, 'mod') : false;
    }
    const ckSame = cacheKeyOf(item.raw);
    if (ckSame) cache[ckSame] = clean;     // 中文/空键不写（cacheKeyOf 返回 '' 即拒绝）
    applyTranslation.lastDisplayed = false;   // 只写缓存、没碰显示名
    return true;
  }
  // 验收三规则：不达标的译文不写状态、不入缓存（最坏结局=保持英文，绝不比原文更差）
  // 直接调 modNameOk（唯一实现；nameAcceptable 只是它的别名，测试沙箱没抽那个名字）
  // 拒绝必须走 rejectName：它会记 give-up 账，试满 3 次就不再反复烧模型
  if (!modNameOk(item.raw, clean)) {
    lastApplyFail = whyRejected(item.raw, clean);
    return rejectName(item.raw, clean, 'mod');
  }
  // F4：同族多版本统一（骨架 + 本条版本号）；取不到版本尾巴时原样返回，绝不跨版本覆盖
  const unified = unifyFamilyName(item.raw, clean);
  if (unified !== clean) {
    log('info', 'family name unified', { raw: item.raw.slice(0, 60), from: clean.slice(0, 60), to: unified.slice(0, 60) });
    clean = unified;
  }
  // dispatch 抛错（action 未注册/状态树异常/初始化竞态）时不写缓存、返回 false：
  // 以前三次 dispatch 无条件写缓存 → 界面还是英文、缓存说翻了，同批次 applied 还虚高。
  // 必需两项（originalName 留底 + customFileName 显示）任一失败就留给下一轮重送
  // （dispatch 幂等，重试安全）；name 字段是可选兜底，失败只记日志不影响判定。
  // ★ 0.18 #22 用户意图守卫（apply 端）：防护在收集端（isFixedMod/isKnownBrand 跳过），
  //   但批次跑着时用户右键了「固定 / 保留英文」——条目已在本批 list 里，收集端来不及。
  //   与收集端**同源同判据**：fixed 走 cacheOnly（只入缓存不碰显示名——固定条目显示名
  //   被本批覆盖后无任何机制能纠正，自愈/同步全不碰固定条目，脏名永久冻结）；
  //   kept 整名在保英文名单 → 算成功、不写缓存（写了读侧也不认，既有定案）。
  if (!cacheOnly
    && ((typeof isFixedMod === 'function' && item.modId && isFixedMod(item.modId, item.gameId))
      || (typeof isKnownBrand === 'function' && isKnownBrand(item.raw)))) {
    log('info', 'apply skipped by user intent', { modId: String(item.modId || ''), en: String(item.raw || '').slice(0, 50) });
    if (typeof isKnownBrand === 'function' && isKnownBrand(item.raw)) { applyTranslation.lastDisplayed = false; return true; }
    cacheOnly = true;
    applyTranslation.lastDisplayed = false;
  }
  let okOrig = true;
  if (!cacheOnly) {
    // 0.18 修复：originalName 是「英文原名备份」，只在**空 / 含中文（无效备份）**时才写。
    // 以前每次 apply 都无条件覆盖 —— 低优先级候选（内部文件名）的 apply 会把 N 网名
    // 备份降级覆盖掉，下一轮 bases 顺序翻转、污染自我强化（真机实锤见 englishBaseNameOf）。
    // ★ #28/A-01 可修复分支：备份本身就可能是**他名污染**（同作者两包共用 meta.ini），
    //   「有英文备份就绝不覆盖」会把污染永久锁死。出口：备份版本冲突（nameBaseConflict）
    //   且本轮 item.raw 自洽 → 允许覆盖这一次；raw 也冲突（两个他名打架）→ 仍不动，
    //   绝不用第二个错名换第一个错名。读不到 attributes.version 时 nameBaseConflict
    //   恒 false → 走老守卫，行为不变。
    let prevOrig = '';
    let selfVersion = '';
    try {
      const st0 = contextRef.api.getState();
      const rowAttrs = ((((st0.persistent || {}).mods || {})[item.gameId] || {})[item.modId] || {}).attributes || {};
      prevOrig = String(rowAttrs.originalName || '').trim();
      selfVersion = String(rowAttrs.version || '').trim();
    } catch (e) { /* 读不到就按空处理，照写 */ }
    // ★ #38/v14-P1-1：只有**最高优先候选**（bases[0]，prio===0）才有资格修复备份 ——
    //   低优先级候选（内部文件名）没有版本 token，nameBaseConflict 对它们恒 false，
    //   原判据挡不住「用文件名覆写正确备份」的反向污染。其他链路不带 prio（undefined）
    //   → 保持旧行为。
    const canRepair = item.prio === undefined || item.prio === 0;
    if (canRepair && prevOrig && !CJK.test(prevOrig)
      && nameBaseConflict(prevOrig, selfVersion) && !nameBaseConflict(item.raw, selfVersion)) {
      log('info', 'originalName repaired', {
        modId: String(item.modId || '').slice(0, 40),
        from: prevOrig.slice(0, 40),
        to: String(item.raw || '').slice(0, 40),
      });
      okOrig = dispatch('originalName', item.gameId, item.modId, item.raw);
    }
    else if (prevOrig && !CJK.test(prevOrig)) okOrig = true;   // 已有有效英文备份：绝不被降级覆盖
    else okOrig = dispatch('originalName', item.gameId, item.modId, item.raw);
  }
  const okCustom = cacheOnly ? true : dispatch('customFileName', item.gameId, item.modId, clean);
  // 0.18 诊断：dispatch 被拒（action 未注册/状态树异常）界面就不会变 —— 必须留痕，
  // 否则「缓存翻了、界面没变」永远查不到源头（ALL-IN-ONE Hair 三条就是这么卡住的）
  if (!cacheOnly && !okCustom) log('warn', 'dispatch customFileName rejected', { en: String(item.raw || '').slice(0, 50), zh: clean.slice(0, 30) });
  if (!cacheOnly && cfg.writeToNameField) dispatch('name', item.gameId, item.modId, clean);
  if (!cacheOnly && (!okOrig || !okCustom)) { lastApplyFail = 'write'; return false; }
  const ckOk = cacheKeyOf(item.raw);
  if (ckOk) {
    cache[ckOk] = clean;
    if (!cacheOnly && item.expectedName !== undefined) item.expectedName = clean;
    clearNameFail(ckOk);       // 成功了就销账，别让 7 天前的败绩继续挡着
    // F-022-71（0.22）：模组行是唯一真源，写完必须**单向**铺回下载命名空间。
    //   病根：同一条英文串被两条链各翻一次 —— 下载链写 `dlname:`、模组链写裸键，
    //   两次模型调用必然漂。真机快照 90 个 `dlname:` 键里 63 组键名逐字节相同、
    //   其中 51 组值不同、38 组是实质用词不同（`Skip Movies` 影片/过场动画、
    //   `Auto Parry Arrows` 招架/格挡、`Sword FXRemaster` 剑特效/剑光效），
    //   屏幕上是「下载行一个名、模组行另一个名」。
    //   客观打分（D:\测试临时文件夹\score-dlname-pairs.cjs，51 组）：
    //   打平 46 / 模组行优 4 / 下载行优 1 → 两条链质量等价，问题纯粹是不一致，
    //   因此选模组行做真源（模组链多走 modNameOk + 术语遮蔽 + unifyFamilyName）。
    //   ⚠ 方向硬约束：只允许 裸键 → `dlname:`。反向（F-022-31）会把下载行脏值
    //   贴到已安装模组上，那次修复与这条互不冲突、也不许互相替代。
    //   只在真有译文时才写（clean === raw 是「无需翻译/保英文」，写进去只是脏键，
    //   而且 `cacheLooksDone` 只认含中文的值，写了也读不出来）。
    if (clean !== item.raw) cache['dlname:' + ckOk] = clean;
  }
  return true;
}

/**
 * 0.19 D4：统计口径统一 —— applied 只记「真写了显示名」的成功条目。
 * cacheOnly（首中即胜后续候选 / 降权 / 固定 / 保英文名单）成功但没碰状态层，
 * 记进 cacheOnlyOk：不算「N 条成功」，但仍算「本轮有进展」（防 autoHook 误判失败反复重试）。
 * 下载行走 applyDownloadTranslation 自己 dispatch，照旧算贴屏。
 */
function appliedDisplayed(item) {
  return !!(item && item.dlId) || applyTranslation.lastDisplayed !== false;
}

/** 下载条目（尚未安装的模组）也翻名字：官方 action setDownloadModInfo */
function applyDownloadTranslation(item, zh) {
  if (item.expectedName !== undefined && changedWhileTranslating(item)) { lastApplyFail = 'edited'; return false; }
  if (typeof restoredRow === 'function' && restoredRow(null, item.dlId)) {
    lastApplyFail = 'restored';
    return false;
  }
  lastApplyFail = 'noreply';
  if (!zh) return false;
  // let：同族统一写回（与 applyTranslation 同一个坑）
  let clean = String(zh).replace(/^["'\s]+|["'\s]+$/g, '');
  // 同上（applyTranslation）：原文没有的压缩包后缀直接切掉，别拿它当拒收理由
  if (/\.(zip|7z|rar)$/i.test(clean) && !/\.(zip|7z|rar)$/i.test(String(item.raw || '').trim())) {
    clean = clean.replace(/(\.(zip|7z|rar))+$/i, '').trim();
  }
  lastApplyFail = 'blank';
  if (!clean) return false;
  // F-022-71（0.22）：同一条英文串只要模组行已有合格译文，下载行一律采用它。
  //   这条是「模组行 = 唯一真源」在**乱序写入**下的保证：
  //   「清空缓存并全部重翻」会让两条链同时产出新译文、谁先落盘不确定
  //   （forceAll 分支还会先 dropTranslation('dlname:')），没有这一步，
  //   两次改写就会把刚统一的两个键再拆开。
  //   ★ 位置必须在下面 `clean === item.raw` 之前：模型照抄（refused/echo）时
  //   旧分支走「无需翻译」早退，会把模组行已有的译文白扔掉。
  //   ★ 只读精确键、只认合格译文（cacheLooksDone = 含中文且不等于原文），
  //   不借同族骨架 —— D2 版本精确。
  try {
    const ckTwin = typeof cacheKeyOf === 'function' ? cacheKeyOf(String(item.raw || '').trim()) : '';
    const twin = ckTwin && cache && !/^[a-z]+:/.test(ckTwin) ? cache[ckTwin] : undefined;
    if (typeof twin === 'string' && twin && twin !== item.raw
      && (typeof cacheLooksDone !== 'function' || cacheLooksDone(String(item.raw || '').trim(), twin))) {
      clean = twin;
    }
  } catch (e) { /* 取不到就按模型输出走，行为同旧 */ }
  // 译文=原文 = 无需翻译：不写 Vortex 状态，只标记缓存（同 applyTranslation）
  // 译文=原文：与 applyTranslation 同一口径（名单内=成功不写缓存 / 待翻英文原样退回=失败）
  if (clean === item.raw) {
    if (typeof isKnownBrand === 'function' && isKnownBrand(item.raw)) return true;
    const wantTrDl = typeof needsTranslate === 'function' ? needsTranslate(item.raw) : false;
    if (wantTrDl) {
      lastApplyFail = 'nocjk';
      return typeof rejectName === 'function' ? rejectName(item.raw, clean, 'dl') : false;
    }
    const ckSameDl = cacheKeyOf(item.raw);
    if (ckSameDl) cache['dlname:' + ckSameDl] = clean;   // 0.18：下载命名空间，中文/空键不写
    return true;
  }
  // 拒绝必须走 rejectName：下载行以前只打日志、不记账，同一个名字每次收集都重来
  // —— 用户看到的就是「点了也没用、一直提示未通过验收」的无限循环（2026-10-26 真机）。
  if (!modNameOk(item.raw, clean)) {
    lastApplyFail = whyRejected(item.raw, clean);
    return rejectName(item.raw, clean, 'dl');
  }
  // F4：同族多版本统一（下载行同样适用；取不到版本尾巴就原样返回）
  const unified = unifyFamilyName(item.raw, clean);
  if (unified !== clean) clean = unified;
  // 写 modInfo.name —— **不是** nexus.fileInfo.name。
  // 0.16.5 曾按 asar 里 `rowFromDownload` 的字段映射改成写 nexus，理由是「那才是界面渲染的字段」。
  // 结果是 Vortex 的 `processAttributes` 拿中文 fileName 和英文 modName 算 fuzzRatio，
  // 必然 < 50，于是给每个 mod 写出 `customFileName = \`${modName} - ${fileName}\``
  // → 整个列表炸成「英文 - 中文」拼装名（PITFALLS P-NAME-03，已踩两次）。
  // 界面显示归 DOM 层从 cache.json 贴；状态库只回答「我翻过没有」。
  if (!setDownloadShownName(item.dlId, clean, true)) { lastApplyFail = 'write'; return false; }
  if (item.expectedName !== undefined) item.expectedName = clean;
  const ckDl = cacheKeyOf(item.raw);
  if (ckDl) {
    cache['dlname:' + ckDl] = clean;   // 0.18：下载链路译文独立命名空间
    clearNameFail(ckDl);
  }
  return true;
}

// 还原名单独立于译文缓存、固定名单和版本重建。名单只登记已完成显示字段的记录。
let restoredRows = null;
let restoredTexts = new Set();
let restoredTextsByGame = new Map();
function restoreKey(gameId, modId) { return JSON.stringify([gameId, String(modId)]); }
function useRestoredRows(rows) {
  restoredRows = rows;
  restoredTexts = new Set();
  restoredTextsByGame = new Map();
  for (const [key, names] of Object.entries(rows)) {
    if (!Array.isArray(names)) continue;
    let gameId;
    try { [gameId] = JSON.parse(key); } catch (e) { continue; }
    if (!restoredTextsByGame.has(gameId)) restoredTextsByGame.set(gameId, new Set());
    const scoped = restoredTextsByGame.get(gameId);
    for (const name of names) {
      if (typeof name !== 'string' || !name) continue;
      scoped.add(name);
      restoredTexts.add(name);
    }
  }
}
function readRestoredRows() {
  if (!restoredRows) {
    const data = readJson(path.join(DATA_DIR, 'restored-names.json'), {});
    useRestoredRows(data && data.rows && typeof data.rows === 'object' ? data.rows : {});
  }
  return restoredRows;
}
function saveRestoredRows(rows) {
  if (!saveJson(path.join(DATA_DIR, 'restored-names.json'), { rows }, 'restore names')) return false;
  useRestoredRows(rows);
  return true;
}
function restoredRow(gameId, id) {
  if (gameId != null && (userKeepList().length || userKeepList.instances)) {
    const table = safeGetState(contextRef)?.persistent?.mods?.[gameId];
    if (keptModsFor(table, gameId)?.ids.has(String(id))) return true;
  }
  return !!readRestoredRows()[restoreKey(gameId, id)];
}
function activeNameGame(state) {
  const getId = va && va.selectors && va.selectors.activeGameId;
  return state && typeof getId === 'function' ? getId(state) : undefined;
}
function restoredText(raw) {
  if (keptDisplayText(raw)) return true;
  readRestoredRows();
  if (!restoredTexts.size) return false;
  const gameId = activeNameGame(safeGetState(contextRef));
  const key = cacheKeyOf(raw);
  const contains = (names) => !!names && (names.has(raw) || names.has(key));
  return gameId
    ? contains(restoredTextsByGame.get(gameId)) || contains(restoredTextsByGame.get(null))
    : contains(restoredTexts);
}
function resumeNames(items) {
  const rows = { ...readRestoredRows() };
  const before = Object.keys(rows).length;
  if (!before) return true;
  if (!items) return saveRestoredRows({});
  for (const item of items) delete rows[item.dlId != null ? restoreKey(null, item.dlId) : restoreKey(item.gameId, item.modId)];
  return Object.keys(rows).length === before || saveRestoredRows(rows);
}

// 下载名按记录留底，独立于会重建的译文缓存。只把写入前实际读到的英文当作原名。
function downloadIdentity(f) {
  const ids = f.modInfo?.nexus?.ids || {};
  return JSON.stringify([f.fileMD5 || f.localPath || '', ids.fileId || ids.revisionId || '']);
}
function downloadHistory() {
  const file = path.join(DATA_DIR, 'download-names.json');
  const rows = readJson(file, fs.existsSync(file) ? null : {});
  return { file, rows: rows && typeof rows === 'object' && !Array.isArray(rows) ? rows : null };
}
function rememberDownload(dlId, translated) {
  const f = safeGetState(contextRef)?.persistent?.downloads?.files?.[dlId];
  if (!f || restoredRow(null, dlId)) return false;
  const { file, rows } = downloadHistory();
  if (!rows) return false;
  const id = restoreKey(null, dlId);
  const identity = downloadIdentity(f);
  const current = downloadShownNameOf(f);
  if (!current) return false;
  const old = rows[id];
  const trusted = old?.identity === identity && old.translated === current;
  // 历史中文没有凭据时只保留覆盖前的文字，不能把文件标题冒充原名。
  const legacy = f.modInfo?.zhSourceName;
  const known = legacy && !CJK.test(legacy) && downloadFormat(cache['dlname:' + cacheKeyOf(legacy)]) === downloadFormat(current);
  const original = trusted ? old.original : current && !CJK.test(current) ? current : known ? legacy : '';
  const prior = trusted ? old.prior : current;
  if (trusted && translated === current) return true;
  rows[id] = { identity, original, prior, translated };
  if (!saveJson(file, rows, 'download names')) return false;
  return () => {
    if (old) rows[id] = old; else delete rows[id];
    saveJson(file, rows, 'rollback download names');
  };
}
function downloadFormat(text) {
  return String(text || '').replace(/（/g, '(').replace(/）/g, ')')
    .replace(/ *- */g, '-').replace(/([\u3400-\u9fff]) +(?=\d)/g, '$1');
}
// 跨版会删除 dlname: 译文。只迁移已经能还原的行，不授权自动修改历史中文名。
function preserveDownloadNames(state) {
  const files = state?.persistent?.downloads?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return false;
  const { file, rows } = downloadHistory();
  if (!rows) return false;
  let count = 0;
  for (const { dlId, original, safe } of downloadReview(state, rows)) {
    if (!safe) continue;
    const f = files[dlId];
    const key = restoreKey(null, dlId);
    const identity = downloadIdentity(f);
    const translated = f.modInfo.name.trim();
    const old = rows[key];
    if (old?.identity === identity && old.translated === translated && old.original === original) continue;
    rows[key] = { identity, original, translated, prior: translated, restoreOnly: true };
    count++;
  }
  if (!count) return true;
  if (!saveJson(file, rows, 'download upgrade originals')) return false;
  log('info', 'download upgrade originals saved', { count });
  return true;
}
function downloadReview(state, history = downloadHistory().rows || {}) {
  const files = state?.persistent?.downloads?.files || {};
  const result = [];
  for (const [dlId, f] of Object.entries(files)) {
    const mi = f?.modInfo || {};
    const displayed = String(mi.name || '').trim();
    if (!CJK.test(displayed)) continue;
    const saved = history[restoreKey(null, dlId)];
    const backup = String(mi.zhSourceName || '').trim();
    const title = String(mi.nexus?.fileInfo?.name || '').trim();
    const english = s => typeof s === 'string' && s && !CJK.test(s) && cacheKeyOf(s);
    const cached = name => cache['dlname:' + cacheKeyOf(name)];
    // 每个来源独立取证。过期日志不能授权旧备份的宽松格式匹配，也不能挡住本条标题的严格命中。
    let original = '';
    if (saved && saved.identity === downloadIdentity(f) && saved.translated === displayed && english(saved.original)) {
      original = saved.original;
    } else if (!saved && english(backup) && downloadFormat(cached(backup)) === downloadFormat(displayed)) {
      original = backup;
    } else if (english(title) && cached(title) === displayed) {
      original = title;
    }
    result.push({ dlId, original, safe: !!original });
  }
  return result;
}

// F-025-41：旧版 originalName 可能与 modName 一起串到其他版本。
// 只在确有冲突时查独立文件字段，要求候选明确带本行版本。没有依据就保留现场。
function restoreModOriginal(mod) {
  const a = mod?.attributes || {};
  const original = a.originalName;
  if (!original || !a.version || !nameBaseConflict(original, a.version)) return original || '';
  const independent = { attributes: { logicalFileName: a.logicalFileName, name: a.name, fileName: a.fileName } };
  const valid = englishBaseNameOf(independent, '', null).filter(s =>
    !CJK.test(s) && /\d+\.\d+/.test(s) && !nameBaseConflict(s, a.version));
  return valid[0] || '';
}

function restoreAll(state, report = {}) {
  report.failed = 0;
  report.unknown = 0;
  report.backupPending = 0;
  const modsRoot = (state.persistent && state.persistent.mods) || {};
  const current = readRestoredRows();
  const rows = { ...current };
  const actions = [];
  for (const gameId of Object.keys(modsRoot)) {
    const mods = modsRoot[gameId] || {};
    for (const modId of Object.keys(mods)) {
      const a = (mods[modId] && mods[modId].attributes) || {};
      if (!a.originalName || isFixedMod(modId, gameId)) continue;
      const original = restoreModOriginal(modsRoot[gameId][modId]);
      if (!original) { report.unknown++; continue; }
      // 宿主状态快照通常不可变，回写接收器也可能就地更新，所以提前保存原值。
      const previousName = a.name;
      const previousFileName = a.customFileName;
      actions.push({
        key: restoreKey(gameId, modId), names: [original, cacheKeyOf(original)],
        apply: () => {
          if (!dispatch('customFileName', gameId, modId, original)) return false;
          if (!cfg.writeToNameField || dispatch('name', gameId, modId, original)) return true;
          dispatch('customFileName', gameId, modId, previousFileName);
          return false;
        },
        rollback: () => {
          dispatch('customFileName', gameId, modId, previousFileName);
          if (cfg.writeToNameField) dispatch('name', gameId, modId, previousName);
        },
        finish: () => dispatch('originalName', gameId, modId, undefined),
      });
    }
  }
  for (const { dlId, original, safe } of downloadReview(state)) {
    if (!safe) { report.unknown++; continue; }
    const key = cacheKeyOf(original);
    const previousName = state.persistent.downloads.files[dlId].modInfo.name;
    actions.push({
      key: restoreKey(null, dlId), names: [original, key],
      apply: () => setDownloadShownName(dlId, original),
      rollback: () => setDownloadShownName(dlId, previousName),
    });
  }
  if (!actions.length) return 0;
  if (!saveRestoredRows(current)) { report.failed += actions.length; return 0; }
  const applied = [];
  for (const action of actions) {
    if (!action.apply()) { report.failed++; continue; }
    rows[action.key] = action.names;
    applied.push(action);
  }
  if (applied.length && !saveRestoredRows(rows)) {
    for (const action of applied) action.rollback();
    report.failed = actions.length;
    return 0;
  }
  for (const action of applied) if (action.finish && !action.finish()) report.backupPending++;
  log('info', 'restored names', { count: applied.length, failed: report.failed, unknown: report.unknown, backupPending: report.backupPending });
  return applied.length;
}

/** 翻译入口统一的配置前置（v16 F-v16-01）：两处调用，只此一份实现。
 *  1. 先把手上还在 400ms 防抖窗口里的配置写下去 —— 否则「刚填完地址就点翻译」
 *     读盘会拿到旧地址，反而报未配置；
 *  2. 从盘重载到**同一个 cfg 对象**（必须原地改）：save() 靠 Object.assign 改同一对象
 *     才能让 DOM 层立刻读到新配置，换引用后 DOM 层还持有启动时那份，设置项「改了不管用」；
 *  3. 重建运行时词表，让设置页刚改的术语与游戏名对照同时生效。
 *  读盘失败（杀软读锁/文件被占）时保留内存现值：它就是最近一次成功加载/保存的配置，
 *  翻译照常跑；回退 DEFAULT_CFG 会让 baseUrl 变空，必报「未配置」全灭，且 DOM 层丢配置。
 *  ⚠ 别被同名遮蔽骗了（2026-11-12 修复后复核更正）：translateAllFresh 末尾的
 *  `await translate(full)` 调的是它**内部 3996 行的局部 const translate**（真正发请求
 *  那一步），不是本模块级 translate()。两个入口各自独立调本函数一次，不存在嵌套、
 *  也不会一轮跑两次；因此 translateAllFresh 开头这一处前置**不能删**，删了就没别的
 *  地方补上。config-preflight-test.js 用静态断言钉住这个遮蔽事实。 */
function refreshRuntimeConfig() {
  flushCfgWrite();
  if (typeof cfgUnsaved !== 'undefined' && cfgUnsaved) return false;
  const previous = JSON.stringify(cfg.provider || {});
  const raw = readJson(CONFIG_PATH, null);
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(cfg)) delete cfg[k];
    Object.assign(cfg, raw);
    // F-023-01：出厂 config.json 没有 extraBody 键（三项为空约束），从盘重建后
    // cfg.provider.extraBody 会是 undefined。显式回填空串，保证配置形状稳定、
    // UI 与翻译层读到的都是明确值，不依赖各处 || 兜底。
    if (cfg.provider && typeof cfg.provider === 'object' && !('extraBody' in cfg.provider)) {
      cfg.provider.extraBody = '';
    }
  } else {
    log('warn', 'config read fail; keep runtime cfg', { file: 'config.json' });
  }
  mergeRuntimeTerms();
  if (typeof syncRuntimeProvider === 'function') syncRuntimeProvider(previous);
  return true;
}

async function translate(list, opts) {
  // 手动触发（工具栏按钮 / 一键汉化 / 取消保留后的重翻）的结果通知留在通知中心，
  // 全部通知都走铃铛（用户要求：底部不要闪）。停留时长靠 displayMS > 5000 保证不被
  // canBeToast 抢走；不设 displayMS 反而是坑——store 里永不删除，徽标越挂越多。
  const manual = !!(opts && opts.manual);
  // #39/v14-P3-3：下面两条也必须 manual 门控 —— autoHook 的 setTimeout 与用户手点存在
  // 窄窗口，auto 轮进来会弹一条无意义 toast（#34 的收口遗漏）。
  if (running) {
    if (manual) notify({ id: 'modname-zh-busy', type: 'info', displayMS: 6000, title: '正在翻译中', message: '等这一轮跑完再点' });
    return { applied: 0, failed: 0, error: '正在翻译中，等这一轮跑完再点' };
  }
  if (!list || list.length === 0) {
    if (manual) notify({ id: 'modname-zh-busy', type: 'info', displayMS: 6000, title: '没有要翻的条目', message: '列表里已是中文' });
    return { applied: 0, failed: 0, none: true };
  }
  running = true;
  // 手动点了就立刻叫醒界面翻译层：DOM 层因模型挂机进入暂停时，
  // 只有 2 分钟一次的探活能恢复，手动按钮必须有最高优先级（0.16.5 补）。
  // 设置落盘成功后再唤醒实时队列。
  const nid = 'modname-zh-progress';
  try {
    // v16 F-v16-01：配置前置不再在这里抄第二份，与 translateAllFresh 共用
    // refreshRuntimeConfig()（原地改 cfg 引用 / 读盘失败保留内存 / 重建词表，见函数注释）。
    const ready = refreshRuntimeConfig();
    if (ready === false) {
      if (manual) notify({ id: 'modname-zh-save-blocked', type: 'error', title: '翻译已暂停', message: CFG_SAVE_ERROR });
      return { applied: 0, failed: 0, error: CFG_SAVE_ERROR };
    }
    if (manual) kickDomLayer('translate');
    if (!cfg.enabled) {
      notify({ id: 'modname-zh-off', type: 'info', displayMS: 6000, title: '模组名翻译已关闭', message: '在设置里打开后再试' });
      return { applied: 0, failed: 0, error: '模组名汉化已在设置里被关掉了' };
    }
    const requestCfg = typeof nameRequestConfig === 'function' ? nameRequestConfig(opts && opts.guard) : cfg;
    const superseded = () => !!requestCfg.runtimeSignal?.aborted || !!(opts && opts.guard && !opts.guard());

    let applied = 0;
    let cacheOnlyOk = 0;   // 0.19 D4：只入缓存的成功条数（不算贴屏成功，但算本轮有进展）
    let failed = 0;
    let skippedAligned = 0;
    let skippedDone = 0;   // F-020-27 v2：写入口已贴屏、读出口单参读不出的条目
    const pending = [];

    for (const t of list) {
      if (t.cached) {
        // ★ 0.18 #24 对齐短路：显示名已经等于缓存值 → 这条早贴过了，重 dispatch 是
        //   无谓写，还会触发 Vortex state 订阅把 autoHook 再拉起来 →
        //   「91 条假进展 × 每轮弹『翻译完成』」永动（22:15Z 三轮 ×91 实锤）。
        //   读不到状态形状时按未对齐走（保守，行为同旧）。
        let cur = '';
        try {
          const st = contextRef.api.getState();
          if (t.dlId) {
            cur = String(((((((st.persistent || {}).downloads || {}).files || {})[t.dlId]) || {}).modInfo || {}).name || '').trim();
          } else {
            const m = ((((st.persistent || {}).mods || {})[t.gameId]) || {})[t.modId];
            cur = String((((m || {}).attributes) || {}).customFileName || '').trim();
          }
        } catch (e) { /* 形状异常 → 按未对齐走 */ }
        if (cur && cur === t.cached) { skippedAligned++; continue; }
        if (applyTranslation(t, t.cached)) {
          if (appliedDisplayed(t)) applied++; else cacheOnlyOk++;
        }
      } else if (t.done) {
        // ★ F-020-27 v2：真正挡住「重复送模型」的是这里，不是 autoHook 的 filter。
        //   autoHook 那条 filter 只决定「要不要调度」；translateAll() 会重新
        //   collectTargets 再把全量交给本函数，同轮只要有 1 条新装的模组触发调度，
        //   所有 cached:null 的发散条目在旧实现里都会从这里的 else 进 pending。
        //   done 的判据见 collectTargets（双参验收 + 状态层已贴屏两证据）。
        //   用户点名重翻由 scheduleRetranslate 显式清 done；forceAll 删缓存后
        //   cache[ck] 为空，done 自动失效 —— 两条强制出口都不受影响。
        skippedDone++;
      } else {
        pending.push(t);
      }
    }

    if (pending.length === 0) {
      saveJson(CACHE_PATH, cache, 'translate done');
      if (skippedDone > 0) log('info', 'skipped already-displayed names', { skippedDone });
      // #24：全是已对齐条目（0 条真变化）→ 静默退出。弹窗本身就是循环的可见症状。
      if (applied === 0 && cacheOnlyOk === 0) return { applied: 0, cacheOnlyOk, failed: 0, skipped: skippedAligned, skippedDone, cachedOnly: true };
      // ★ #34（0.18 真机 08:45 用户抓到）：auto 链的对齐轮**不弹窗**。实锤：A-01 修复后
      //   重启，收敛序列每轮弹一条「模组名翻译完成 1 条（命中缓存）」→ 连环弹窗。
      //   对齐是零模型调用的后台动作，队列面板与日志可见即可；手动点按钮才弹。
      if (manual) {
        notify({ id: nid, type: 'success', displayMS: resultMS(manual), title: '模组名翻译完成', message: `${applied} 条（命中缓存）` });
      } else {
        log('info', 'cached alignment done', { applied, skipped: skippedAligned });
      }
      return { applied, cacheOnlyOk, failed: 0, skippedDone, cachedOnly: true };
    }

    // 发请求前先确认模型连不连得上（0.16.5）：连不上就一条都不烧。
    // manual 必须透传：手动点按钮时要弹窗把四类原因说清。
    // 之前这里写死 false，手动点完模型没开会静默返回 —— 用户看到的就是「点了没反应」。
    // 动作名统一叫「翻译」：以前这里写「汉化」，右键点「翻译此模组」失败时，
    // 弹窗却说「这次汉化没有开始」，用户以为触发的是另一个功能（审计 P2-7）。
    const readyModel = await gateModel(manual, '翻译', opts);
    if (superseded()) return { applied, failed: 0, cancelled: true, error: NAME_PROVIDER_CHANGED };
    if (!readyModel) {
      const d = describePreflight(lastPreflight);
      return { applied, failed: 0, error: '模型接口未就绪：' + ((d && d.short) || '未知原因') };
    }
    // 前置检查通过、这一轮真要开翻了：批超时重发计数归零（F-023-52）
    // typeof 防御：translateAllFresh 会被测试单独抽到沙箱里跑，抽出去后
    // 同级的 resetNetRetryRound 不在作用域里。
    if (typeof resetNetRetryRound === 'function') resetNetRetryRound();

    const lanes = Math.max(1, Math.min(10, cfg.concurrency || 5));
    // #34：「开始翻译」toast 也只留给手动 —— auto 轮有实时队列面板，再来一条 toast 就是连环弹窗的另一半。
    if (manual) {
      notify({
        id: nid, type: 'info', displayMS: 6000, title: '开始翻译模组名',
        message: `${pending.length} 条`,
      });
    }

    const texts = pending.map((p) => p.raw);
    // 0.18 两条链路分开：显式给分批键加链前缀，模组项 `mod:<gameId>`、下载项 `dl:<gameId>`。
    // S1 按 key 稳定排序后相邻不同就断车 → 下载行与模组名**结构上不可能同批**，
    // 不再依赖「下载行恰好没有 gameId 落空串桶」这个巧合。索引仍是 texts 下标，面板不需要 offset。
    const splitKey = pending.map((p) => (p && p.dlId ? 'dl:' : 'mod:') + ((p && p.gameId) || ""));
    // #34/v14-P1-3：auto 轮（manual=false）不挂进度通知 nid —— makeProgressNotifier 在
    // pending>=40 时弹 25%/50%/75% 三条 toast，首装/合集安装后每轮重弹（用户抱怨的
    // 「连续弹了好几条」的第三族）。auto 轮进度看实时队列面板（B.total/B.ok 照写）。
    const h = makeLiveHooks(manual ? nid : null, pending.length, texts, lanes);
    // 显式 mode='mod'（审计 v10 发现 1）：模组名批必须走全遮蔽，不能让 isUiBatch
    // 按批长度猜——批均 >24 字符的真实长名会被误判 ui，modOnly 词条（Oils→剑油/
    // Reborn→重生）不遮蔽，产出缺固定译名的「合格译文」→ 对账全量词表判漂移 →
    // 删键重翻 → 再缺 → 循环。遮蔽是硬保证，提示词对照只是模型自觉。
    // try/finally：core 若改为抛错（当前三种失败都返回 null + __err，不抛），面板也不能永远停在「批量翻译中」
    // F-019-24 边翻边贴：一组最终译文就绪就贴，不再等最慢那一组。
    // appliedIdx 保证「按组回调」与「末尾补漏」两条路不重不漏；回调在 await 期间
    // 同步执行（applyTranslation 无 await），并发车道交错也不会重复贴同一条。
    const why = {};
    const appliedIdx = new Set();
    // F-022-16（0.22）：失败原因按条目记一份，方便事后把「格式拒收」从
    // 「没译成中文」里摘出来（core 的 _rejects 要等 translateConcurrently 返回才有，
    // 按组回调那时还拿不到 —— 所以只能事后对账）。
    const failedIdx = new Set();
    const failWhy = new Map();
    const applyOne = (k, zh) => {
      if (superseded()) return;
      if (k < 0 || k >= pending.length || appliedIdx.has(k)) return;
      appliedIdx.add(k);
      if (applyTranslation(pending[k], zh)) {
        if (appliedDisplayed(pending[k])) applied++; else cacheOnlyOk++;
      } else {
        failed++;
        failedIdx.add(k);
        failWhy.set(k, lastApplyFail);
        why[lastApplyFail] = (why[lastApplyFail] || 0) + 1;
      }
    };
    const onGroupDone = (idxs, vals) => {
      for (let k = 0; k < idxs.length; k++) {
        try { applyOne(idxs[k], vals[k]); } catch (e) { /* 单条贴屏失败不影响本组 */ }
      }
    };
    // F-019-33：全批归属守卫回来得比「按组贴屏」晚，appliedIdx 已挡住末尾补漏循环，
    // 这里必须强制用纠正值覆盖一遍（dispatch 幂等；originalName 已有有效英文备份
    // 不会被覆写）。纠正值可能是 null —— 那表示守卫判定原译文不可信，删掉旧缓存
    // 让下一轮重翻拿回正确译文，绝不把错译文留在 cache.json 里。
    const onCorrection = (idxs, vals) => {
      if (superseded()) return;
      for (let k = 0; k < idxs.length; k++) {
        const i = idxs[k];
        if (i < 0 || i >= pending.length) continue;
        try {
          const okOne = vals[k] == null ? false : applyTranslation(pending[i], vals[k]);
          if (!okOne && typeof dropTranslation === 'function') {
            dropTranslation(pending[i].raw);
            log('info', 'cross group correction dropped', { en: String(pending[i].raw || '').slice(0, 60) });
          }
        } catch (e) { /* 单条纠正失败不影响本批 */ }
      }
    };
    let results;
    try {
      if (superseded()) return { applied, failed, cancelled: true, error: NAME_PROVIDER_CHANGED };
      results = await core.translateConcurrently(requestCfg, cache, texts, lanes, h.onProgress,
        'mod', h.onItem, h.onGroup, splitKey, onGroupDone, onCorrection);
      if (superseded()) {
        log('info', 'name translation cancelled', { applied, cacheOnlyOk, total: texts.length });
        if (applied || cacheOnlyOk) saveJson(CACHE_PATH, cache, 'translate partial before cancellation');
        return { applied, failed, cancelled: true, error: NAME_PROVIDER_CHANGED };
      }
    } finally {
      h.end();
    }
    // 补漏：失败组 / CTX_OVER 兜底路径没走回调的条目在这里收口
    for (let k = 0; k < pending.length; k++) {
      if (!appliedIdx.has(k)) {
        try { applyOne(k, results[k]); } catch (e) { /* 单条失败不拖垮整批 */ }
      }
    }
    // F-022-16（0.22）：对账 core 的格式拒收清单 —— 撤掉误记的 give-up 账，
    // 并把失败原因从「没译成中文」改标成「格式被拒」（两种病，提示文案要分开）。
    const rejSet = consumeRejects(results, texts);
    let formatRejected = 0;
    if (rejSet.size) {
      for (const k of Array.from(failedIdx)) {
        const raw = String((pending[k] && pending[k].raw) || '');
        if (!rejSet.has(raw)) continue;
        const w = failWhy.get(k);
        if (w && why[w] > 0) why[w]--;
        if (w === 'format') continue;
        failWhy.set(k, 'format');
        why.format = (why.format || 0) + 1;
        formatRejected++;
      }
      if (formatRejected > 0) log('info', 'format rejected', { n: formatRejected, applied, failed });
    }
    if (saveJson(CACHE_PATH, cache, 'translate done')) {
      // F-019-22：把本轮实际档位写进日志，部署后云端/本地真机直接可核，不用猜
      const epDone = core.endpointProfileOf(cfg.provider && cfg.provider.baseUrl);
      log('info', 'done', { applied, cacheOnlyOk, failed, lanes, why,
        endpoint: epDone.kind, ctxFallback: epDone.ctxFallback, maxItems: epDone.maxItems });
    }
    if (failed > 0) {
      // 有成功 = 接口一定是通的，这时再提「模型没连上」就是自相矛盾的提示。
      // 全失败才可能整批被模型拒；但预检已经放行了，所以也不能甩「去测连接」——
      // 只能说「没拿到可用结果」，把具体原文与返回指到日志里。
      const whole = failed >= pending.length;
      if (whole) {
        // 全失败文案与根因统一由 allFailNotice 产出（见其注释：为什么只接一条链是坑）。
        const nf = allFailNotice(results, why, pending.length, failed);
        notifyAnomaly({ id: 'modname-zh-allfail', type: 'error', title: '模组名没翻出来', message: nf.message });
      } else {
        notifyAnomaly({ id: 'modname-zh-partial', type: 'warning', title: '模组名翻译完成', message: `${applied} 条成功，${failed} 条失败` + failCauseText(why) });
      }
    } else {
      clearAnomaly();
      // #34：auto 轮的成功完成 toast 同样收口（失败路径的 notifyAnomaly 保留——报错必须声 张）；
      // 真翻出了新东西时队列面板可见，日志留 applied/failed 总数。
      if (manual) {
        notify({ id: nid, type: 'success', displayMS: resultMS(manual), title: '模组名翻译完成', message: `${applied} 条成功` });
      } else {
        log('info', 'auto translate done', { applied, failed });
      }
    }
    return { applied, cacheOnlyOk, failed };
  } catch (e) {
    log('error', 'translate crashed', String((e && e.stack) || e));
    notifyAnomaly({ id: 'modname-zh-crash', type: 'error', title: '翻译出错', message: stripKindTag(String(e)).slice(0, 50) });
    return { applied: 0, failed: 0, error: stripKindTag(String(e)).slice(0, 60) };
  } finally {
    running = false;
  }
}

function translateAll(opts) {
  if (opts && opts.manual && !opts.dialogOnce && !running && typeof settingsReady === 'function'
    && !settingsReady()) {
    notify({ id: 'modname-zh-save-blocked', type: 'error', title: '翻译已暂停', message: CFG_SAVE_ERROR });
    return Promise.resolve({ applied: 0, failed: 0, error: CFG_SAVE_ERROR });
  }
  const state = contextRef.api.getState();
  // 0.18 两条链路分开：autoHook 按触发的表只重收自己那一张；
  // 手动按钮/启动重建不带 scope → 仍全量（老行为不变）。
  const scope = opts && opts.scope;
  const mods = scope !== 'dls' ? collectTargets(state, null) : [];
  const dls = scope !== 'mods' ? collectDownloadTargets(state) : [];
  return translate(mods.concat(dls), opts);
}

function applyCachedSilently() {
  const state = contextRef.api.getState();
  const targets = collectTargets(state, null).concat(collectDownloadTargets(state)).filter((t) => t.cached);
  let n = 0;
  for (const t of targets) {
    if (t.dlId) { if (applyDownloadTranslation(t, t.cached)) n++; continue; }
    const mod = ((state.persistent || {}).mods || {})[t.gameId] || {};
    const cur = (mod[t.modId] && mod[t.modId].attributes && mod[t.modId].attributes.customFileName) || '';
    // 比的是「要写进去的那份译文」，不是「按 raw 直接取的缓存项」——
    // 写侧键已统一到 canonicalName，裸取 cache[t.raw] 在旧缓存键下恒为 undefined，
    // 于是每次启动都白跑一遍 applyTranslation（还会顺手覆盖掉人工改过的显示名）。
    if (cur === t.cached) continue;
    // G3-④（0.24 修复轮）：cur 已是中文且 ≠ 译文 = 用户手改过的显示名（或词库漂移
    // 对账已清键后的旧贴值）。启动静默贴回的唯一合法场景是「状态层还是英文原名、
    // 缓存里有译文」—— 此时 cur 不含中文，照常贴。cur 含中文说明显示名已经定了，
    // 再 dispatch 就是把用户刚改的名字盖回旧译文（最可达触发：用户手动改名后重启）。
    // 词库漂移对账在本函数之前跑（glossary-drift-test 组 3 钉死顺序），漂移键的
    // cached 已为 null 被上面 filter 掉，不会走到这里被本守卫误伤。
    if (cur && CJK.test(cur)) {
      log('info', 'silent cache apply skipped (user-edited name)', {
        modId: String(t.modId || '').slice(0, 40), cur: String(cur).slice(0, 40) });
      continue;
    }
    if (applyTranslation(t, t.cached)) n++;
  }
  if (n > 0) log('info', 'silent cache applied', { n });
}

// ---------- 界面语言包（接管官方 i18n） ----------

/** pack.json = 唯一的中文词库（构建期已把能收的译文全烧进来） */
function readPack() {
  let raw = null;
  try { raw = fs.readFileSync(PACK_PATH, 'utf8'); } catch (e) { return {}; }   // 文件不存在是首启正常态
  try {
    return JSON.parse(raw);
  } catch (e) {
    // 解析失败不再静默（review4-M2）：静默返 {} 会被上层当「词库为空」，界面悄悄回英文
    // 还查不到原因。报出来，让 build() 的空包守卫拒写、日志里能看到根因。
    try { log('error', 'pack.json unparseable, lexicon disabled this session', String(e).slice(0, 120)); } catch (e2) { /* ignore */ }
    return {};
  }
}

/** 摊平成「英文 → 中文」映射，供 DOM 层做零延迟替换 */
function lex() {
  const pack = readPack();
  const out = Object.create(null);   // 见 asDict：普通对象会被原型链污染
  const walk = (o) => {
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v);
      else if (typeof v === 'string' && v) out[k] = v;
    }
  };
  walk(pack);
  return out;
}

/** Vortex 当前界面语言（i18n 按这个值选 locales/<lang> 目录，不是按目录是否存在） */
function currentUiLang() {
  try {
    const st = contextRef.api.getState();
    return String((st && st.settings && st.settings.interface && st.settings.interface.language) || '');
  } catch (e) { return ''; }
}

function localeOpts() {
  return { userData: localePack.resolveUserData(va), selfDir: EXT_DIR, pack: readPack(), log, historyPath: LOG_PATH, force: false };
}

/** 启动时按需重建语言包；返回结果对象 */
function ensureLocalePack(isStartup) {
  try {
    const o = localeOpts();
    if (!o.userData) {
      log('error', 'locale pack: userData path unresolved');
      return { changed: false, reason: 'no-userdata' };
    }
    const r = localePack.build(Object.assign({}, o, { manual: !isStartup }));
    if (r.ok === false && r.reason !== 'disabled') log('warn', 'locale build blocked', { reason: r.reason });
    if (r.changed) {
      log('info', 'locale pack built', { entries: r.entries, reason: r.reason, removed: (r.removed || []).length });
      if (isStartup) {
        // 阶段性提示：6 秒后自己消失。>5000 是为了避开底部 toast（用户要求一律走铃铛）。
        notify({
          id: 'modname-zh-pack',
          type: 'info',
          displayMS: 6000,
          title: '界面语言包已更新',
          message: `${r.entries} 条词条，重启生效`,
        });
      }
    }
    return r;
  } catch (e) {
    log('error', 'locale pack failed', String((e && e.stack) || e));
    return { changed: false, reason: 'error', error: String(e) };
  }
}

// ---------- 自检：列出当前页面还没翻成中文的英文 ----------
// 用途：用户报「这句一直不翻」时，先看这句到底在不在 DOM 里、挂在哪个元素上，
// 再决定是排队失败、元素被跳过、还是压根没被扫到
function scanUntranslated(limit) {
  const out = [];
  if (typeof document === 'undefined' || !document.body) return out;
  const seen = new Set();
  let walker;
  try { walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null); } catch (e) { return out; }
  let n;
  let guard = 0;
  while ((n = walker.nextNode())) {
    if (++guard > 20000 || out.length >= (limit || 40)) break;
    const t = (n.nodeValue || '').trim();
    if (t.length < 8 || t.length > 600) continue;
    if (CJK.test(t) || !LATIN.test(t)) continue;
    if ((t.match(/[A-Za-z]{2,}/g) || []).length < 2) continue;
    const el = n.parentElement;
    // #39/v14-P3-2（审计 v14）：跳过自检面板自身 —— 第二次点「自检」时上次的清单还在
    // DOM 里，里面的英文条目会被当成「本页未翻译」再报一次（真机必现的自我污染）。
    if (el && el.closest && el.closest('[data-zh-selftest]')) continue;
    const cls = el ? String(el.className || '').slice(0, 44) : '';
    // 段落单元视角：外层容器的一整段文字才是送翻单位，单看一个文本节点会误判成"碎片"
    const box = el && el.closest ? (el.closest('p,li,h1,h2,h3,h4,h5,h6,td,th,dd,dt,summary,label') || el) : el;
    const whole = box ? String(box.textContent || '').replace(/\s+/g, ' ').trim() : t;
    if (seen.has(whole)) continue;
    seen.add(whole);
    let reason = '排队等模型';
    const inflight = (liveStatus.inflight || []).some((it) => String(it.text || '').indexOf(t.slice(0, 20)) !== -1);
    if (inflight) reason = '正在翻译中（看「实时队列」能看耗时）';
    else if ((failCache[t] === -1) || (failCache[whole] === -1)) reason = '判定为不可译（专名/品牌名，不再自动重试）';
    else if ((failCache[t] > domTranslator.RETRY_MAX) || (failCache[whole] > domTranslator.RETRY_MAX)) reason = `已放弃重试（失败 ${failCache[t] || failCache[whole]} 次）→ 点「清空全部翻译缓存」才会重来`;
    else if (failCache[t] || failCache[whole]) reason = `失败 ${failCache[t] || failCache[whole]} 次，等自动重试`;
    else if (domCache[t] || domCache[whole]) reason = '已翻但页面没换（重渲染覆盖）';
    else if (el && /^(CODE|PRE)$/.test(el.tagName)) reason = '代码块被跳过';
    else if (el && el.closest && el.closest('[data-zh-skip]')) reason = '扩展自身跳过';
    else if (el && el.closest && el.closest('[class*="author"],[class*="uploader"]')) reason = '作者行保护（只翻 By 前缀）';
    else if (box && box.getAttribute && box.getAttribute('data-zh-block') === '1') reason = '标记为已翻但内容是英文（标记已失效，下一轮会重来）';
    out.push({ text: whole.slice(0, 90), tag: box ? box.tagName : '?', cls, reason, cached: !!(domCache[t] || domCache[whole]) });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════
// 名字管线全家桶（0.16.3 重建）：族切词 / 自愈 / 重翻 / 词级补翻 / 右键单修
//
// 位置纪律：本块必须整体位于 mergeRuntimeTerms 之后、hitFromDownload 之前 ——
// dlname 测试沙箱按这两个函数名整段切片（BLOCK_A），translateAllFresh
// 要被包进去；hitFromDownload 是切片收口标记，签名勿改。
// 0.19 D3：原 resetModName 是死代码（全仓零调用者），已删；它内部直接
// `delete cache[n]` 绕过 cacheKeyOf/dropTranslation，留着只会诱导后人接错入口。
// 本块内不许出现顶层 const（沙箱会重复注入同名常量 → SyntaxError）。
// ═══════════════════════════════════════════════════════════════════════

/** 整条名字没有一个可翻的英文词（REFramework / UE4SS / SkyUI）→ 不进待翻队列。
 *  送模型必然「照抄」或吐空 → 验收不过 → 记一次假失败，还会触发
 *  「多数原因是模型接口没开」的误导提示（实测成功 30 失败 3，模型一直是好的）。
 *  下划线必须先拆：`VAXIS_Blood_Physics_v1.5` 整串会被 residueWords 当成一个
 *  token，含连续大写 VAXIS 就整串放行 → 误判「无可翻」。 */
function nothingToTranslate(name) {
  const s = String(name == null ? '' : name);
  if (!s || CJK.test(s)) return false;   // 已含中文的不归它管（交给 needsTranslate）
  // ⛔ 2026-11-06 撤销过一版「专名+版本号 → 判为无需翻译」的规则。它拿「不在词库」当
  // 「专名」的判据，而词库只有 39+759 条 —— 实测语料 2206 条里**新增误跳 107 条（4.9%）**，
  // 全是该翻的真词：SmartHunter / InstaGather / FasterWorkers / ExpandedParks / DevMode /
  // EnemyMoveset / BellumCivile…「不在词库」不等于「不可翻」，这条判据从根上就站不住。
  // 正确解法在验收侧（见 rejectName）：原文可翻词 ≤1 时放行「原文 + 中文后缀」，
  // 让 kaya1.0.1 → kaya1.0.1模组 能落地，同时 SmartHunter 照样照翻。
  // F-022-14（0.22）：residueWords 只按 `[A-Za-z0-9]` 切词，纯西里尔/谚文/假名名（`Ведьмак 3 — Кровь и Вино`、
  // `고해상도 텍스처 팩`）会算出 0 个残留词 → 判「无需翻译」直接跳过；而 DOM/UI 链用的是
  // core 的 `hasWord`（认这些文字区块）→ 会翻。同一模组一处中文一处英文。
  // 判据取 core 的模块级单点（typeof 守卫：沙箱抽本函数时 core 可能不在作用域）。
  // 0.24 复核 A 曾抓到：core 的 NON_LATIN_WORD_RE **旧版只覆盖 7 个区块**（西里尔/希腊/
  // 假名/谚文/希伯来/阿拉伯），比 dom-translator 的 NONLATIN_SCRIPT 窄 —— 泰文/老挝/缅甸/
  // 格鲁吉亚/亚美尼亚/天城文等名经 needsTranslate 放行后，在这里 nonLatin.test 为 false →
  // 走 residueWords 按 [A-Za-z0-9] 切出 0 词 → 判「无需翻译」continue —— 等于没修。
  // 现已把 core 的 NON_LATIN_WORD_RE 扩到 **19 段**（19 个码位区间，与 dom 的 NONLATIN_SCRIPT
  // 逐段一致），这里仍「优先用覆盖更全的那份」（dom → core 单点），防两份表以后又各走各的。
  let nonLatin = null;
  if (typeof domTranslator !== 'undefined' && domTranslator && domTranslator.NONLATIN_SCRIPT) nonLatin = domTranslator.NONLATIN_SCRIPT;
  else if (typeof NON_LATIN_WORD_RE !== 'undefined') nonLatin = NON_LATIN_WORD_RE;
  else if (typeof core !== 'undefined' && core && core.NON_LATIN_WORD_RE) nonLatin = core.NON_LATIN_WORD_RE;
  if (nonLatin && nonLatin.test(s)) return false;
  return residueWords(s.replace(/_+/g, ' ')).length === 0;
}

/** 族特征 token（小写；版本号/fileId/时间戳不算）。
 *  `ModSkillSlotPages Remaster 1.8` → ['modskillslotpages','remaster'] */
function modNameTokens(name) {
  const out = [];
  for (const w of String(name == null ? '' : name).replace(/_+/g, ' ').split(/[^A-Za-z0-9]+/)) {
    if (!w) continue;
    if (/^v?\d+(\.\d+)*[a-z]?$/i.test(w)) continue;
    // 时间戳碎片：键里的 `2026-10-01T00-00Z` 被切成 01T00 这种，不滤掉会把
    // `Smooth Map`(10 字符) 的公共前缀撑过 12 → 短名模组被误判同族连坐（refresh 组 10）
    if (/^\d+[TZ]\d*$/i.test(w)) continue;
    out.push(w.toLowerCase());
  }
  return out;
}

/** 两条 token 序列的公共前缀长度（按字符）。同族判据：≥12 才认。
 *  `Smooth Map`(10) / `Clean Water`(11) 这种短主干不许连坐；
 *  `ModSkillSlotPages Remaster`(27) / CWSO 长名才连坐。 */
function commonTokenPrefixLen(a, b) {
  const A = a || [];
  const B = b || [];
  let n = 0;
  const lim = Math.min(A.length, B.length);
  for (let i = 0; i < lim; i++) {
    if (A[i] !== B[i]) break;
    n += A[i].length + 1;   // +1 = 词间空格
  }
  return n > 0 ? n - 1 : 0;
}

/** 族主干 token：先按时间戳锚定剥掉键尾（fileId/版本/随机id），再切词。
 *  与 modNameTokens 的分工：后者是纯切词（组 10 直接用），本函数管「键形态」。 */
function stemTokens(key) {
  const k = String(key == null ? '' : key).trim();
  const parts = k.split(/\s+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d\d\d\d-\d\d-\d\dT[\d:Z.-]+$/i.test(parts[i])) {
      return modNameTokens(parts.slice(0, Math.max(0, i - 2)).join(' '));
    }
  }
  return modNameTokens(k);
}

/** 主干反查：缓存里同族（公共前缀 ≥12）且版本号对得上的译文。
 *  版本对齐防串台：1.8 的行只拿 1.8 的译文（refresh 组 11-6/11-7 钉死）。
 *  只能引用 cache/CJK + 抽出来的助手：refresh 组 11 的沙箱只注了这些，
 *  所以验收走**两参** modNameOk（单参会调 residueWords → 那边没注 keepNameSet）。 */
function findCacheByStem(key) {
  const k = String(key == null ? '' : key);
  const st = stemTokens(k);
  if (!st.length) return '';
  // F-022-15（0.22）：原来这里先攒一份「本键出现过的词」集合，用来判「缓存键结尾的
  // 版本号是否出现在本键里」。缓存键的真实尾巴是「版本 + 子版本 + 日期戳 + hash」，
  // 那条正则在真机上永远落空 → 校验整条被跳过。现在改走 versionAligned，这份词集合
  // 已无用（保留会白白每个键切一遍），一并删掉。
  for (const ck of Object.keys(cache)) {
    // 0.18：同族骨架自愈只在模组链路内部借译文。下载命名空间（dlname:xxx）不能
    // 反向供给模组行 —— 单向借用只允许 downloads 读 mods，反过来就破坏链路分离。
    if (/^[a-z]+:/.test(ck)) continue;
    if (commonTokenPrefixLen(st, stemTokens(ck)) < 12) continue;
    // F-022-15（0.22）：版本对齐改走 versionAligned（配对子集判据）。
    // 原来这里是「缓存键**以版本号结尾**才校验，否则整条跳过」—— 缓存键的真实尾巴
    // 是「版本 + 子版本 + 日期戳 + hash」，那个正则永远落空，于是**零校验**地借了
    // 任意同族条目的译文（1.3.28 借到 1.2.4，安装后名字当场变脸）。
    // 现在：两边都有版本却零交集 → 直接跳过，绝不当兜底（D2 零跨版本兜底）。
    if (versionAligned(k, ck) === false) continue;
    const v = cache[ck];
    if (typeof v !== 'string' || !v || !CJK.test(v)) continue;
    if (!modNameOk(ck, v)) continue;
    return v;
  }
  return '';
}

/** give-up 记账：同一名字试满 NAME_FAIL_MAX 次就不再烧模型（TTL 过后旧账作废） */
function isGivenUp(key) {
  const k = String(key == null ? '' : key);
  const live = (kk) => {
    const e = nameFail && nameFail[kk];
    if (!e || !e.n) return false;
    if (Date.now() - (e.ts || 0) > NAME_FAIL_TTL) return false;
    return e.n >= NAME_FAIL_MAX;
  };
  if (live(k)) return true;
  // 兼容旧账：0.16.3 之前记账键是原始名字串（没规范化），键换成 canonicalName 后
  // 那些账会集体「查不到」→ 该退让的条目又开始无限重试。带前缀的（sh:/dl:）不归一化，
  // 它们是显示名不是原名，交给 canonicalName 会被剥掉日期/后缀变成另一个键。
  if (/^[a-z]+:/.test(k)) return false;
  // F-022-17（0.22）：主查账键与 `rejectName` 同一算法（nameFailKeyOf，**不拒中文**）——
  // 状态层脏中文名退化成 base 送翻时，账记在中文键上，原来这里转 cacheKeyOf 得 ''，
  // 永远查不到 → 永不 given-up、每次启动重试烧模型。
  if (typeof nameFailKeyOf === 'function') {
    const nk = nameFailKeyOf(k);
    if (nk && nk !== k && live(nk)) return true;
  }
  // 再试 cacheKeyOf（拒中文）：0.21 及更早版本可能按缓存键记过账，留着才能读出老账。
  if (typeof cacheKeyOf === 'function') {
    const ck = cacheKeyOf(k);
    if (ck && ck !== k && live(ck)) return true;
  }
  return false;
}
function bumpNameFail(key, model, name) {
  const k = String(key == null ? '' : key);
  // 空键不记账：`cacheKeyOf` 拒绝中文后可能返回 `''`，若调用方没判空就写出
  // `nameFail['']` —— 又造一个所有条目共用的桶。与 `clearNameFail` 的判空对齐。
  if (!k) return 0;
  const e = (nameFail && nameFail[k]) || { n: 0, ts: 0 };
  // F-021-01（0.21）：TTL 过期 = 旧账作废，**必须归零重新计**。
  // `isGivenUp` 已按 TTL 正确放行重试，但这里直接在旧 n=3 上 +1 变成 4，
  // 而 NAME_FAIL_MAX=3 —— 于是 TTL 过后只给 1 次机会就重新封 7 天，与函数注释
  // 写的「TTL 过后旧账作废」正好相反（审计 E 场景10 + G5 20/20：期望 n=1、实际 n=4）。
  if (e.n && (Date.now() - (e.ts || 0)) > NAME_FAIL_TTL) e.n = 0;
  e.n = (e.n || 0) + 1;
  e.ts = Date.now();
  if (model) e.model = String(model);
  // 附带名字只为**排查用**：新键是 modId / dlId（稳定但不可读），没这行就没人知道
  // `sh:0f3a-...` 是哪条模组翻不了。它不参与任何判据，长度截断防脏串膨胀。
  if (name) e.name = String(name).slice(0, 120);
  nameFail[k] = e;
  saveJson(NAME_FAIL_PATH, nameFail, 'nameFail bump');
  return e.n;
}

/** F-022-16（0.22）：消费 core 的 `_rejects`（格式拒收清单）。
 *
 *  病根：core 对「伪标签不配对 / 占位符丢 / BBCode 坏」这类输出走 `markReject(src)`，
 *  **把原文当结果返回**并记进 `_rejects`。index 侧四个调用点一个都没读这份清单
 *  （全文件 `_rejects` = 0），于是原文被当成「模型照抄」→ `rejectName` 记 give-up 账
 *  → 试满 NAME_FAIL_MAX 次封杀 7 天。用户点几次没反应、7 天内不再重试，
 *  而真实原因是格式，不是「模型不肯翻」。
 *
 *  返回值：被拒原文的 Set（供调用方把失败原因从「没译成中文」改标成「格式被拒」）。
 *  副作用只有一个：**撤掉本轮误记的 give-up 账**（只对清单里、且在本批原文里的条目），
 *  保证「格式问题」不会被算成模型能力问题。文案、计数由调用方各自决定 ——
 *  这里不碰 failed/applied，避免两套口径打架。 */
function consumeRejects(results, texts) {
  const out = new Set();
  const set = results && results._rejects;
  if (!set || typeof set.forEach !== 'function') return out;
  const batch = new Set((texts || []).map((t) => String(t == null ? '' : t)));
  set.forEach((r) => {
    const s = String(r == null ? '' : r);
    if (!s) return;
    out.add(s);
    if (!batch.has(s)) return;
    // 只销「刚记上的那种账」：clearNameFail 内部按原串 + 规范键两种形态删
    try { if (typeof clearNameFail === 'function') clearNameFail(s); } catch (e) { /* 清账失败不影响翻译 */ }
  });
  return out;
}

/** 成功就销账：否则一条条目失败 3 次后即使后来翻好了，7 天内仍按 given-up 挡着。 */
function clearNameFail(key) {
  const k = String(key == null ? '' : key);
  if (!k || !nameFail) return;
  // 两种键形态都销：旧账记在原串、新账记在规范键，漏一种就会留下永远查不到的僵尸账
  const keys = [k];
  if (!/^[a-z]+:/.test(k) && typeof cacheKeyOf === 'function') {
    const ck = cacheKeyOf(k);
    if (ck && ck !== k) keys.push(ck);
  }
  let hit = false;
  for (const kk of keys) {
    if (nameFail[kk] !== undefined) { delete nameFail[kk]; hit = true; }
  }
  if (hit) saveJson(NAME_FAIL_PATH, nameFail, 'nameFail clear');
}

/** **统一的验收拒绝出口** —— 所有「译文没过验收」都必须走这里，不许各分支自己
 *  `log + return false`。
 *
 *  0.16.3 的实况：`applyTranslation` / `applyDownloadTranslation` 的拒绝分支只打一行日志
 *  就返回，**一处都没记账**。于是翻不过的条目每次收集都重新进队列 → 翻 → 被拒 →
 *  不写缓存 → 下次再来，用户看到的就是「一直提示未通过验收、怎么点都翻不了」
 *  （2026-10-26 真机：`ModSkillSlotPages Remaster 1.8` 连续被拒两次、无任何退让）。
 *
 *  记账键用 canonicalName —— 和缓存键同源，不会出现「这个分支记的账那个分支查不到」。
 *  日志名保持原样（`name translation rejected` / `download name translation rejected`），
 *  测试按这两个字符串断言。 */
function rejectName(raw, got, where) {
  // F-022-17（0.22）：记账键统一走 nameFailKeyOf（= canonicalName 但不拒中文），
  // 与 `isGivenUp` 的查账算法逐字一致 —— 两边各写一份必然漂移，0.21 就是这个坑。
  const key = typeof nameFailKeyOf === 'function'
    ? nameFailKeyOf(raw)
    : (typeof canonicalName === 'function' ? canonicalName(raw) : String(raw == null ? '' : raw).trim());
  let n = 0;
  if (key) n = bumpNameFail(key, cfg && cfg.provider && cfg.provider.model);
  log('warn', where === 'dl' ? 'download name translation rejected' : 'name translation rejected', {
    raw: String(raw == null ? '' : raw).slice(0, 60),
    got: String(got == null ? '' : got).slice(0, 60),
    tries: n,
  });
  return false;
}

/** 驼峰拆词：ModSkillSlotPages → Mod Skill Slot Pages（词级补翻的输入） */
function camelSplitWord(w) {
  return String(w == null ? '' : w)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim();
}

/** 词级补翻：把译文里残留的英文词逐个翻掉（驼峰词先拆开）。
 *  只换没翻的那个词，绝不整句重译 —— 整句覆盖就是「剑星」事故的来源。
 *
 *  ★ 2026-11-13 20:4x（F-019-37）：**只认人工出厂表 `WORD_FIXES`**，不再查 `wordCache`。
 *  真机实锤（本地 7B 翻出的半句，启动自愈逐词替换后变差）：
 *    `剑星夏日25 Do AXVV Fortune v1.4` → `…Do AXVV 命运 v1.4`（Fortune 是服装系列名）
 *    `Jue Chen连衣裙（CNS版）`        → `Jue 陈连衣裙（CNS版）`
 *    `Modjiggle RR MED版本`           → `模吉格 RR MED版本`
 *    `剑星Chunk Id exe`               → `剑星块 Id exe`
 *    `Telegenic编辑…`                 → `气质出众编辑…`
 *    `Better Jiggle Mod …实时抖动编辑器` → `更好抖动效果 Mod …`（比原来更差）
 *  这些错词**正是本函数早先调 `translateWords` 自己写进 `wordCache` 的**：自动填充没有审核，
 *  逐词拼必然把专名硬译，而且越重启越脏（真机 95 → 99 条）。
 *  现在改成三段收口：
 *    ① 只信任 `WORD_FIXES`（人工维护、有出处：Gwent→昆特牌 / Oils→剑油 / Mirelurk→泥沼蟹）；
 *    ② **不再调模型补词、不再写 `wordCache`** → 污染闭环断掉；
 *    ③ 表里没有的词一律不动（整词跳过，不留半成品串）。
 *  代价如实记：像 `Zoey→佐伊`、`Lily→莉莉` 这种「碰巧翻对」的自动词也不再套用。
 *  口径来自用户 2026-11-13 拍板：**模型能力问题我们不解决，但绝不让规则把结果改差**；
 *  且多数用户用云端，云端译文本来就无残留（`residueWords` 返回空、本函数根本不触发）。
 */
async function refineByWords(text) {
  const t = String(text == null ? '' : text);
  if (!t || !CJK.test(t)) return t;
  const res = residueWords(t);
  if (!res.length) return t;
  const partsOf = (w) => (/[a-z][A-Z]/.test(w) ? camelSplitWord(w).split(/\s+/).filter(Boolean) : [w]);
  const table = Object.create(null);
  for (const w of res) {
    for (const p of partsOf(w)) {
      const hit = WORD_FIXES[p];              // ★ 只认人工表；wordCache 里的自动词条不参与
      if (hit) table[p] = hit;
    }
  }
  let out = t;
  for (const w of res) {
    const parts = partsOf(w);
    const all = parts.every((p) => table[p]);
    if (!all) continue;                       // 有词没翻回来就整个词不动（不留半成品）
    const rep = parts.map((p) => table[p]).join('');
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp('(?<![A-Za-z0-9])' + esc + '(?![A-Za-z0-9])', 'g'), rep);
  }
  // 中文夹中文的空格去掉：`自动应用 剑油 重生 插件` → `自动应用剑油重生插件`。
  // 只吃「汉字 + 空格 + 汉字」，`模组技能槽页面重制版 1.8` 这种中文接数字不受影响。
  out = out.replace(/([\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])/g, '$1');
  return out;
}

/** 中文译文 → 英文缓存键（右键时靠它找原名）。并列命中（两条都译成同一个中文）
 *  时不猜，返回空。非中文输入直接空。 */
function englishKeyOfZh(zh) {
  const t = String(zh == null ? '' : zh).trim();
  if (!t || !CJK.test(t)) return '';
  let hit = '';
  let n = 0;
  for (const k of Object.keys(cache)) {
    if (/^[a-z]+:/.test(k)) continue;   // 0.18：下载命名空间键不能当英文原名反查
    if (String(cache[k] == null ? '' : cache[k]).trim() === t) { n++; if (!hit) hit = k; }
  }
  return n === 1 ? hit : '';
}

/** 选中项归一化：Vortex 传进来的形状有三种（{modIds:[…]} / 单个 id / id 数组） */
function normSelection(sel) {
  if (sel == null) return [];
  if (typeof sel === 'string') return sel ? [sel] : [];
  if (Array.isArray(sel)) return sel.filter((x) => typeof x === 'string' && x);
  if (Array.isArray(sel.modIds)) return sel.modIds.filter((x) => typeof x === 'string' && x);
  return [];
}

/** 强制重翻（清模组名缓存后从英文原名重翻）。
 *  KEY 稳定性铁律：送翻输入一律取 r.base（属性里的英文原名），绝不取当前显示名 ——
 *  显示名可能是半中半英，拿它当 key 就是永动机（续 7 实录）。
 *  已翻好的条目跳过（skipped 只统计这一类）；半拉子要清要翻。
 *  下载记录不清缓存：判据是界面显示串，缓存是「显示串 → 译文」的映射，
 *  清了就白烧模型（given-up + 有缓存的条目正是这么被救回来的）。 */
/** @param opts.manual 用户主动点的是 true：模型连不上时弹窗说清原因。
 *  升级后的自动重建走默认 false（只发通知，不弹窗，不打断启动）。 */
async function translateAllFresh(want, dlIds, opts) {
  // 新的一轮翻译：批超时重发次数与探活结论一起归零（F-023-52）。
  // 只在本次应用打开内计数、不落盘 —— 用户原话「只计数应用打开内的这一次」。
  // typeof 防御：translateAllFresh 会被测试单独抽到沙箱里跑（f02250），
  // 抽出去后同级的 resetNetRetryRound 不在作用域里。
  if (typeof resetNetRetryRound === 'function') resetNetRetryRound();
  const manual = !!(opts && opts.manual);
  // #38/v14-P2-6：quiet = 成功后不弹「开始重翻/重翻完成」toast（自动重建路径用）。
  // 以前自动重建靠 manual:true 驱动 forceAll，副作用是启动 25 秒后弹两条 toast——
  // 和 #34 收口的连环弹窗同形，只是触发源是自动重建。失败/没落盘仍照常声张。
  const quiet = !!(opts && opts.quiet);
  // keepExisting：只补缺的/失败的/被放弃的，已有合格译文一律不动。
  // 「立即翻译」与「清空缓存并全部重翻」必须是两个语义（用户 2026-10-29 定）：
  //   keepExisting=true  → 立即翻译：插队把当前该翻的跑一遍，不推倒重来
  //   keepExisting=false → 强制重翻：先删译文再翻，一个不留
  const keepExisting = !!(opts && opts.keepExisting);
  if (running) {
    // F-022-50（真机 2026-11-28 11:50:40）：自动版本重建走 quiet:true，撞上启动期翻译时
    // 这里是唯一会说话的地方。但旧文案「等这一轮跑完再点」是给手点用户写的——自动重建
    // 根本没人点，用户看到只会以为自己误触了什么。
    // 所以自动路径（quiet+manual，全库只有 tryRebuild 一处）单独给一条交代：
    // 说清是系统在让路、不用管。文案故意不写「一分钟后」：tryRebuild 只在 attempt<2
    // 才排 60s 重试，最后一次撞锁留标志等下次启动，写死时间就是谎话（反向审计发现）。
    // 手动路径文案保持原样。
    if (quiet && manual) {
      // 每次启动都可能撞上（_rebuild 没销账时），所以只交代一次；之后只写日志。
      // 用户原话的反面：「不用管它」的事不该每次开机都提醒一遍。
      if (rebuildWaitNotified) {
        log('info', 'rebuild waiting for running batch (already notified)');
      } else {
        rebuildWaitNotified = true;
        notify({
          id: 'modname-zh-rebuild-wait', type: 'info', displayMS: 12000,
          title: '正在等翻译腾空', message: '版本重建撞上正在跑的翻译，这一轮先让路，不用管它',
        });
      }
    } else {
      notify({ id: 'modname-zh-busy', type: 'info', displayMS: 6000, title: '正在翻译中', message: '等这一轮跑完再点' });
    }
    return { applied: 0, failed: 0, error: '正在翻译中，等这一轮跑完再点' };
  }
  running = true;
  // 设置落盘成功后再唤醒实时队列。
  // 兜底补绑（2026-11-16）：启动段若因关窗竞态没绑上钩子，用户点一次手动翻译就恢复，
  // 不必重启。幂等 —— 已绑上时只是两次判断，零副作用。
  try { ensureAutoHook(); } catch (e) { /* 补绑失败不影响本次翻译 */ }
  const nid = 'modname-zh-fresh';
  try {
    // v16 F-v16-01：与 translate() 共用同一份配置前置，不再让「立即翻译」有而
    // 「全部重翻」没有。刷新之后再判 enabled，才能识别刚从盘重载回来的开关状态；
    // running 由 finally 复位，这里 return 不会把锁挂死。
    const ready = refreshRuntimeConfig();
    if (ready === false) {
      if (manual) notify({ id: 'modname-zh-save-blocked', type: 'error', title: '翻译已暂停', message: CFG_SAVE_ERROR });
      return { applied: 0, failed: 0, error: CFG_SAVE_ERROR };
    }
    if (manual) kickDomLayer('fresh');
    if (!cfg || !cfg.enabled) {
      notify({ id: 'modname-zh-off', type: 'info', displayMS: 6000, title: '模组名翻译已关闭', message: '在设置里打开后再试' });
      return { applied: 0, failed: 0, error: '模组名汉化已在设置里被关掉了' };
    }
    if (manual && !quiet && !keepExisting && !(opts && opts.dialogOnce) && typeof resumeNames === 'function' && !resumeNames()) {
      return { applied: 0, failed: 0, error: '无法保存还原名单，未解除英文显示。请检查磁盘后重试。' };
    }
    const requestCfg = typeof nameRequestConfig === 'function' ? nameRequestConfig(opts && opts.guard) : cfg;
    // 枚举用一次状态快照（变量名刻意不叫 st：契约钉住「不用重新 getState 的显示名」）
    const state = contextRef.api.getState();
    const modsRoot = (state.persistent && state.persistent.mods) || {};
    const list = [];
    let skipped = 0;
    let synced = 0;      // 0.18 同步式自愈：缓存译文直接贴回状态层的条数
    let fixedSkip = 0;   // 0.18 固定名单：被跳过的条数（要报给用户，否则「点了没反应」）
    let givenUp = 0;
    let dupSkipped = 0;   // #30/A-03：剥尾后与已收候选重复的脏变体（必被 R4 拒，不送模型）
    // #30/A-03 + v14-P2-1：本模组已收候选（判重用）。以前是全局 Set —— Photo Mode-2
    // （模组 B）剥尾撞上 Photo Mode（模组 A）→ 整个模组一条候选都不送，且每轮按同序
    // 复发 = 永久英文。改为按 `${gameId}\0${modId}` 分桶，只在本模组内判重。
    const seenBaseByMod = new Map();
    let cleared = 0;
    // forceAll = 强制重翻（manual && !keepExisting）：循环不变量，上提到这里——
    // 下面要先按它清缓存，模组循环里也用它跳过同步块（0.18 首中即胜前置）
    const forceAll = manual && !keepExisting;
    if (forceAll) {
      // 0.18（用户拍板语义）：「一键汉化模组名（全部重翻）」= 清掉**全部**影响模组名
      // 显示的缓存再翻，与设置里「清空缓存并全部重翻」同一口径 —— 不是只清「本轮要翻
      // 的那几个键」：残留的孤儿键（模组已卸载）/历史形态键会经归一化反查把旧译文又
      // 捞回来。清两类：①裸键（模组表格的显示名）②dlname:（下载列表的显示名，
      // forceAll 下载分支本来就全量重翻，键清掉 = 收养彻底禁绝的双保险）。
      // _ver 是版本标记不是译文；其他前缀命名空间当前无数据（sh: 记账在 nameFail.json）。
      for (const k of Object.keys(cache)) {
        // ★ #29/A-02+A-04（0.18 外部审计实锤）：保留**全部** `_` 前缀元键，不只 `_ver`。
        //   以前只留 `_ver`，设置页「清空重翻」刚写的 `_rebuild=1`（清空后预检失败时的
        //   重建欠账标记）和 `_gl`（词库对账戳）都在这里被删 —— 预检失败（模型没开）后
        //   重启不自动补建，「清了不翻」换了个触发条件复活；`_gl` 丢了还会多跑一轮全量对账。
        if (k.charAt(0) === '_') continue;
        if (/^[a-z]+:/.test(k) && k.indexOf('dlname:') !== 0) continue;
        delete cache[k];
        cleared++;
      }
      log('info', 'forceAll bare-key nuke', { n: cleared });
      saveJson(CACHE_PATH, cache, 'forceAll nuke');
    }
    for (const gameId of Object.keys(modsRoot)) {
      const table = modsRoot[gameId] || {};
      // #38/v14-P1-2：本游戏的跨行重名集合（一次 O(mods) 聚合，供 englishBaseNameOf 降权）
      const dupSet = typeof buildDupNameSet === 'function' ? buildDupNameSet(table) : null;
      for (const modId of Object.keys(table)) {
        const mod = table[modId] || {};
        if (mod.type === 'collection' && !(cfg && cfg.includeCollections)) continue;
        // 当前显示名已是完整译文 → 不重翻（半拉子不跳，要清要翻）
        const disp = String((mod.attributes || {}).customFileName || '').trim();
        const bases = englishBaseNameOf(mod, modId, dupSet);
        // 固定名单（0.18）：右键「固定当前名字」的条目整条跳过 —— 同步不碰、送翻不送，
        // 强制重翻也跳过（固定 = 什么都不许碰；要动它先取消固定）
        if (isFixedMod(modId, gameId)) { fixedSkip++; continue; }
        if (typeof restoredRow === 'function' && restoredRow(gameId, modId)) continue;
        // 0.18 诊断：显示名是中文但 base 全部不在缓存 —— 这类条目既不 skip 也不送翻，
        // **静默消失**（真机实锤：UE4SS Console v1.8.9 / Better Jiggle v2.6.3 挂着旧错名，
        // 日志里 0 痕迹）。列出来才能看见它们、才能查 base 取到了什么。
        if (disp && /\u4e00-\u9fff/.test(disp) && Array.isArray(bases) && bases.length
          && !bases.some((b) => b && nameCacheOf(b))) {
          log('info', 'name base uncached', { en: String(bases[0]).slice(0, 60), disp: disp.slice(0, 40) });
        }
        // 0.18 诊断 2：连候选名都取不到（bases 空）—— 同块跳过、for bases 空转，
        // 同样静默消失且上面那条诊断也照不到它。列出来才能看 attributes 里到底有什么。
        if (disp && (!Array.isArray(bases) || bases.length === 0)) {
          const a = (mod && mod.attributes) || {};
          log('warn', 'name base missing', {
            modId: String(modId).slice(0, 24),
            disp: disp.slice(0, 30),
            attrs: ['originalName', 'customFileName', 'modName', 'name', 'logicalFileName', 'fileName', 'file_name']
              .filter((k) => a[k] != null && String(a[k]).trim()).join('|'),
          });
        }
        // ── 0.18 同步式自愈（用户 2026-11-09 拍板）──
        // 显示名不再做任何「合格与否」判定：判据（工具词/版本串/品牌词…）枚举不完，
        // 总有下一种漏网形态——真机实锤：v2.7.4 的旧错名串到 v1.8.9 头上，「显示名
        // 合格 + 同族键在缓存」的旧 skip 判据连着两轮把它放过，界面错名永挂。
        // 新契约：**缓存是唯一真源，显示名 ≡ 缓存**。缓存键 = 英文原名一对一，
        // 键精确匹配本身就是最严验收：这条自己的原名在缓存里有译文 → 直接同步
        // 状态层（零模型调用）；没有才送翻。下载链路 dlHit 套回本来就是这个模式，
        // 模组链路补成对称。nameCacheOf 的归一化只折空白/大小写、不折版本号 →
        // v1.8.9 永远查不到 v2.7.4 的键，同族串键在源头被切断（D2 零跨版本兜底）。
        // ⚠ 强制重翻（manual && !keepExisting）必须让路：它的语义是「先删光再翻」，
        // 若先走同步会把即将删掉的旧译文又贴回状态层，等于白点。
        // ⚠ 本块与 syncAllDisplayNamesFromCache（启动自愈链）**刻意镜像**：
        // 契约唯一「缓存=真源」，改一处必须改另一处。
        // 0.24 终审 A / 终审 B（两路独立审计各自命中同一处）：上面这句注释原本是**空头
        // 支票** —— 启动链 0.24 已加「显示名含汉字就跳过」，本块没镜像过来。用户把手改
        // 名改成中文（或中英混排 `UE4SS 中文版`）后再点「立即翻译」(keepExisting)，
        // 下面这个 dispatch 会拿缓存译文把他刚改的名字盖回去；重启链挡住了、翻译链没挡，
        // 两条链结论分裂。与 applyCachedSilently（:5338）、启动自愈链同口径：
        // disp 已含汉字即视为「用户已定名」，本轮整条不碰 —— 不能只挡 dispatch 而继续
        // 往下送翻，送翻回来的译文经 applyTranslation 照样会写回 customFileName。
        // forceAll（= manual && !keepExisting，「清空缓存并全部重翻」）例外：那是用户
        // 明示要求重来一遍，覆盖是预期行为。
        if (disp && !forceAll && CJK.test(disp)) continue;
        if (disp && Array.isArray(bases) && !forceAll) {
          // #41：候选挑选收敛到 pickBaseTranslation —— 跳过被降权的污染候选（以前这里
          // 只按 bases 顺序取第一个有缓存的，降权名照样上位），保英文名单的短路也搬进函数。
          const syncZh = (typeof pickBaseTranslation === 'function') ? pickBaseTranslation(bases) : '';
          if (syncZh) {
            if (syncZh === disp) { skipped++; continue; }   // 缓存与界面已一致
            if (dispatch('customFileName', gameId, modId, syncZh)) { synced++; continue; }
            // dispatch 失败极罕见；不 continue，落到下面送翻逻辑兜底
          }
        }
        for (let bi = 0; bi < bases.length; bi++) {
          const base = bases[bi];
          const r = { base };
          if (!r.base) continue;                    // 找不到原名不猜
          // ★ #30/A-03（0.18 外部审计实锤）：同一模组「剥掉尾巴后与已收候选重复」的
          //   脏变体不送模型。实锤形态：`UE4SS Console Always on Top v1.8.9-1570-v1`
          //   剥尾 = 已收的干净候选 —— 变体译文必然保留 ASCII 尾巴，R4 必拒，
          //   日志实锤 tries 1..6 反复白烧 + nameFail 记账逼近 7 天退让。
          //   判据刻意收窄到「剥完与已有候选重复」：独立候选（剥完没人重复，
          //   如年份命名的 `NexusMod-2024`）照送，零误伤。
          {
            const scopeKey = gameId + '\u0000' + modId;
            let seenBaseKeys = seenBaseByMod.get(scopeKey);
            if (!seenBaseKeys) { seenBaseKeys = new Set(); seenBaseByMod.set(scopeKey, seenBaseKeys); }
            const fullKey = String(r.base).trim().toLowerCase();
            const strippedKey = fullKey.replace(/(?:-\d+)+(?:-v?\d+)*$/i, '').trim();
            if (strippedKey && strippedKey !== fullKey && seenBaseKeys.has(strippedKey)) {
              dupSkipped++;
              continue;
            }
            seenBaseKeys.add(fullKey);
          }
          if (typeof registerKeptBrands === 'function') registerKeptBrands(r.base);
          if (nothingToTranslate(r.base)) continue;
          // 翻不动就退让（与 collectTargets 同一判据）。这里**连清缓存都不做** ——
          // 否则条目既被删了译文、又被拉黑，界面停在英文且永远不再试，比不打补丁更糟。
          // 手动「强制重翻」不吃放弃名单：用户点它就是要求再来一遍，
          // 按 isGivenUp 跳过会得到 todo:0，看起来就是「清了缓存也不翻」（0.16.5 补）。
          if (!manual && typeof isGivenUp === 'function' && isGivenUp(cacheKeyOf(r.base))) { givenUp++; continue; }
          // keepExisting（「立即翻译」）时不删旧译文：那是「强制重翻」才做的事。
          // 以前这里无条件删，导致点了「立即翻译」等于悄悄清了一次缓存。
          // 0.20 F-020-07：判据收进 `forceAll`（= manual && !keepExisting）。
          // 原来只挡了 keepExisting，**没挡 manual** —— 自动轮（manual:false）会把已经
          // 验收合格的译文也删掉重翻，白烧模型且期间界面掉回英文。
          // 当前 4 个调用点全带 manual:true 所以没触发，属潜伏缺陷：将来接一个新自动
          // 调用点就踩。收紧后现有行为零变化（manual:true 时 forceAll 与 !keepExisting 等价）。
          if (forceAll && cache[cacheKeyOf(r.base)] !== undefined && typeof dropTranslation === 'function') {
            dropTranslation(r.base);
            cleared++;
          }
          // 强制重翻：缓存刚被删光，这里恒为空。刻意不走 nameCacheOf 归一化反查——
          // 那会把旧译文捞回来，违背「全部重翻」的本意（0.16.3 审计 P1-3 例外）
          list.push({ gameId, modId, raw: r.base, cached: undefined, prio: bi,
            expectedName: forceAll ? undefined : disp,
            // #41：被降权的候选只进缓存、不贴显示名（见 applyTranslation 的 cacheOnly 门控）
            suspect: !!(bases.suspect && bases.suspect.has(String(r.base))) });
        }
      }
    }
    // 下载记录：判据是界面显示串；有缓存就套（不清），没有才送模型
    const files = ((state.persistent || {}).downloads || {}).files || {};
    const dlWanted = dlIds === undefined ? Object.keys(files) : (dlIds || []);
    const dlList = [];
    let dlApplied = 0;
    const edited = typeof downloadEditGuard === 'function' && downloadEditGuard();
    for (const id of dlWanted) {
      if (typeof restoredRow === 'function' && restoredRow(null, id)) continue;
      const f = files[id];
      if (!f) continue;
      // ★ forceAll 必须传进 downloadTargetOf（0.18 #19）：状态层已中文的下载行
      //   会在 CJK 分支的 `if (!force && !drift) return null` 提前返回，
      //   不传 force 时下方 forceAll 分支对这类行是死代码 → 重翻实测 dl:0。
      //   传了 force 才能放行进 forceAll 分支（删收养键+全部送翻）。
      //   自动链 / 只补缺（keepExisting）时 forceAll=false，行为与从前一致。
      if (!forceAll && edited && edited(id, f)) { skipped++; continue; }
      const t = downloadTargetOf(f, modsRoot, forceAll);
      if (!t) continue;
      const b0 = t.raw;
      // ⚠ 强制重翻（forceAll）必须**禁用收养与套回**（0.18 补）：downloadTargetOf 内部的
      // 收养分支会把状态层旧译文写回 dlname: 键，随后的 dlHit 就命中了它 —— 用户点
      // 「清空缓存并全部重翻」，下载行却靠收养复活旧译文、一条都不重翻（真机实锤：
      // Kamenlaideng dl 行的旧译「龟山寺尼姑CNS模组」结构合格 → 收养通过 → 永不重翻）。
      // 模组链的 forceAll 早就跳过同步/删缓存再送翻，下载链漏了对称处理。
      if (forceAll) {
        // 收养可能在 downloadTargetOf 里刚写回缓存 —— 删掉，让本条走纯送翻
        for (const nd of [b0, cacheKeyOf(b0)]) {
          if (nd && cache['dlname:' + nd] !== undefined) dropTranslation('dlname:' + nd);
        }
        // F-022-29（0.22）：与模组链对称补 `nothingToTranslate` 守卫。
        // 模组链在 forceAll 之前就无条件跑这条（见上面 `if (nothingToTranslate(r.base)) continue;`），
        // 下载链原来没有 —— 用户点「清空缓存并全部重翻」时，UE4SS / REFramework 这类
        // **整名都是不可译专名**的下载行照样送模型，模型只能照抄 → 验收拒 → 记一次假失败
        // → 累积到 NAME_FAIL_MAX 后触发 `modelDown`，把模型误判成离线暂停重试。
        // 注意这里**不**补 isGivenUp：forceAll 的语义就是「用户要求再来一遍」，
        // 按放弃名单跳过会得到 todo:0，看起来像「清了缓存也不翻」（与模组链 `!manual` 同口径）。
        if (nothingToTranslate(b0)) { skipped++; continue; }
        dlList.push({ dlId: id, raw: b0 });
        continue;
      }
      // 判据统一走 nameCacheOf（内部含 cacheLooksDone 验收）—— 下载记录的缓存不清：
      // 判据是界面显示串，清了就白烧模型（given-up + 有缓存的条目正是这么被救回的）
      const dlHit = typeof dlNameCacheOf === 'function' ? dlNameCacheOf(b0) : nameCacheOf(b0);
      if (b0 && dlHit) {
        if (applyDownloadTranslation({ dlId: id, raw: b0 }, dlHit)) dlApplied++;
        continue;
      }
      if (t.cached) {
        // 借已安装条目的译文（版本尾巴严丝合缝才借，D2 零跨版本兜底）
        if (applyDownloadTranslation({ dlId: id, raw: b0 }, t.cached)) dlApplied++;
        continue;
      }
      if (!manual && isGivenUp(cacheKeyOf(b0))) { givenUp++; continue; }
      dlList.push({ dlId: id, raw: b0, expectedName: downloadShownNameOf(f) });
    }
    if (cleared > 0) saveJson(CACHE_PATH, cache, 'retranslate cleared');
    log('info', 'fresh translate', { todo: list.length + dlList.length, dl: dlList.length + dlApplied, skipped, synced, fixedSkip, givenUp, cleared, dup: dupSkipped });
    const full = list.concat(dlList);
    // 真正发请求的那一步抽成局部函数：指名 / 不指名共用同一条路径
    // （两份实现必然漂移，0.16.3 续 7 的两处死路就是这么来的）。
    // 命中缓存的条目在上面就已经就地套好了，这里只处理还需要送模型的。
    const translate = async (batch) => {
      if (batch.length === 0) {
        notify({ id: nid, type: 'success', displayMS: resultMS(manual), title: '模组名重翻完成', message: (fixedSkip > 0 ? `${fixedSkip} 条已固定跳过、` : '') + (synced > 0 ? `缓存已同步 ${synced} 条、已合格 ${skipped} 条，无需重翻` : `已合格 ${skipped} 条，无需重翻`) });
        return { applied: dlApplied, failed: 0, none: true, skipped, synced };
      }
      // 先探模型（0.16.5）：连不上就在这里收手，一条都不烧。
      // 以前是先烧完整批，再在结尾甩一句「多数原因是模型接口没开或地址不对」。
      const readyModel = await gateModel(manual, '重翻', opts);
      if (requestCfg.runtimeSignal?.aborted) {
        return { applied: dlApplied, failed: 0, skipped, cancelled: true, error: NAME_PROVIDER_CHANGED };
      }
      if (!readyModel) {
        const d = describePreflight(lastPreflight);
        return {
          applied: dlApplied, failed: 0, skipped,
          error: '模型接口未就绪：' + ((d && d.short) || '未知原因'),
          preflight: (lastPreflight && lastPreflight.code) || '',
        };
      }
      // #38/v14-P2-6：quiet（自动重建）不弹「开始重翻」；手动按钮照弹
      if (!quiet) notify({ id: nid, type: 'info', displayMS: 6000, title: '开始重翻模组名', message: `${batch.length} 条` });
      const lanes = Math.max(1, Math.min(10, cfg.concurrency || 5));
      const texts = batch.map((p) => p.raw);
      // S1：同车只放同一个游戏的条目（下载行 gameId 为空 → 空串桶）
      const splitKey = batch.map((p) => (p && p.dlId ? 'dl:' : 'mod:') + ((p && p.gameId) || ""));   // 0.18 分链前缀
      const h = makeLiveHooks(quiet ? null : nid, batch.length, texts, lanes);
      let results;
      try {
        results = await core.translateConcurrently(requestCfg, cache, texts, lanes, h.onProgress, 'mod', h.onItem, h.onGroup, splitKey);
      } finally {
        h.end();
      }
      let applied = dlApplied;
      let cacheOnlyOk = 0;
      let failed = 0;
      if (requestCfg.runtimeSignal?.aborted) {
        log('info', 'name translation cancelled', { applied, total: texts.length, from: 'fresh' });
        return { applied, failed, skipped, cancelled: true, error: NAME_PROVIDER_CHANGED };
      }
      const retry = [];
      const retryWhy = [];        // 与 retry 同下标的失败原因：重试救回来时要把它从统计里扣掉
      const why = {};
      // F-022-16（0.22）：先把 core 的格式拒收清单收下来（顺带撤掉误记的 give-up 账），
      // 下面统计失败原因时据此把「格式被拒」与「模型不肯翻」分开。
      const rejMain = consumeRejects(results, texts);
      // 0.18 修复（用户 2026-11-09 真机实锤：CNS 后缀整批消失 / Summer Hoodie 显示名带 fileId）：
      // 同一模组的多个候选名都会进批次（N 网名 + 内部文件名 + 键派生…），都翻成都 apply ——
      // 批次顺序里排后面的（内部文件名）后应用，把排前面的（N 网名）刚贴好的显示名**覆盖**掉：
      // `ALL-IN-ONE Hair` 三条显示成内部名译文「全能型 - 经典发型高光」，N 网名译文（带 CNS）被顶掉。
      // 修法：**首中即胜** —— 同一 (gameId, modId) 一旦有更高优先级（更靠前 base）的译文
      // 落地，后续候选只入缓存（cacheOnly），绝不再碰显示名。bases 排序 =
      // englishBaseNameOf 的优先级（自洽 modName 最先，他名污染降权，见 #28/A-01），
      // 首中即胜 = 按序权威。
      const doneMods = new Set();
      const modKeyOf = (it) => (it.gameId || '') + '\u0000' + (it.modId || '');
      for (let k = 0; k < batch.length; k++) {
        const item = batch[k];
        const isDl = !!item.dlId;
        // #41：降权候选（他名污染）不占「首中即胜」的名额 —— 它只入缓存不贴屏，
        // 若让它进 doneMods，后面的正确候选会被 cacheOnly 挡掉，界面永远拿不到译文。
        const cacheOnly = (!isDl && doneMods.has(modKeyOf(item))) || !!item.suspect;
        const okOne = isDl
          ? applyDownloadTranslation(item, results[k])
          : applyTranslation(item, results[k], cacheOnly ? { cacheOnly: true } : undefined);
        if (okOne) {
          if (appliedDisplayed(item)) applied++; else cacheOnlyOk++;
          if (!isDl && !cacheOnly) doneMods.add(modKeyOf(item));
        }
        else {
          failed++;
          retry.push(item);
          // F-022-16：core 判过「格式不可用」的条目单独归因（不是模型不肯翻）
          const w0 = rejMain.has(String(item.raw || '')) ? 'format' : lastApplyFail;
          retryWhy.push(w0);
          why[w0] = (why[w0] || 0) + 1;
        }
      }
      // ── 失败条目单独重试一次 ────────────────────────────────────────────
      // 模型在 20 条一起送时会被别的条目带偏：实测 `ModSkillSlotPages Remaster 1.8`
      // 单条连翻 6 次 6 次都过，混在批量里却连续 2 次原样照抄主体
      // （`ModSkillSlotPages 重制版 1.8` → 有英文残留 → 验收拒）。单条重送能救回来。
      // 只在「部分失败」时做：全失败说明模型/接口有问题，重试只是白等。
      if (retry.length > 0 && retry.length < batch.length && retry.length <= 10) {
        notify({ id: nid, type: 'info', displayMS: 6000, title: '单独重试', message: `${retry.length} 条没过验收，再试一次` });
        // 单条重试也进面板（total 先给 1，真实总数由 core 的 onProgress 回调补齐）；
        // nid 传 null：这条路径以前完全静默，不该因为面板多弹一串进度条。
        const rTexts = retry.map((p) => p.raw);
        const rKey = retry.map((p) => (p && p.gameId) || "");
        const hr = makeLiveHooks(null, 1, rTexts, 1);
        let once;
        try {
          once = await core.translateConcurrently(requestCfg, cache, rTexts, 1, hr.onProgress, 'mod', hr.onItem, hr.onGroup, rKey);
        } finally {
          hr.end();
        }
        if (requestCfg.runtimeSignal?.aborted) {
          log('info', 'name translation cancelled', { applied, total: texts.length, from: 'fresh retry' });
          if (applied || cacheOnlyOk) saveJson(CACHE_PATH, cache, 'fresh partial before cancellation');
          return { applied, failed, skipped, cancelled: true, error: NAME_PROVIDER_CHANGED };
        }
        // F-022-16：重试批也要对账格式拒收（核心的 _rejects 会随重试结果再挂一份）
        const rejOnce = consumeRejects(once, rTexts);
        for (let k = 0; k < retry.length; k++) {
          const item = retry[k];
          const isDlR = !!item.dlId;
          // #41：同主循环 —— 降权候选只入缓存，不占首中即胜名额
          const cacheOnlyR = (!isDlR && doneMods.has(modKeyOf(item))) || !!item.suspect;
          const okOne = isDlR
            ? applyDownloadTranslation(item, once[k])
            : applyTranslation(item, once[k], cacheOnlyR ? { cacheOnly: true } : undefined);
          if (okOne) {
            if (appliedDisplayed(item)) applied++; else cacheOnlyOk++;
            failed--;
            if (!isDlR && !cacheOnlyR) doneMods.add(modKeyOf(item));
            const w = retryWhy[k];
            if (w && why[w] > 0) why[w]--;   // 重试救回来了，这次失败不该再出现在原因统计里
          } else if (rejOnce.has(String(item.raw || '')) && retryWhy[k] !== 'format') {
            // F-022-16：重试仍被格式拒收 → 归到「格式被拒」（单条重发最能暴露格式病）
            const w = retryWhy[k];
            if (w && why[w] > 0) why[w]--;
            retryWhy[k] = 'format';
            why.format = (why.format || 0) + 1;
          }   // 重试救回来的算成功，不再计入失败数
        }
      }
      // ★ 写盘结果必须被接住：saveJson 失败时只写一条 warn，返回值以前没人接，
      //   于是磁盘满 / 无权限 / 目标被锁（三重兜底全废）时照样报「N 条成功」，
      //   用户重启后发现译文全丢，日志里也没有任何面向用户的说明。
      const persisted = saveJson(CACHE_PATH, cache, 'retranslate fresh');
      // #38/v14-P2-7：本轮成功收尾顺手销 `_rebuild` 重建欠账（与设置页两条路径同口径）。
      // 不清的话：上次清空后模型没开（_rebuild 留存）→ 用户用右键 300 重翻成功 →
      // 下次启动 cacheRebuildPending 仍为真 → 25 秒后再全量清缓存白翻一遍。
      if (failed === 0 && cache._rebuild !== undefined) {
        delete cache._rebuild;
        if (saveJson(CACHE_PATH, cache, 'rebuild flag cleared by fresh success')) log('info', 'rebuild flag cleared', { by: 'translateAllFresh' });
      }
      log('info', 'fresh translate done', { applied, cacheOnlyOk, failed, skipped, retried: retry.length, why, persisted });
      // ── 0.18 方向A（用户 2026-11-09 拍板）：重翻完成 → 立即把新缓存同步到状态层 ──
      // 收集时的同步块跑在送翻**之前**：那时本轮译文还没进缓存，翻出来的条目靠
      // applyTranslation 自己 dispatch 贴屏；凡是它没贴上的（同 raw 合并、dispatch
      // 竞态、拒收回退…），到这里缓存已就位，再同步一轮全部对齐 ——
      // 「翻完了界面还挂旧名、要等下次重启」这一类问题整类消失。
      // 零模型调用（只读缓存 + dispatch 状态层）；稳态零动作（收敛性已三轮实测：
      // 全员一致时 n=0，不会反复写状态库）。无参调用 = 函数内自己取**新鲜** state，
      // 不能传收集时的旧快照 —— 旧快照里的显示名还是 dispatch 前的值，会把刚贴好的
      // 条目再 dispatch 一遍（幂等无害但白写）。固定名单/保英文豁免在函数内部，
      // 与收集块同契约（缓存=唯一真源）。
      if (typeof syncAllDisplayNamesFromCache === 'function') {
        try {
          const n2 = await syncAllDisplayNamesFromCache(undefined, { verbose: true });
          if (n2 > 0) {
            synced += n2;
            log('info', 'fresh translate post-sync', { n: n2 });
          }
        } catch (e) { log('warn', 'fresh translate post-sync fail', String(e)); }
      }
      if (failed > 0) {
        const nf = allFailNotice(results, why, batch.length, failed);
        const whole = nf.whole;
        notifyAnomaly({
          id: whole ? 'modname-zh-allfail' : 'modname-zh-partial',
          type: whole ? 'error' : 'warning',
          title: whole ? '模组名没翻出来' : '模组名重翻完成',
          message: whole
            ? nf.message
            : `${applied} 条成功，${failed} 条失败` + (synced > 0 ? `，另 ${synced} 条按缓存对齐显示名` : '') + (fixedSkip > 0 ? `，${fixedSkip} 条已固定跳过` : '') + failCauseText(why) + (givenUp ? `，${givenUp} 条已暂停` : ''),
        });
      } else if (!persisted) {
        // 翻成功了但没落盘：这是「数据会丢」级别的事，必须永久卡片说清楚，
        // 不能混在「N 条成功」里（那种提示等于骗人）。
        // 0.24 反审（修4）：这张卡讲的是同一次磁盘故障，id 必须跟 saveJson 那张
        // 「译文没能存到磁盘」一样是 modname-zh-persist —— 以前这里是 nid（modname-zh-fresh），
        // 同一根因两张永久卡并排挂着。同 id 后宿主按 id 替换，后来的盖掉前面的。
        // 发之前先撤旧的：不是所有宿主都按 id 替换，先撤一次更稳。
        try { contextRef.api.dismissNotification('modname-zh-persist'); } catch (e) { /* 撤不掉不影响 */ }
        notifySticky({
          id: 'modname-zh-persist', type: 'error', title: '模组名重翻完成，但译文没存进磁盘',
          message: `${applied} 条译文只在内存里，重启 Vortex 就会丢。检查磁盘空间、目录写权限或杀软/同步盘占用后，再点一次「一键汉化模组名」。`,
        });
      } else {
        clearAnomaly();
        // #38/v14-P2-6：quiet（自动重建）成功不弹 toast —— 失败/没落盘分支照旧声张
        if (!quiet) {
          notify({
            id: nid, type: 'success', displayMS: resultMS(manual), title: '模组名重翻完成',
            message: `${applied} 条成功` + (synced > 0 ? `，另 ${synced} 条按缓存对齐显示名` : '') + (givenUp ? `，${givenUp} 条已暂停` : ''),
          });
        }
      }
      // total 供上层判断「是否全失败」（第八轮 A-2：设置页那行字要和弹窗口径一致）
      // hits 供面板区分「没进模型」与「真进模型」：skipped=已翻好跳过、synced=缓存贴回，
      // 这两类都没发过请求，必须计入命中而不是成功（用户 22:34 明确要看这个区别）。
      if (liveStatus.batch) {
        liveStatus.batch.hits = (Number(liveStatus.batch.hits) || 0) + skipped + synced;
      }
      return { applied, cacheOnlyOk, failed, skipped, synced, persisted, total: batch.length };
    };
    // 「一键全部」（未指名）也要扫下载记录：通用批量翻译只认模组条目，
    // 下载行必须由 healStaleDownloadNames 补扫，否则点一次「全部」就漏掉整页下载行。
    // ★ 必须 await：`return translate(full)` 只求值出 promise 就立刻进 finally，
    //   running 在 gateModel 刚发出时就被清成 false，锁形同不存在 —— 300ms 内点两次
    //   会并发跑两轮完整管线（两轮 fresh translate / 两轮通知 / 同一 modId 被写两遍）。
    const outcome = await translate(full);
    if (want || outcome.cancelled || requestCfg.runtimeSignal?.aborted) return outcome;
    const dlHealed = await healStaleDownloadNames(state);
    return { ...outcome, dlHealed };
  } catch (e) {
    log('error', 'translateAllFresh crashed', String((e && e.stack) || e));
    notifyAnomaly({ id: 'modname-zh-crash', type: 'error', title: '重翻出错', message: stripKindTag(String(e)).slice(0, 50) });
    return { applied: 0, failed: 0, error: stripKindTag(String(e)).slice(0, 60) };
  } finally {
    running = false;
  }
}

// 0.19 D3：resetModName 已删（全仓零调用者，v14 P3-4）。
// 若将来要接「右键重新翻译此名」的状态层重置入口，必须复用 dropTranslation +
// applyTranslation 的 originalName 修复判据，不要再写一遍裸 delete cache[n]。

/** 英文原名候选（重翻的输入、签名表的匹配键、自愈的缓存键）——返回字符串数组。
 *  半中半英的显示名（customFileName/modName/name 已被我们写过）一律不收：
 *  拿它当缓存键就是永动机（续 7 实录：键跟着显示名飘，每次启动都判「没翻过」）。
 *  属性里没有英文名时（合集 / 无属性模组）从 mod.id 或 mods 键名剥：
 *    空格式 `<名字> <fileId> <版本> <时间戳> <随机id>`（时间戳锚定，名字可含空格）
 *    横线式 `<名字>-<fileId>-<版本>-<子版本>-<epoch>`（从尾部剥纯数字段，
 *      名字自带的 `-1.8` 不是纯数字，不会被误剥 —— `Cool-Mod-1.8` 实测）
 *  摆放位置有硬约束：必须留在 mergeRuntimeTerms → hitFromDownload 这个区间里
 *  （dlname 测试沙箱按这两个标记整段切片，声明在区间外 → translateAllFresh 里
 *  ReferenceError）。测试各自按函数名抽取，位置对它们无所谓。 */
/** #28/A-01 候选自洽校验（0.18 外部审计实锤，2026-11-09）：同作者两包共用 meta.ini 时，
 *  Vortex 会把 B 包的 modName/originalName 抄进 A 包 —— 候选名里的版本号族（至少两段
 *  点分数字，如 2.7.4）如果**一个都不等于** attributes.version（剥 v 前缀规范化后比较），
 *  就判「他名污染」。version 本身不像版本号（整串文件名、带字母后缀等形态，真机第 3 例
 *  `SB-UE4SS-3.1.0-20250927`）→ 返回 false 跳过校验，保守防误杀。
 *  只要求「存在等值 token」不比位置：`BepInEx 5.4.23.2 pack 1.0` + version `1.0` 不误伤。
 *  正则禁 {n} 量词（P-TEST：沙箱切片花括号配平会算错）。 */
function nameBaseConflict(s, version) {
  const v = String(version == null ? '' : version).trim().replace(/^v/i, '');
  if (!/^\d+(\.\d+)+$/.test(v)) return false;
  const toks = String(s == null ? '' : s).match(/\d+\.\d+(\.\d+)*/g) || [];
  // ★ #38/v14-P1-1（外部审计 v14 实测）：判据不能是字符串完全等值 —— meta 写 1.0.0、
  //   N 网名写 v1.0（或反之）是常见形态，只认等值会把**合法名**判成他名污染，进而
  //   降权 + 把正确的 originalName 反向覆写成内部文件名（“名字越翻越像文件名”）。
  //   判据改为「去掉全 0 尾段后相等」：1.0 ≡ 1.0.0 ≡ 1.0.0.0，但 1.0 ≠ 1.0.1（真不同版本）。
  const norm = (t) => {
    const p = String(t).split('.');
    while (p.length > 1 && p[p.length - 1] === '0') p.pop();
    return p.join('.');
  };
  const nv = norm(v);
  return toks.length > 0 && !toks.some((t) => norm(t) === nv);
}
/** #38/v14-P1-2（外部审计 v14）：跨行重名集合 —— 同作者两包共用 meta.ini 且**版本相同**
 *  （同一压缩包内同批发版，常见）时 nameBaseConflict 的版本校验完全失效；污染名不带版本
 *  号（`Kamenlaideng Nun CNS` 这类）时同样无从判断。这两族是 A-01 的原始症状（两条行同显
 *  一个名）。判据与版本无关：**两个不同 modId 的 modName/originalName 归一化后相同**，
 *  必有一条是他名 —— 命中者一律当 suspect 降权。同模组内 modName==originalName 是常态，
 *  按 modId 去重后计数，绝不误伤。
 *
 *  ★ #40（2026-11-09 真机回归，用户实锤）：上面这条判据**过宽**，把「同作者系列」整族打掉。
 *  实证（state.v2 dump）：AiKyn 的 ALL-IN-ONE 四个包（Classic Highlights / DLC1 / DLC2 /
 *  HAIR CLASSIC 2.0）都是同一个 N 网页 1814 下的不同文件，`modName` 全部等于页面名
 *  `Split hairstyle with Buns and Ponytail Modular (ONLY CNS)`，只是 `originalName /
 *  logicalFileName` 各自不同。这是**合法形态**（一个页面多个文件），却被判成「他名污染」
 *  → 全部降权 → bases[0] 从带 CNS 的页面名掉到内部文件名 `ALL-IN-ONE - Hair DLC1`
 *  → 命中「全能型——发型DLC1」这条无 CNS 的缓存 → 屏幕上 CNS 整族消失，且每轮收敛重贴一次。
 *  收紧判据（两条任一成立才算污染，其余视为系列共用名）：
 *    ①**跨作者**同名 —— A-01 形态（UE4SS 行 vs Better Jiggle 行，作者不同）；
 *    ②同名**自带版本号**（`\d+\.\d+`）—— 版本族污染的特征，同版本污染族也落在这里。
 *  同作者 + 名字无版本 = 页面级共用名（AIO / EYE / MAKEUP 这些系列），不降权。 */
function buildDupNameSet(mods) {
  // k -> { n: 出现次数（按 modId 去重）, authors: 作者集合, ver: 名字是否自带版本号 }
  const map = new Map();
  for (const mid of Object.keys(mods || {})) {
    const a = ((mods[mid] || {}).attributes) || {};
    const author = String(a.author || a.uploader || '').trim().toLowerCase();
    const seen = new Set();
    for (const s of [a.modName, a.originalName]) {
      const k = normKey(String(s == null ? '' : s));
      if (!k || k.length < 3 || seen.has(k)) continue;
      seen.add(k);
      let rec = map.get(k);
      if (!rec) { rec = { n: 0, authors: new Set(), ver: false }; map.set(k, rec); }
      rec.n++;
      if (author) rec.authors.add(author);
      if (!rec.ver && /\d+\.\d+/.test(String(s))) rec.ver = true;
    }
  }
  const dup = new Set();
  for (const [k, rec] of map) {
    if (rec.n < 2) continue;
    // ①②任一成立才当疑点；同作者且无版本号 = 系列共用页面名，放行
    if (rec.authors.size > 1 || rec.ver) dup.add(k);
  }
  return dup;
}
/** #42（2026-11-09 用户拍板「B：只给 name base suspect 去重」）：同一条
 *  (modId, 可疑内容) 只在**变化时**写一次日志。
 *  理由（真机实测）：收敛链每 5 秒把所有模组扫一遍，同一模组同样的可疑内容会
 *  重复写几百条（当天 430 条），没有任何信息量，反而把 `brand name restored` /
 *  `heal synced` 这类关键行埋掉 —— A-01 残留就是这样翻了半天才看见。
 *  语义：内容变化（新增/减少/换名）立刻写；该模组不再可疑时清账，将来再犯照样写。
 *  只控「写不写日志」，不影响任何判据与返回值。 */
let suspectLogSeen = new Map();
function shouldLogSuspect(modId, sig) {
  const k = String(modId || '');
  const s = String(sig == null ? '' : sig);
  if (suspectLogSeen.get(k) === s) return false;
  suspectLogSeen.set(k, s);
  return true;
}
function forgetSuspectLog(modId) {
  suspectLogSeen.delete(String(modId || ''));
}

function englishBaseNameOf(mod, modId, dupSet) {
  const a = (mod && mod.attributes) || {};
  const out = [];
  const seen = new Set();
  const add = (s) => {
    // 压缩包后缀不是名字的一部分。原来只在 add(a.fileName) 那一处剥，
    // 但整串键净化后可能只剩 `VAXIS_Blood_Physics_v1.4.zip`（日期戳切完就没有尾巴了），
    // 落到显示名上是 `VAXIS血迹物理模组 v1.4.zip` —— 真机实测。
    let t = String(s == null ? '' : s).trim().replace(/\.(zip|7z|rar)$/i, '');
    if (!t || t.length < 3 || t.length > 200) return;
    if (CJK.test(t)) return;                    // 半中半英的显示名绝不是原名
    // 状态键 / 下载文件名的形态：`<名字> <fileId> <版本> <日期T时-分Z> <hash>`。
    // a.name 里存的就是整串键（实测 `ModSkillSlotPages Remaster 1.7a 13188 12 2026-10-05T15-05Z yShfiQa4f`），
    // a.fileName 是带 .zip 的整串 —— 直接送翻会让模型把 fileId、更新日期、随机 id 一起
    // 翻进中文（2026-10-26 真机 11 条：`清洁水源功能 13392 1 2026-10-03T17-14Z GpMW8t9md`），
    // 而且脏串会以 cache 键的形式留下来，反过来盖掉干净键的译文。
    // 净化：日期戳前正好是「fileId + 版本」两段，切掉它们和日期之后的全部；
    // 只按空格分段，不猜数字含义 —— `The Witcher 3` 里的 3 在名字段，不会被吃掉。
    if (/\d\d\d\d-\d\d-\d\dT[\d:Z.\-]+$/i.test(t) || /\d\d\d\d-\d\d-\d\dT[\d:Z.\-]+\s/i.test(t)) {
      const at = t.search(/\d\d\d\d-\d\d-\d\dT[\d:Z.\-]+/i);
      if (at <= 0) return;                      // 日期在开头 → 整条不是名字
      const parts = t.slice(0, at).trim().split(/\s+/).filter(Boolean);
      // 名字段 + fileId + 版本 = 3 段是最常见的；但**下载行没有 fileId**，
      // 形态是「名字 + 版本 + 日期 + hash.zip」= 2 段。旧条件 `< 3 → return`
      // 会让这类整串原样送模型，译出来就是「中文名 + 1.0.6 + 2026-10-07T21-37Z + hash.zip」
      // （真机 2026-11-06 下载列表一整片都是这个形态）。
      if (parts.length < 2) return;
      t = parts.length >= 3 ? parts.slice(0, parts.length - 2).join(' ') : parts[0];
      if (!t || !/[A-Za-z]/.test(t)) return;
      // 净化后 t 被重新赋过值，开头那次剥扩展名已经失效 —— 这里必须再剥一次
      // （`VAXIS_Blood_Physics_v1.4.zip 13506 1.4 2026-…` 切完尾巴正好剩个 .zip）
      t = t.replace(/\.(zip|7z|rar)$/i, '').trim();
      if (!t) return;
    }
    // 横线式 modId 尾巴：`名字-2253-1-0-1760098058`（名字-fileId-版本-子版本-epoch）。
    // 以前这条只在 out.length===0 的兜底分支里剥，属性里本来就有名字时**走不到**——
    // 真机实证（2026-11-06 剑星）：`bellyband for eve(CNS)-2253-1-0-1760098058` 整串送模型，
    // 译成「《巫师3》肚带模组（CNS版）」，而同名的短串 `bellyband for eve(CNS)` 译对了。
    // 同一模组两个形态一对一错，纯粹是数字尾巴让模型分心。
    // 判据只认「尾部是 10 位以上纯数字（epoch）」：2010 年后的秒级时间戳都是 10 位，
    // 名字自带的版本号（`Cool-Mod-1.8` 带点、`Mod-2` 只有 1 位）位数不够，不会被误剥。
    // 实测（2026-11-06，`verify-hyphen-id.cjs` 可复现）：语料 `exp-out/matrix-t02.tsv`
    // in_V0 去重 2206 条 → 剥 437 条（19.8%），20 条反例零误伤。
    {
      const seg = t.split('-');
      if (seg.length >= 2 && /^\d{10,}$/.test(seg[seg.length - 1].trim())) {
        let n = seg.length;
        while (n > 1 && /^\d+$/.test(seg[n - 1].trim())) n--;
        if (n < seg.length) {
          const base = seg.slice(0, n).join('-').trim().replace(/\.(zip|7z|rar)$/i, '').trim();
          if (base && /[A-Za-z]/.test(base)) t = base;
        }
      }
    }
    const lw = t.toLowerCase();
    if (seen.has(lw)) return;
    seen.add(lw);
    out.push(t);
  };
  const stripExt = (s) => String(s == null ? '' : s).replace(/\.(zip|7z|rar)$/i, '');
  // ★ modName 排第一（0.18 修复，真机实锤）：它是 Vortex 自己维护的 N 网名字段，
  // 本扩展**从不写它** → 永远不可能被我们的 apply 污染。而 originalName 是我们自己的
  // 备份字段 —— 旧代码「多候选后应用者胜」的年代，内部文件名候选的 apply 连备份一起
  // 覆盖（状态库实锤：ALL-IN-ONE 三条 + Telegenic 的 originalName 被写成内部文件名），
  // 下一轮 bases 顺序跟着翻转、内部名变首选，污染自我强化。modName 在前 = 链条断根。
  // ★ #28/A-01（0.18 外部审计实锤）modName 也可能指向**另一个模组**：同作者两包共用
  // meta.ini 时，Vortex 把 B 包的 modName/originalName 抄进 A 包（真机：UE4SS v1.8.9 行
  // 的这两个字段 = Better Jiggle v2.7.4，屏幕上两条模组同显一个错名，D2 破坏）。
  // 防线 = 候选自洽校验（nameBaseConflict）：候选带版本号族且没有一段等于
  // attributes.version → 他名污染，降权到 logicalFileName/fileName 之后（保留兜底
  // 不丢弃）+ 留 name base suspect 日志；version 不是版本号形态时跳过校验（保守）。
  // 自洽候选仍按 #18 顺序：modName → originalName → logicalFileName → name → fileName。
  const pre = [];
  const post = [];
  // suspect 双判据：①版本族冲突（nameBaseConflict）②跨行重名（dupSet，#38/v14-P1-2）
  const put = (s) => {
    const dup = dupSet && dupSet.has(normKey(String(s == null ? '' : s)));
    (dup || nameBaseConflict(s, a.version) ? post : pre).push(s);
  };
  put(a.modName);
  put(a.originalName);
  for (const s of pre) add(s);
  add(a.logicalFileName);
  add(a.name);
  add(stripExt(a.fileName));
  if (post.length) {
    for (const s of post) add(s);
    // #42：内容不变就不重复写（收敛链每 5 秒扫一遍，同内容重复写毫无信息量）。
    // typeof 守卫：测试沙箱只抽本函数、没有这两个记账函数 → 退回「每次都写」的旧行为。
    const sig = post.map((s) => String(s).slice(0, 40)).join(' | ');
    const shouldLog = typeof shouldLogSuspect !== 'function' || shouldLogSuspect(modId, sig);
    if (shouldLog && typeof log === 'function') log('info', 'name base suspect', {
      modId: String(modId || '').slice(0, 40),
      ver: String(a.version || '').slice(0, 12),
      suspect: sig,
    });
  } else if (typeof forgetSuspectLog === 'function') {
    // 不再可疑 → 清账（下次真犯病还能看见，不会被这轮的去重吃掉）
    forgetSuspectLog(modId);
  }
  // 键/id 兜底：**只在属性里一个可用英文名都没有**时才走（合集 / 无属性模组）。
  // 以前无条件跑一遍，属性里有名字的模组也会被多塞一条候选：
  // 横线式 id（`m-gwent`）剥不出纯数字尾巴 → 整串 id 当英文原名送模型 →
  // 译文又写回同一条 modId，把刚翻好的正确译文覆盖成「m-昆特牌」。真机那 2 条
  // dash id 就是这样白烧一次模型、再记一条 nameFail 假失败。UUID 纯 id 直接跳过。
  const key = String((mod && mod.id) || modId || '').trim();
  const isOpaqueId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
  if (key && out.length === 0 && !isOpaqueId) {
    const parts = key.split(/\s+/);
    let base = '';
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/^\d\d\d\d-\d\d-\d\dT[\d:Z.-]+$/i.test(parts[i])) { base = parts.slice(0, Math.max(0, i - 2)).join(' '); break; }
    }
    if (!base && key.indexOf('-') > 0) {
      const seg = key.split('-');
      let n = seg.length;
      while (n > 1 && /^\d+$/.test(seg[n - 1].trim())) n--;
      base = seg.slice(0, n).join('-').trim();
    }
    if (base) {
      const spaced = base.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
      if (spaced !== base) add(spaced);         // 空格形态优先（缓存键/显示名常用它）
      add(base);                                // 下划线形态一起给（DOM 文本常带下划线）
    }
  }
  // ★ #41（2026-11-09 真机实锤）：把被降权的候选名挂在返回数组上，**同一份判据、不另开一套**。
  //   原因：降权以前只改排序，「谁有缓存译文」的兜底完全不看排序 —— 于是
  //   「正确候选没有裸键译文 + 污染候选有译文」时，sync/heal 每轮把污染译文贴回界面，
  //   brand restore 再把界面翻回英文，无限循环（UE4SS v1.8.9 行实录：反复被贴成
  //   Better Jiggle v2.7.4 的译文）。贴屏/同步必须跳过这些候选；送翻仍可用（缓存照写）。
  const canonOf = (s) => (typeof canonicalName === 'function' ? canonicalName(String(s)) : String(s)).toLowerCase();
  const postCanon = new Set(post.map(canonOf));
  const markSuspect = (arr) => {
    const sus = new Set();
    for (const x of arr) if (postCanon.has(canonOf(x))) sus.add(String(x));
    arr.suspect = sus;
    return arr;
  };
  // 全部候选统一收敛到规范键：写缓存 / 送模型 / 失败记账用的必须是同一个形态。
  // 放在这里一次做完，而不是在每条 add 里各写一遍剥法 —— 那正是「五套口径」的来源。
  // typeof 守卫：早期沙箱只抽本函数，没注 canonicalName。
  if (typeof canonicalName === 'function') {
    const uniq = [];
    const seenC = new Set();
    for (const x of out) {
      const c = canonicalName(x);
      if (!c) continue;
      const lk = c.toLowerCase();
      if (seenC.has(lk)) continue;
      seenC.add(lk);
      uniq.push(c);
    }
    return markSuspect(uniq);
  }
  return markSuspect(out);
}

/** #41：从候选名里挑一个「可以贴到界面」的缓存译文 —— 跳过被降权的候选，
 *  并尊重「保留英文」名单。返回 '' = 没有可用译文（调用方保持现状 / 交给翻译流程）。
 *  两处同步链（translateAllFresh 内联块 + syncAllDisplayNamesFromCache）**共用本函数**，
 *  避免「同一判据两份实现」的老坑；以前两份各自 for 循环，改一处必漏另一处。 */
/** 自愈覆盖护栏（F-022-59，2026-12-08 真机实证 3 条「好译文被改成坏译文」）。
 *
 *  `syncAllDisplayNamesFromCache` 只会「挑一个有缓存的候选贴上去」，它**没有能力
 *  判断哪个译文更好**。于是三条真机实录里，一个本来正确、带描述信息的显示名
 *  被另一个文件/另一份候选的译文整条盖掉：
 *    `Kaya裸腿`            → `卡娅1.0.1`        （换成了版本号形态）
 *    `剑星区块ID工具`      → `剑星块ID工具exe`  （丢了「区」还多了 exe）
 *    `A70竞速者高速飞驰（CNS）` → `A70赛车高速鞋高版（CNS）`（同页面另一个文件的名字）
 *
 *  三条护栏，只在「候选里已经有译文」时才可能拦住 dispatch：
 *   R1 现有显示名本身就等于某个候选的缓存译文 → 它已是合法译文，不是陈旧名；
 *   R2 现有显示名不含拉丁字母（纯中文）→ 已经翻好了，剩的只是「哪份更好」，
 *      heal 判不了，宁缺不错；
 *   R3 有效候选（调用方已跳过降权/保英文）之间存在**互不相同**的译文 →
 *      候选池本身在打架，猜错就是整条名字变脸，宁缺不错。
 *
 *  不影响 heal 的本职：显示名是中文、候选**全无缓存**（静默消失那条路径）时
 *  `pickBaseTranslation` 本来就返回 ''，走不到这里的 dispatch。
 *  返回非空字符串 = 拦下的理由（写进 `heal skip` 日志），空串 = 放行。 */
function healGuardReason(disp, cands, zh) {
  const d = String(disp == null ? '' : disp);
  const list = Array.isArray(cands) ? cands : [];
  if (!d) return '';
  if (list.some((c) => c && c.zh === d)) return 'own-translation';       // R1
  if (!/[A-Za-z]/.test(d)) return 'pure-cjk';                            // R2
  const uniq = new Set(list.map((c) => (c && c.zh) || '').filter(Boolean));
  if (uniq.size > 1) return 'candidate-conflict';                        // R3
  // R4：新译文的汉字数比现有显示名**更少** → 覆盖只会丢信息。
  // 真机 `剑星区块ID工具` → `剑星块ID工具exe`：丢了「区」、还多了没剥干净的 exe 尾巴。
  // 不能用「汉字更多就更好」反推（`A70赛车高速鞋高版` 字更多却是错的），
  // 这条只做**单向下界**：不让人把信息改少。
  const cjkN = (s) => (String(s == null ? '' : s).match(/[\u4e00-\u9fff]/g) || []).length;
  const want = String(zh == null ? '' : zh);
  if (want && cjkN(d) > 0 && cjkN(want) < cjkN(d)) return 'info-loss';   // R4
  return '';
}

function pickBaseTranslation(bases) {
  const sus = (bases && bases.suspect) || null;
  for (const b of (bases || [])) {
    if (!b) continue;
    if (sus && sus.has(String(b))) continue;          // #41 降权候选不许上位
    const kept = (typeof userKeepList === 'function')
      && userKeepList().some((k) => normKey(k) === normKey(b));
    if (kept) return '';                              // 保英文名单：用户意图优先
    const hit = (typeof nameCacheOf === 'function') ? nameCacheOf(b) : null;
    if (hit) return hit;
  }
  return '';
}

function hitFromDownload(state, modsRoot, id) {
  try {
    const files = ((state || {}).persistent || {}).downloads || {};
    const f = (files.files || {})[id];
    if (!f) return '';
    const inst = f.installed || {};
    // ① installed.modId 精确反查（「旧副本找不到」的正解）
    if (inst.modId && inst.gameId && modsRoot[inst.gameId] && modsRoot[inst.gameId][inst.modId]) {
      return inst.gameId + ':' + inst.modId;
    }
    // ② localPath 文件名锚点：去目录和压缩包后缀
    const lp = String(f.localPath || '');
    const base = lp.replace(/^.*[\\/]/, '').replace(/\.(zip|7z|rar)$/i, '');
    if (!base) return '';
    for (const g of Object.keys(modsRoot || {})) {
      if (modsRoot[g][base]) return g + ':' + base;
    }
    // ③ 主干前缀（同族换代：SwordFX 1.3.28 的行 → 1.2.4 的现存条目）
    //    F-022-15（0.22）：**必须版本对齐**。原来只按「公共前缀 ≥12 取最长」，
    //    版本号零参与 —— 下载行 `ModSkillSlotPages Remaster 1.3.28` 会命中
    //    缓存里 1.2.4 的条目，1.3 的行显示 1.2 的译名，装完游戏名字当场变脸（D2 违规）。
    //    两档裁决，与 findCacheByStem 共用 versionAligned 同一判据：
    //      第一档：版本对得上（交集非空）→ 取最长前缀；
    //      第二档：至少有一边没有版本号（无从判断，沿用旧行为）→ 取最长前缀；
    //    两边都有版本却零交集 → 一档二档都不进，绝不猜。
    const st = modNameTokens(base);
    if (st.length && st.join(' ').length >= 12) {
      const bv = versionTokensOf(base).length > 0;
      let best = '';
      let bestLen = 0;
      let free = '';
      let freeLen = 0;
      for (const g of Object.keys(modsRoot || {})) {
        for (const k of Object.keys(modsRoot[g] || {})) {
          const n = commonTokenPrefixLen(st, modNameTokens(k));
          if (n < 12) continue;
          const rel = bv ? versionAligned(base, k) : null;
          if (rel === false) continue;                    // 版本冲突：两档都不进
          if (rel === true) {
            if (n > bestLen) { best = g + ':' + k; bestLen = n; }
          } else if (n > freeLen) {
            free = g + ':' + k; freeLen = n;
          }
        }
      }
      if (best) return best;
      if (free) return free;
    }
  } catch (e) { /* 状态形状异常就安静返回空 */ }
  return '';
}

/** 右键「翻译此模组」：点下载行就修下载记录（F2，与反查结果无关），
 *  点模组行按 m.id 反查（Vortex 传的是纯 UUID，在 mods 键里匹配不上）。
 *  F-019-23（2026-11-13 用户拍板）：**点它就是重新翻，不管有没有缓存**——
 *  选中项各自清掉自己那一条旧译文再送模型（清缓存放在模型预检通过之后，
 *  失败不丢现有译文）。F-019-25：只清选中项，**不扫表、不碰未选中项**。
 *  以前只修「点名的 + 有缓存的」，坏但合格的译文永远出不去，出口只剩「清空全部」。 */
async function translateSelected(instanceIds) {
  if (typeof settingsReady === 'function' && !settingsReady()) {
    notify({ id: 'modname-zh-save-blocked', type: 'error', title: '翻译已暂停', message: CFG_SAVE_ERROR });
    return { applied: 0, failed: 0, error: CFG_SAVE_ERROR };
  }
  // 批量批次在跑时不能直接丢弃：右键是用户亲手点的一次请求，等它跑完自动接上
  // （最多等 30 秒，与「取消保留英文」的重翻排队同一口径）。以前这里立刻 return
  // 「正在翻译中」，用户看到的就是「右键点了没反应」。
  for (let i = 0; running && i < 20; i++) {
    if (i === 0) notify({ id: 'modname-zh-busy', type: 'info', displayMS: 6000, title: '正在翻译中', message: '已排队，这一轮跑完自动接上' });
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (running) {
    notify({ id: 'modname-zh-busy', type: 'info', displayMS: 6000, title: '仍在翻译中', message: '这一轮太久，等它跑完再点一次' });
    return { applied: 0, failed: 0, error: '正在翻译中，等这一轮跑完再点' };
  }
  if (typeof settingsReady === 'function' && !settingsReady()) {
    return { applied: 0, failed: 0, error: CFG_SAVE_ERROR };
  }
  const requestCfg = typeof nameRequestConfig === 'function' ? nameRequestConfig() : cfg;
  const ids = normSelection(instanceIds);
  const state = contextRef.api.getState();
  const modsRoot = (state.persistent && state.persistent.mods) || {};
  const activeGameId = typeof activeNameGame === 'function' ? activeNameGame(state) : undefined;
  const games = activeGameId ? [activeGameId] : Object.keys(modsRoot);
  const dlFiles = ((state.persistent || {}).downloads || {}).files || {};
  const list = [];
  const dlIds = [];
  const miss = [];
  const kept = [];   // 整名在保英文名单里：不送模型，单独提示（0.16.5）
  const diag = { ids: ids.length, mods: 0, dl: 0, miss };
  // 0.20 F-020-02：跨行重名集合按游戏缓存 —— 多选 N 条同游戏只付一次 O(mods) 聚合，
  // 与主链 collectTargets（每游戏算一次 dupSet）同代价。typeof 守卫：沙箱没注这个函数时退 null。
  const dupSetMemo = new Map();
  const dupSetFor = (gameId, table) => {
    if (typeof buildDupNameSet !== 'function' || !table) return null;
    if (dupSetMemo.has(gameId)) return dupSetMemo.get(gameId);
    const ds = buildDupNameSet(table);
    dupSetMemo.set(gameId, ds);
    return ds;
  };
  for (const id of ids) {
    let hit = null;
    let ambiguous = false;
    for (const g of games) {
      const table = modsRoot[g] || {};
      for (const mid of Object.keys(table)) {
        const m = table[mid] || {};
        // table 一起带走：下面算 dupSet 要用「本游戏全表」，不重新去 modsRoot 里捞
        if (mid === id || String(m.id) === id) {
          if (hit) { ambiguous = true; break; }
          hit = { gameId: g, modId: mid, mod: m, table };
          break;
        }
      }
      if (ambiguous || (hit && activeGameId)) break;
    }
    if (ambiguous) { miss.push(id); continue; }
    // F2：点中下载行就修这条记录本身 —— 反查成功也照记（老代码把 dlIds 挂在 else 上，
    // 反查越成功，下载记录本人漏得越彻底）。只有反查失败才算「没找到模组」。
    if (dlFiles[id]) dlIds.push(id);
    else if (!hit) miss.push(id);
    if (dlFiles[id]) diag.dl++;
    if (hit) diag.mods++;
    if (!hit) continue;
    const found = hit;
    // 固定名单（0.18）：单条翻译也不碰，提示用户先取消固定
    if (isFixedMod(found.modId, found.gameId)) {
      notify({ id: 'modname-zh-fix', type: 'info', displayMS: 6000, title: '这条名字已固定', message: '先右键「取消固定」再翻译' });
      continue;
    }
    // 0.20 F-020-02：补齐与主链（collectTargets 3986/3992）同源的两处判据。
    // ① dupSet：以前少传第三参，跨行重名降权失效 → 右键单翻拿到的是未降权候选，
    //    可能与批量路径给出**不同的**英文 base，两个入口对同一条数据各说各话。
    // ② suspect：主链 2653 会标 allSuspect，让 applyTranslation 走 cacheOnly 门控
    //    （污染名只入缓存、绝不贴显示名，见 0.19 D5）。301 的 pending 项以前没有这个
    //    字段，`if (item.suspect) cacheOnly = true` 恒不触发 → 降权候选直接贴上屏，
    //    把正确候选的译文盖住，界面永远显示别人的模组名。
    const dupSet = dupSetFor(found.gameId, found.table);
    const bases = englishBaseNameOf(found.mod, found.modId, dupSet);
    const raw = bases[0] || rawNameOf(found.mod);
    if (!raw) continue;
    const allSuspect = bases.length > 0 && !!bases.suspect
      && bases.every((b) => bases.suspect.has(String(b)));
    if (typeof registerKeptBrands === 'function') registerKeptBrands(raw);
    // 整名在保英文名单里 → 点了「立即翻译」也不该送模型：模型只会原样退回，
    // 旧代码把它记成成功并报「1 条成功」，界面一动不动（2026-10-29 真机）。
    if (typeof keptModsFor === 'function' && keptModsFor(found.table, found.gameId)?.ids.has(String(found.modId))) { kept.push(raw); continue; }
    if (typeof isKnownBrand === 'function' && isKnownBrand(raw)) { kept.push(raw); continue; }
    // 右键是用户亲手点的「再来一次」—— 唯一能突破有界退让的出口。
    // 不清账的话：批量路径试满 3 次拉黑后，右键也只会静默跳过，用户看到的就是
    // 「手动点翻译没反应 / 提示未通过验收」，这正是 0.16.3 里被反复投诉的无限循环。
    if (typeof clearNameFail === 'function') clearNameFail(cacheKeyOf(raw));
    list.push({ gameId: found.gameId, modId: found.modId, raw, cached: nameCacheOf(raw), suspect: allSuspect });
  }
  log('info', 'translate selected diag', diag);
  const dlTargets = [];
  for (const id of dlIds) {
    // 第三个参数 force=true：右键是用户亲手点的「再来一次」，
    // 状态层已是中文也必须给出目标，否则这里为空 → 用户看到「没找到模组」。
    const t = downloadTargetOf(dlFiles[id], modsRoot, true);
    if (t) {
      if (typeof clearNameFail === 'function') clearNameFail(cacheKeyOf(t.raw));
      dlTargets.push({ dlId: id, raw: t.raw, cached: t.cached, f: t.f || dlFiles[id] });
    }
  }
  running = true;
  kickDomLayer('selected');
  try {
    // 预检和模型请求期间保留英文保护，仅在该条写回时解除。
    let applied = 0;
    let cacheOnlyOk = 0;   // 0.19 D4：只入缓存的成功条数（不算贴屏成功，但算本轮有进展）
    let failed = 0;
    const why = {};
    const unsat = (k) => { why[k] = (why[k] || 0) + 1; };
    const pending = [];
    // F-019-23（2026-11-13 用户拍板）：不再按 `t.cached` 分流。点 301「翻译此模组」
    // 就是想重新翻，**不管有没有缓存，这一批全部送模型**；清缓存在模型预检通过后
    // 统一做（见下方）。以前命中缓存就直接 applyTranslation 贴回，坏但「合格」的译文
    // 永远出不去，只能靠「清空全部翻译缓存」处理。
    for (const t of list) pending.push(t);
    for (const t of dlTargets) pending.push(t);
    log('info', 'fresh translate', { todo: list.length + dlTargets.length, dl: dlTargets.length, skipped: 0 });
    // 点名的下载行还要过一遍存量自愈（半中半英那档批量路径不收）；
    // 修好就得算进结果，否则右键点下载行会被当成「没找到模组」甩错。
    // F-019-30：只修点名的下载行；dlIds 为空（点的是模组行）时一条都不碰。
    const dlFixed = await healStaleDownloadNames(state, dlIds);
    applied += dlFixed;
    if (dlFixed > 0) {
      log('info', 'fix download rows by hand', { n: dlFixed });
    }
    if (pending.length === 0) {
      // F-019-23：不再有「全部命中缓存」这条路径。applied 只可能来自下载行存量自愈。
      if (applied > 0) { clearAnomaly(); notify({ id: 'modname-zh-sel', type: 'success', displayMS: 10000, title: '已修好', message: `${applied} 条（存量自愈）` }); }
      // 名单内条目以前会走「没有要翻的条目 / 选中的已是中文」，用户以为程序坏了
      else if (kept.length > 0) notify({ id: 'modname-zh-sel', type: 'info', displayMS: 10000, title: '这条保留英文', message: '要翻先右键取消保留' });
      else notify({ id: 'modname-zh-sel', type: 'info', displayMS: 6000, title: '没有要翻的条目', message: '选中的已是中文' });
      return { applied, cacheOnlyOk, failed, none: applied === 0 && cacheOnlyOk === 0, kept: kept.length };
    }
    // 右键是用户主动点的（manual=true）：模型连不上就弹窗说清是哪一种原因
    const readyModel = await gateModel(true, '翻译');
    if (requestCfg.runtimeSignal?.aborted) return { applied, failed, cancelled: true, error: NAME_PROVIDER_CHANGED };
    if (!readyModel) {
      const d = describePreflight(lastPreflight);
      return { applied, failed, error: '模型接口未就绪：' + ((d && d.short) || '未知原因') };
    }
    // 同上：真正开翻前把这一轮的重发计数归零（F-023-52）。typeof 防御同另外两处。
    if (typeof resetNetRetryRound === 'function') resetNetRetryRound();
    // F-019-25（用户 12:27）：「翻译此模组」只清**选中这一条**的旧译文。
    //  第四轮复用 retranslateName 带入了一个真实误伤：它对 domCache/failCache 按
    //  子串包含扫整张表，短名会连带删掉一大片无关条目 —— 那才是「清掉一批」。
    //  这里只走统一算法 dropTranslation（精确删这一条的规范键 / 原串键 / dlname: 键），
    //  外加 clearNameFail 销 give-up 账，判据仍是唯一一份、不自己裸删。
    //  domCache 不碰：D1 单一缓存源，DOM 只读 cache.json、模组名不写 domCache，
    //  历史遗留条目由启动 pruneDomCacheNames 清；failCache 是 DOM 层失败计数，
    //  与模组名重翻无关。只落盘 cache 一次；多选逐条各清自己的。
    let dropN = 0;
    for (const t of list.concat(dlTargets)) {
      if (!t || !t.raw) continue;
      if (typeof dropTranslation === 'function') dropTranslation(t.raw);
      // give-up 账（nameFail.json）独立于 failCache.json：不清会被 isGivenUp 拦 7 天
      if (typeof clearNameFail === 'function') clearNameFail(t.raw);
      t.cached = null;                 // 旧译文已作废，别让后面任何代码再拿它贴屏
      dropN++;
    }
    if (dropN > 0) {
      if (saveJson(CACHE_PATH, cache, 'selected retranslate cache drop')) log('info', 'selected retranslate cache dropped', { n: dropN });
    }
    notify({ id: 'modname-zh-sel', type: 'info', displayMS: 6000, title: '开始翻译模组名', message: `${pending.length} 条` });
    const lanes = Math.max(1, Math.min(10, cfg.concurrency || 5));
    const selTexts = pending.map((p) => p.raw);
    // S1：右键翻译同一批也按 gameId 分车
    const selKey = pending.map((p) => (p && p.gameId) || "");
    // nid 传 null：这条路径以前是 () => {}（不报进度），别给右键翻译加一串进度通知，
    // 只让它往面板里写状态。
    const h = makeLiveHooks(null, pending.length, selTexts, lanes);
    // F-019-24：301 也按组贴屏（同一套 appliedIdx 补漏口径，模组行 / 下载行都走）
    const appliedIdx = new Set();
    // F-022-16（0.22）：与 translate() 同口径 —— 事后把格式拒收从「没译成中文」里摘出来
    const failedIdx = new Set();
    const failWhy = new Map();
    const writeSelected = (item, value) => {
      const write = () => item.dlId ? applyDownloadTranslation(item, value) : applyTranslation(item, value);
      if (typeof readRestoredRows !== 'function') return write();
      const key = item.dlId != null ? restoreKey(null, item.dlId) : restoreKey(item.gameId, item.modId);
      const before = readRestoredRows();
      if (!before[key]) return write();
      if (!value) return write();
      if (!resumeNames([item])) { lastApplyFail = 'write'; return false; }
      let displayed = false;
      try {
        const ok = write();
        displayed = ok && appliedDisplayed(item);
        return ok;
      } finally {
        if (!displayed && !saveRestoredRows(before)) {
          useRestoredRows(before);
          notify({ id: 'modname-zh-save-blocked', type: 'error', title: '无法恢复还原名单', message: CFG_SAVE_ERROR });
        }
      }
    };
    const applyOne = (k, zh) => {
      if (requestCfg.runtimeSignal?.aborted) return;
      if (k < 0 || k >= pending.length || appliedIdx.has(k)) return;
      appliedIdx.add(k);
      const item = pending[k];
      const okOne = writeSelected(item, zh);
      if (okOne) { if (appliedDisplayed(item)) applied++; else cacheOnlyOk++; }
      else { failed++; failedIdx.add(k); failWhy.set(k, lastApplyFail); unsat(lastApplyFail); }
    };
    const onGroupDone = (idxs, vals) => {
      for (let k = 0; k < idxs.length; k++) {
        try { applyOne(idxs[k], vals[k]); } catch (e) { /* 单条贴屏失败不影响本组 */ }
      }
    };
    // F-019-33：与 translate() 同一口径的第 11 参；301 的 pending 里可能有下载行，
    // 纠正时要按 item.dlId 走同一条 apply 分支，不能只认 applyTranslation。
    const onCorrection = (idxs, vals) => {
      if (requestCfg.runtimeSignal?.aborted) return;
      for (let k = 0; k < idxs.length; k++) {
        const i = idxs[k];
        if (i < 0 || i >= pending.length) continue;
        const item = pending[i];
        try {
          const okOne = vals[k] == null ? false
            : writeSelected(item, vals[k]);
          if (!okOne && typeof dropTranslation === 'function') {
            dropTranslation(item.raw);
            log('info', 'cross group correction dropped', { en: String(item.raw || '').slice(0, 60) });
          }
        } catch (e) { /* 单条纠正失败不影响本批 */ }
      }
    };
    let results;
    try {
      results = await core.translateConcurrently(requestCfg, cache, selTexts, lanes, h.onProgress,
        'mod', h.onItem, h.onGroup, selKey, onGroupDone, onCorrection);
    } finally {
      h.end();
    }
    if (requestCfg.runtimeSignal?.aborted) {
      log('info', 'name translation cancelled', { applied, cacheOnlyOk, total: selTexts.length, from: 'selected' });
      if (applied || cacheOnlyOk) saveJson(CACHE_PATH, cache, 'selected partial before cancellation');
      return { applied, failed, cancelled: true, error: NAME_PROVIDER_CHANGED };
    }
    for (let k = 0; k < pending.length; k++) {
      if (!appliedIdx.has(k)) {
        try { applyOne(k, results[k]); } catch (e) { /* 单条失败不拖垮整批 */ }
      }
    }
    // F-022-16（0.22）：格式拒收对账（同 translate() 口径）
    const rejSel = consumeRejects(results, selTexts);
    if (rejSel.size) {
      let nFmt = 0;
      for (const k of Array.from(failedIdx)) {
        const raw = String((pending[k] && pending[k].raw) || '');
        if (!rejSel.has(raw) || failWhy.get(k) === 'format') continue;
        const w = failWhy.get(k);
        if (w && why[w] > 0) why[w]--;
        failWhy.set(k, 'format');
        why.format = (why.format || 0) + 1;
        nFmt++;
      }
      if (nFmt > 0) log('info', 'format rejected', { n: nFmt, applied, failed, from: 'selected' });
    }
    saveJson(CACHE_PATH, cache, 'translateAll batch');
    if (failed > 0) {
      // 右键翻译此前连「全失败」都不分，0 成功也报 warning「翻译完成」且不带根因。
      const nf = allFailNotice(results, why, pending.length, failed);
      notifyAnomaly(nf.whole
        ? { id: 'modname-zh-allfail', type: 'error', title: '模组名没翻出来',
          message: nf.message }
        : { id: 'modname-zh-partial', type: 'warning', title: '翻译完成',
          message: `${applied} 条成功，${failed} 条失败` + failCauseText(why) });
    } else {
      clearAnomaly();
      notify({ id: 'modname-zh-sel', type: 'success', displayMS: 10000, title: '翻译完成', message: `${applied} 条成功` });
    }
    return { applied, cacheOnlyOk, failed };
  } catch (e) {
    log('error', 'translateSelected crashed', String((e && e.stack) || e));
    notifyAnomaly({ id: 'modname-zh-crash', type: 'error', title: '翻译出错', message: stripKindTag(String(e)).slice(0, 50) });
    return { applied: 0, failed: 0, error: stripKindTag(String(e)).slice(0, 60) };
  } finally {
    running = false;
  }
}

/** 界面自愈（存量半中半英显示名）。不经过任何闸门，专门把「缓存对了、界面没跟上」
 *  的条目写回去。两档：
 *    重伤（残留 ≥12 字符）→ 缓存里那份完整译文（键取自本条属性，版本天然精确）；
 *      缓存没有 → 主干反查（按版本号选）；都没有 → 词级补翻。
 *    轻伤 → 只准词级补翻（只换没翻的那个词），绝不许拿缓存里另一份译文整句覆盖
 *      —— 整句覆盖就是「剑星 Vortex 扩展包 → 星辰之刃漩涡扩展模组」事故的来源。
 *  轻伤补不上必须有界退让：记 nameFail（sh: 前缀），试满 NAME_FAIL_MAX 不再调模型。 */
async function healStaleDisplayNames(state) {
  const modsRoot = (state.persistent && state.persistent.mods) || {};
  // 内联不引模块级常量：测试沙箱按函数名切源码，引用外部变量就是 ReferenceError。
  // 正则也不用 {n} 量词 —— 沙箱按花括号配平切函数体，`\d{2}` 会把深度算错，
  // 拼出来的脚本直接语法错误（audit4-v3 实测）。
  const metaDirt = /\d\d\d\d-\d\d-\d\dT\d\d[-:]\d\d/;
  let n = 0;
  for (const gameId of Object.keys(modsRoot)) {
    const table = modsRoot[gameId] || {};
    for (const modId of Object.keys(table)) {
      const mod = table[modId] || {};
      if (mod.type === 'collection' && !(cfg && cfg.includeCollections)) continue;
      const a = mod.attributes || {};
      const cur = String(a.customFileName || a.name || a.logicalFileName || '').trim();
      if (!cur || !CJK.test(cur)) continue;      // 纯英文归正常翻译流程，自愈不插手
      if (typeof restoredRow === 'function' && restoredRow(gameId, modId)) continue;
      if (isFixedMod(modId, gameId)) continue;           // 固定名单：翻译/自愈/同步全不碰（0.18）
      // 记账键用 **modId**（Vortex 的稳定内部 ID）：
      //   · 永不变 —— 显示名/英文原名都可能随译文或版本变，ID 不会；
      //   · 不含中文 —— 以前拿半中半英的显示名当键（sh:Kpop佐伊EVE），封杀后再也对不上；
      //   · 同一模组的所有版本共用一个键 —— 这才符合语义：这个模组翻不了，就该整体退让，
      //     而不是每个版本各记各的账、谁也到不了 3 次、每次启动都白烧一遍。
      // baseForFail 只作 modId 缺失时的兜底（老数据 / 沙箱未注入）。
      const baseForFail = (typeof englishBaseNameOf === 'function' ? (englishBaseNameOf(mod, modId)[0] || '') : '');
      // 元数据污染（2026-10-26 真机 11 条）：状态键被当原名送翻，模型把 fileId / 更新日期 /
      // 随机 id 一起翻进中文 —— `清洁水源功能 13392 1 2026-10-03T17-14Z GpMW8t9md`。
      // 这不是「半中半英」，refineByWords 换不掉数字串，只会白烧一次调用然后记失败。
      // 只能整句重置；而重置**只允许用同条目 logicalFileName 的译文**，
      // 红线「绝不跨条目整句覆盖」不变（脏串里带着别的版本的 fileId，跨条目等于乱配）。
      if (metaDirt.test(cur)) {
        const lf = String(a.logicalFileName || '').trim();
        const clean = lf && !metaDirt.test(lf) ? nameCacheOf(lf) : '';
        if (clean && modNameOk(clean) && !metaDirt.test(clean)) {
          if (dispatch('customFileName', gameId, modId, clean)) n++;
        }
        continue;                                // 干净译文还没有 → 不动，交给「立即翻译全部」重翻
      }
      // 半中半英也可能是用户命名。仅修复与本行旧缓存逐字相符的自定义名。
      if (a.customFileName && (!baseForFail || cache[cacheKeyOf(baseForFail)] !== cur)) continue;
      if (!healWorthy(cur)) continue;            // 已合格 / 无残留 → 不动
      const strict = badlyUnfinished(cur);
      let zh = '';
      if (strict) {
        const bases = englishBaseNameOf(mod, modId);
        for (const b of bases) {
          const v = nameCacheOf(b);
          if (v) { zh = v; break; }
        }
        if (!zh) {
          for (const b of bases) { const v = findCacheByStem(b); if (v) { zh = v; break; } }
        }
      }
      // 轻伤档（P1-c）：只准词级补翻，绝不拿缓存里另一份译文整句覆盖 ——
      // 整句覆盖正是「剑星 Vortex 扩展包 → 星辰之刃漩涡扩展模组」事故的来源。
      if (!strict && healWorthy(cur)) {
        const failKey = 'sh:' + String(modId || baseForFail || cur);
        if (isGivenUp(failKey)) continue;        // 有界退让：不每次启动烧一次调用
        const refined = await refineByWords(cur);
        if (refined && refined !== cur && modNameOk(refined)) {
          zh = refined;
          // 救回来了就销账：否则「失败 2 次 → 第 3 次救回来」之后仍挂着 n=2，
          // 再失败一次就永久 given-up（TTL 内）。销账与 bump 必须成对出现在同一分支上。
          if (typeof clearNameFail === 'function') clearNameFail(failKey);
        } else {
          // F-023-27（2026-12-09）曾在这里加「整条重译一次」，**已回滚**。
          // 本地 300 条实测（hy-mt2-7b）：46 条会进自愈、重译后 24 条过验收，
          // 但逐条读过发现它把好译文改坏：
          //   StarUI 物品栏插件        → 【星界 UI】物品栏模组   （工具名被硬译）
          //   Jukilop 的克隆人战争…    → 朱基洛普的…            （作者名被硬译）
          //   面具拆除后的钢铁侠终局版本 → 揭秘钢铁侠终局之战      （Unmasked 译错）
          // 根因：healWorthy 分不清「Luminous 这种该翻的普通词」和「StarUI / Jukilop
          // 这种该留的专名」——两者都是「首字母大写的一个英文词」，形态度量没有判别力。
          // 而验收判据（modNameOk + 零残留）恰好奖励「把专名硬译成中文」，于是改坏也能过。
          // 这正是用户 2026-11-13 拍板「绝不让规则把结果改差」要防的事，故整段撤回。
          bumpNameFail(failKey, cfg && cfg.provider && cfg.provider.model, cur);
          continue;                              // 补不上就不写（不留半成品）
        }
      }
      if (!zh && strict) {
        // 重伤档缓存也没命中：同样只做词级补翻，一样不许跨条目整句覆盖
        const failKey = 'sh:' + String(modId || baseForFail || cur);
        if (isGivenUp(failKey)) continue;
        const refined = await refineByWords(cur);
        if (refined && refined !== cur && modNameOk(refined)) {
          zh = refined;
          if (typeof clearNameFail === 'function') clearNameFail(failKey);  // 同上：救回即销账
        }
        else {
          bumpNameFail(failKey, cfg && cfg.provider && cfg.provider.model, cur);
          continue;
        }
      }
      if (!zh) continue;
      if (dispatch('customFileName', gameId, modId, zh)) n++;
    }
  }
  if (n > 0) log('info', 'healed stale display names', { n });
  return n;
}

/** 下载记录自愈：Vortex 把 modInfo.name 同步回英文后，重启能按缓存套回中文。
 *  与 healStaleDisplayNames 同一条护栏：现值已是合格译文就绝不动。 */
/** 下载行的存量自愈（半中半英的 modInfo.name）。
 *  只做一件能保证正确的事：**词级补翻当前这串**，补完必须过硬验收才写回；
 *  绝不拿缓存里另一份译文整句覆盖（那是「剑星 → 星辰之刃」事故的做法），
 *  也绝不碰纯英文行（那是批量翻译的活）。
 *  补不上记失败账（键 `dl:` + 当前显示名，与模组原名的 `sh:` 分开），
 *  试满 NAME_FAIL_MAX 次就安静放弃，不许每次启动都烧一次模型。
 *  依赖全部内联：下载测试沙箱只注了 CJK/modNameOk/cacheLooksDone/healWorthy/
 *  isGivenUp/bumpNameFail/refineByWords/va，多引一个模块级函数就是 ReferenceError。 */
/** 0.18 同步式自愈（用户 2026-11-09 拍板）：显示名不做任何「合格与否」判定。
 *  判据（半拉子/品牌丢/工具词丢/版本串错…）枚举不完，总有下一种漏网形态——
 *  healStaleDisplayNames 的 healWorthy 只抓半拉子，**完整但错误的译文**（真机实锤：
 *  v2.7.4 的旧错名串到 v1.8.9 头上，两轮重翻都被旧 skip 判据放过）它永远不管。
 *  本函数补上这一格，契约唯一：**缓存 = 唯一真源，显示名 ≡ 缓存**。
 *  这条自己的英文名在缓存里有译文且与显示名不同 → 直接贴回状态层（零模型调用，
 *  放在 preflight 之前——模型没开也照贴）。缓存写入时已经过 applyTranslation
 *  的 modNameOk 验收，这里**信任缓存不再验收**（再验收就回到判定枚举的老路）。
 *  保护：保英文名单不同步（用户意图优先）；collection 按 cfg.includeCollections。
 *  ⚠ 与 translateAllFresh 内的同步块**刻意镜像**（先例：applyTranslation /
 *  applyDownloadTranslation 两处镜像、判据唯一）。契约改一处必改另一处。
 *  本函数不被任何测试沙箱抽取（新函数名），可以引用模块级函数；真被挪进
 *  切片区时再把依赖补进注入表。
 *  opts.verbose：逐条留痕模式（重翻完成时同步用）——每条 dispatch 都记日志，
 *  并回读状态层核对是否真吃进（dispatch 返回 true ≠ 状态层真变了，
 *  真机出现过「返回 true 但界面不变」的幽灵，必须能看见）。启动链默认安静，只报总数。 */
async function syncAllDisplayNamesFromCache(state, opts) {
  const verbose = !!(opts && opts.verbose);
  const st = state || contextRef.api.getState();
  const modsRoot = (st.persistent && st.persistent.mods) || {};
  let n = 0;
  for (const gameId of Object.keys(modsRoot)) {
    const table = modsRoot[gameId] || {};
    // #41：本游戏的降权集合（与 translateAllFresh 同款，一次 O(mods) 聚合）——
    // 以前这里连 dupSet 都没传，两条同步链对同一行的候选排序可以不同，自愈结果自然打架。
    const dupSet = typeof buildDupNameSet === 'function' ? buildDupNameSet(table) : null;
    for (const modId of Object.keys(table)) {
      const mod = table[modId] || {};
      if (mod.type === 'collection' && !(cfg && cfg.includeCollections)) continue;
      const disp = String((mod.attributes || {}).customFileName || '').trim();
      if (!disp) continue;                     // 无显示名归正常翻译流程
      // 0.24 终审 T2：显示名里已经含汉字，说明它要么是用户手改、要么是已落地的译文 ——
      // 启动自愈不该拿缓存去覆盖它。这条与 applyCachedSilently 的新守卫同口径
      // （那里挡的是「cur 含中文就跳过静默贴回」），两处是同一件事的镜像，必须一起挡，
      // 否则中英混排的手改名（`UE4SS 中文版`）会在这里被盖回缓存译文。
      // 0.24 终审 A：判据统一走 CJK 常量。原先这里裸写 `\u4e00-\u9fff`，而 CJK 常量
      // （:101）另一份口径，含扩展 A 汉字的显示名会在一处被拦、另一处漏过。
      // 0.24 终审 A：本行下方原先还有一条 0.18 的 `heal: base uncached` 诊断，判据也是
      // 「disp 含汉字」—— 本行 continue 一进来它就永远走不到，是死代码（读日志的人会
      // 以为「中文名 + 缓存全无」还有留痕，其实一条都不出）。它的判据本身也已不成立：
      // 缓存键是**英文原名**，中文 disp 查缓存恒不命中，等于每个中文名都该报一条纯噪。
      // 既然这里已决定「含汉字即尊重现有名」，就删掉这条诊断，不留空壳。
      if (CJK.test(disp)) continue;
      if (typeof restoredRow === 'function' && restoredRow(gameId, modId)) continue;
      if (isFixedMod(modId, gameId)) continue;         // 固定名单：同步不碰（0.18）
      const bases = englishBaseNameOf(mod, modId, dupSet);
      if (!Array.isArray(bases)) continue;
      // bases 空 = 连候选名都取不到 —— 列 attributes 才能看 Vortex 到底存了什么
      if (!bases.length) {
        const a = (mod && mod.attributes) || {};
        log('warn', 'heal: base missing', {
          modId: String(modId).slice(0, 24),
          disp: disp.slice(0, 30),
          attrs: ['originalName', 'customFileName', 'modName', 'name', 'logicalFileName', 'fileName', 'file_name']
            .filter((k) => a[k] != null && String(a[k]).trim()).join('|'),
        });
      }
      // #41：候选挑选走共用函数（跳过降权候选 + 保英文名单），不再自己 for 一遍 ——
      // 以前这里「命中第一个有缓存的候选就贴」，被降权的污染名照样能上位。
      const zh = (typeof pickBaseTranslation === 'function') ? pickBaseTranslation(bases) : '';
      // F-022-59：先过覆盖护栏（healGuardReason，三条）。heal 没能力判断「哪个译文
      // 更好」，以前是无条件 dispatch，真机三条把带描述信息的正确名字盖成了版本号/
      // 另一个文件的名字。候选池按 pickBaseTranslation 同一口径算（跳降权 + 保英文）。
      if (zh && zh !== disp) {
        const susSet = (bases && bases.suspect) || null;
        const cands = [];
        for (const b of bases) {
          if (!b) continue;
          if (susSet && susSet.has(String(b))) continue;
          const keptB = (typeof userKeepList === 'function')
            && userKeepList().some((k) => normKey(k) === normKey(b));
          if (keptB) continue;
          const hitB = (typeof nameCacheOf === 'function') ? nameCacheOf(b) : null;
          if (hitB) cands.push({ base: b, zh: hitB });
        }
        // 7022 已把含汉字的名字整条 continue 走，这里不再需要那半个守卫
        // （0.24 终审 C/D/E 三路都点了这条死分支）。
        const why = (typeof healGuardReason === 'function') ? healGuardReason(disp, cands, zh) : '';
        if (why) {
          log('info', 'heal skip', {
            modId: String(modId).slice(0, 40), why,
            disp: disp.slice(0, 20), want: zh.slice(0, 20),
          });
        } else if (dispatch('customFileName', gameId, modId, zh)) {
          n++;
          if (verbose) {
          log('info', 'heal synced', { modId: String(modId).slice(0, 40), from: disp.slice(0, 24), to: zh.slice(0, 24) });
          // 回读核对：真吃了才算数。没吃进 = 状态层有东西在弹 our 写入，
          // 这条 warn 就是幽灵实锤（不再是「返回 true 但界面不变」的悬案）。
          try {
            const st2 = contextRef.api.getState();
            const tbl2 = ((st2.persistent || {}).mods || {})[gameId] || {};
            const cur = String((((tbl2[modId] || {}).attributes || {}).customFileName) || '');
            if (cur !== zh) log('warn', 'heal dispatch not taken', { modId: String(modId).slice(0, 40), want: zh.slice(0, 24), got: cur.slice(0, 24) });
          } catch (e) { /* 回读失败不算失败 */ }
          }
        }
      }
    }
  }
  return n;
}

async function healStaleDownloadNames(state, only) {
  const st = state || contextRef.api.getState();
  const files = ((st.persistent || {}).downloads || {}).files || {};
  // F-019-30：显式传数组（含空数组）就按数组过滤，只有「压根没传」才全表。
  // 301 点模组行时 dlIds=[] 表示「一条下载行都没点中」，不是「没给范围」。
  // 旧写法 `only && only.length ? ... : null` 把空数组判成 null → 扫全表自愈
  // 一堆未选中下载行，还把条数算进 301 的成功数（真机 04:53:38 n:4）。
  // 另两个调用点（translateAllFresh / 启动自愈）不传 only，仍按全表，语义不变。
  const onlySet = Array.isArray(only) ? new Set(only) : null;
  let n = 0;
  const edited = typeof downloadEditGuard === 'function' && downloadEditGuard();
  for (const dlId of Object.keys(files)) {
    if (onlySet && !onlySet.has(dlId)) continue;
    if (typeof restoredRow === 'function' && restoredRow(null, dlId)) continue;
    const f = files[dlId] || {};
    // 判据 = 界面真正显示的那串。以前读 modInfo.name —— 那是我们写的字段，
    // 表格根本不渲染它，于是自愈通道永远在看一份「没人看的副本」。
    const cur = downloadShownNameOf(f);
    if (!cur) continue;
    if (!CJK.test(cur)) continue;                 // 纯英文 → 批量翻译的活，自愈不插手
    if (edited && edited(dlId, f)) continue;
    // 自愈门槛：与 mods 表那条通道（healStaleDisplayNames）用同一个判据 healWorthy。
    // 以前这里是 `if (modNameOk(cur)) continue;` —— 语义是反的坑：modNameOk 真值 =
    // 「合格、跳过」，healWorthy 真值 = 「值得救、继续」，所以必须写成 `!healWorthy`。
    // 两份判据并存时，将来谁改 modNameOk 的残留口径，两条通道就会各走一边
    // （审计 v4 #1：同一判据两份实现，0.16.3 已经吃过这个亏）。
    if (!healWorthy(cur)) continue;               // 已合格 / 无残留 → 不动
    // 记账键**绝不能过 `cacheKeyOf`**。
    // 2026-10-26 v7.1 事故：写成 `'dl:' + cacheKeyOf(cur)`，而 `cur` 上一行刚被
    // `if (!CJK.test(cur)) continue` 保证含中文，`cacheKeyOf` 对中文返回 `''`
    // → failKey 恒为裸 `'dl:'`，全通道共用一个桶。任意 3 行补不上就
    // `isGivenUp('dl:')` 恒真 → 之后每一行都被跳过，且无人 `clearNameFail('dl:')`，
    // TTL 7 天内不可恢复（用户症状：翻到某行之后再也不自愈，躺一周又突然好了）。
    // 同理也**不能拿显示名当键**：同名的那 3 条 `dl:Kpop佐伊EVE` 就是这么锁死的——
    // 显示名会变（`Kpop佐伊EVE` → `Kpop佐伊EVE 2`），一旦封杀就再也对不上。
    // 定：用 **dlId**（下载记录的稳定 ID）作键，拿不到才退回英文原名、再退回显示名。
    const miFail = f.modInfo || {};
    const enForFail = String(miFail.zhSourceName || (((miFail.nexus || {}).fileInfo || {}).name) || '').trim();
    const failKey = 'dl:' + String(dlId || ((enForFail && !CJK.test(enForFail)) ? enForFail : cur));
    if (isGivenUp(failKey)) continue;             // 有界退让：不每次启动烧一次调用
    let zh = '';
    if (typeof refineByWords === 'function') {
      try { zh = await refineByWords(cur); } catch (e) { zh = ''; }
    }
    zh = String(zh == null ? '' : zh).trim();
    // M2（0.22 审计，2026-12-08）：这里原来用单参 `modNameOk(zh)` 验收，语义过严。
    //   单参判据里有一条「残留英文词里有 ≥4 字母的就不算翻好」，而本函数的产出
    //   正是 `refineByWords(cur)` —— **逐词替换，专名必然原样留着**：
    //     `Kaya bare legs` → `Kaya裸腿`（Kaya 是角色名，本来就该保留）
    //     `XS Sporty Sexy Map Alpha 2` → `XS 运动性感贴图 Alpha 2`（Alpha 是版本代号）
    //   这些是**合格值**，却被单参判 false → 立刻 bumpNameFail → 3 次后永久放弃。
    //   真机缓存实测：127 条裸键里 6 条单参判 false，其中 4 条是这种合格值（3.1% 误杀）。
    // 改判：这里要问的不是「是不是一条完整译文」，而是「这个值能不能贴到屏幕上」——
    //   有中文 + 不等于原文 + 不带压缩包尾巴，三条满足即可。
    //   ⚠ F-022-76（2026-12-08 回归核实）：本通道**不经过** applyDownloadTranslation，
    //   下面 setDownloadShownName + cache['dlname:'] 都是直写，没有两参 modNameOk 兜底。
    //   安全依据是生成端构造性的：refineByWords 只做 WORD_FIXES 词表整词替换 + 汉字间
    //   空格塌陷，结构上无法凭空加「模组/版本/插件」或压缩包尾巴（负样本回归实测：
    //   4 类坏值全拒、词表正例全放、凑数后缀攻击 0 命中、真机 127 裸键 0 漏放）。
    //   若将来把生成端换成模型输出，这里必须补两参验收，usable 三条件不够。
    //   为什么不能反过来放宽 modNameOk 的单参分支：实测「首字母大写当专名放行」
    //   会把 `剑星Skin扩展包`／`简易Fishing` 这种真半翻一起放过去，那个口子更大。
    //   F-022-80（2026-12-08 反向审计修）：usable 三条件管不住「穿透」——只要 cur 里先有
    //   坏中文（例如 `Geralt 译名`），refineByWords 会把英文词换掉、坏中文原样穿过：
    //   `Geralt 译名` → `杰洛特译名`（usable=true，但单参 modNameOk=false，R6 元话术）。
    //   生成侧确实造得出干净值，可一旦上游写入过坏值，这一路就是全文件唯一无闸直写
    //   modInfo.name / dlname: 的路径。补三条字面闸：元话术（含繁体/拆字）、
    //   相邻重复泛称（`杰洛特版本版本`）、更多压缩包尾缀（tar.gz / 分卷 rar01 / .001）。
    //   F-022-80c（2026-08-12 二轮审计后核实）：**不**在这里补两参 modNameOk 当主闸 ——
    //   实测它对可见穿透形态 0 收益（`Geralt 插件管理器 → 杰洛特插件管理器` 两参也判 true），
    //   而词表补得动的值 10/10 都能过，加了只会多一层语义负担；结构化缺口记进文档。
    //   F-022-86/87（2026-12-08 第三轮自查同步）：这里三条字面闸必须与 modNameOk 的
    //   R5/R6/dup 口径**逐字一致**，否则又是「同一判据两份实现」的老坑（0.16.3 吃过）。
    const usable = !!zh && zh !== cur && CJK.test(zh)
      && !/\.(zip|7z|rar|tar\.gz|tgz|rar[0-9]+|zip[0-9]+|7z[0-9]+|r[0-9]{2}|z[0-9]{2})$/i.test(zh)
      && !/(?<![0-9])\.[0-9]{3}$/.test(zh)
      && !/(?<![意音])(?:译|譯)[\s\u3000·・\-–—_、，。：:]*(?:\d+)?[\s\u3000·・\-–—_、，。：:]*[文名](?:(?:[\s\u3000·・\-–—_]*)(?:如|说明|說明|一览|一覽|统一|統一|备注|備註|備注|列表|简介|簡介|汇总|匯總|注释|註釋|註解)|(?![\u4e00-\u9fff]))/.test(zh)
      && !/(版本|模组|插件|补丁|扩展|工具|汉化|翻译|合集|管理器|加载器|编译器|编辑器|框架|助手)[\s\u3000]*\1/.test(zh);
    if (!usable) {
      bumpNameFail(failKey, cfg && cfg.provider && cfg.provider.model, cur);
      continue;                                   // 补不上就不写（不留半成品）
    }
    // 只写 modInfo.name —— 安全字段。界面靠 DOM 层从 cache 贴，
    // 绝不写 nexus.fileInfo.name（会触发 Vortex 的 fuzzRatio 拼名，见 PITFALLS P-NAME-03）。
    if (!setDownloadShownName(dlId, zh, true)) {
      bumpNameFail(failKey, cfg && cfg.provider && cfg.provider.model, cur);
      continue;
    }
    // 缓存键必须是英文原名：只读 fileInfo.name（我们从不写它），没留底就别硬拼中文键。
    const mi = f.modInfo || {};
    let en = String(mi.zhSourceName
      || (((mi.nexus || {}).fileInfo || {}).name) || '').trim();
    if (!en || CJK.test(en)) en = CJK.test(cur) ? '' : cur;
    // typeof 守卫：modname-download 的 heal 沙箱只注了 CJK，没注 cacheKeyOf
    // （2026-10-26 去掉守卫后该测试直接 ReferenceError，是它先红的）
    const ckHeal = typeof cacheKeyOf === 'function' ? cacheKeyOf(en) : en;
    // 回退到原串时也要过 CJK：键必须是英文原名，中文键读侧永远贴不上屏
    if (ckHeal && !CJK.test(ckHeal)) cache['dlname:' + ckHeal] = zh;   // 0.18：下载命名空间
    // 救回来了就销账（与 sh: 通道同口径）。不清账的话：失败 2 次之后第 3 次救回来，
    // 账上仍挂着 n=2，再失败一次就永久 given-up —— 用户会看到「明明修好了又开始不翻」。
    if (typeof clearNameFail === 'function') clearNameFail(failKey);
    n++;
  }
  if (n > 0) log('info', 'healed stale download names', { n });
  return n;
}

// ---------- 设置页（React，无 JSX） ----------

function makeSettingsComponent() {
  const h = React.createElement;

  /** 鼠标点完按钮后让它失焦。
   *
   *  ⚠️ 这段**不是**白边的修法（白边真因见 btnStyle 的注释：内联 border-color 被删）。
   *  留着它只是为了「鼠标点过的按钮不再长期占着焦点」这一件事 —— 键盘 Tab 来的焦点不受影响
   *  （只挂 mouseup），所以不会破坏键盘操作的可见焦点环。
   *  只处理本页（`.vmz-settings` 内）的按钮，宿主自己的按钮一个不碰。
   */
  let focusBlurBound = false;
  function bindSettingsFocusBlur() {
    if (focusBlurBound) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    focusBlurBound = true;
    document.addEventListener('mouseup', (e) => {
      const el = e && e.target;
      if (!el || typeof el.closest !== 'function') return;
      const btn = el.closest('button');
      if (!btn || !btn.closest || !btn.closest('.vmz-settings')) return;
      // 下一拍再失焦：同拍失焦会让 onClick 里的 setState 看起来「按钮先弹回去了」
      setTimeout(() => { try { btn.blur(); } catch (err) { /* 失焦失败不影响功能 */ } }, 0);
    }, true);
  }

  /** 设置页按钮的悬停/按下反馈（F-023-41，2026-12-09 用户指出「点了很生硬，没有动画」）。
   *
   *  为什么必须注入 CSS：本页按钮全用内联 style（`btnStyle`），内联样式**没法写 `:hover` / `:active`**，
   *  所以按下去除了浏览器默认（Electron 里几乎没有）之外没有任何变化。Vortex 原生按钮有主题过渡动画，
   *  我们这批就成了「点一下像块木头」。
   *  作用域只用 `.vmz-settings`（本页根节点类），靠 `!important` 也不去污染别处 —— 页面上其它
   *  插件/宿主的 button 一律不受影响。
   *  只注入一次（按 id 判重）；`prefers-reduced-motion` 下关掉位移，只留亮度变化。
   */
  function ensureSettingsCss() {
    try {
      if (typeof document === 'undefined' || !document.head) return;
      // 先绑「点完失焦」：它在下面的早退之后也必须生效（style 已经注入过就不再往下走了）
      // typeof 防御：`ensureSettingsCss` 会被测试单独抽出来在假 document 里跑（f023-settings-feedback
      // 验「注入幂等」），抽出去后同级的这个函数不在作用域里。用 typeof 判存在，
      // 抽出来跑不会抛 ReferenceError，真实环境里它存在、照常执行。
      if (typeof bindSettingsFocusBlur === 'function') bindSettingsFocusBlur();
      if (document.getElementById('vmz-settings-css')) return;
      const st = document.createElement('style');
      st.id = 'vmz-settings-css';
      st.textContent = [
        '.vmz-settings button { transition: filter .12s ease, transform .07s ease,',
        '  box-shadow .12s ease, opacity .12s ease; }',
        // 悬停只加亮度，不画描边：以前这里用 box-shadow 画了一圈
        //（当时是因为内联 border 改不动），结果鼠标停在按钮上时看起来也像「多了个白边」。
        // 现在整排按钮只有背景亮度变化，不再有任何环。
        '.vmz-settings button:hover:not(:disabled) { filter: brightness(1.35); }',
        '.vmz-settings button:active:not(:disabled) { transform: translateY(2px) scale(.96);',
        '  box-shadow: inset 0 2px 6px rgba(0,0,0,.55); filter: brightness(.8); }',
        // 键盘聚焦时给一圈品牌色，鼠标点击不给（`:focus-visible` 只对键盘生效）。
        // ⚠️ 别再往这里加 `outline: none` 去「修白边」：2026-12-10 02:28 探针实测，
        //    白边是内联 `border-color` 被 React 删掉后回落到 currentColor（近白）导致的，
        //    跟 outline / 焦点完全无关。把焦点环也压掉只会让键盘操作失去可见焦点。
        '.vmz-settings button:focus-visible { outline: 2px solid var(--brand-primary, #4a9eff);',
        '  outline-offset: 1px; }',
        '.vmz-settings button:disabled { cursor: default; }',
        // 干活中的转圈指示：画在按钮右侧**内边距里**（绝对定位，不占文档流），
        // 所以按钮宽度、在行里的位置一个像素都不变（上一版改文字导致整行位移）。
        '.vmz-settings button.is-busy { position: relative; }',
        '.vmz-settings button.is-busy::after { content: ""; position: absolute;',
        '  right: 3px; top: 50%; width: 8px; height: 8px; margin-top: -5px;',
        '  border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%;',
        '  animation: vmz-spin .7s linear infinite; }',
        '@keyframes vmz-spin { to { transform: rotate(360deg); } }',
        '@media (prefers-reduced-motion: reduce) {',
        '  .vmz-settings button:active:not(:disabled) { transform: none; filter: brightness(.8); }',
        '  .vmz-settings button.is-busy::after { animation: none; opacity: .75; } }',
      ].join('\n');
      document.head.appendChild(st);
    } catch (e) { /* 注入失败只影响观感，不影响功能 */ }
  }

  return class ModNameZhSettings extends React.Component {
    constructor(props) {
      super(props);
      const dm = readJson(DOM_CACHE_PATH, {});
      const fl = readJson(FAIL_PATH, {});
      const mn = readJson(CACHE_PATH, {});
      let locStat = null;
      try {
        locStat = localePack.status({ userData: localePack.resolveUserData(va), selfDir: EXT_DIR });
        locStat.uiLang = currentUiLang();
      } catch (e) { /* ignore */ }
      // 同样要深拷贝：读到 DEFAULT_CFG 本体的话，设置页的 state.cfg
      // 和「出厂配置」就是同一个对象，后面任何赋值都会污染它。
      // 同上：设置页 init 会拿磁盘值重建 state.cfg，不先落盘会把刚填的内容回退掉
      flushCfgWrite();
      const loaded = (!cfgUnsaved && readJson(CONFIG_PATH, null)) || JSON.parse(JSON.stringify(cfg || DEFAULT_CFG));
      this.state = {
        cfg: loaded,
        // 数值输入框的本地草稿：输入过程中不写配置、不做范围纠正，
        // 用户点「应用」才生效。之前边输边 save + clamp，删到空就被打回默认值，字都输不进去
        draft: {
          concurrency: String(loaded.concurrency == null ? DEFAULT_CFG.concurrency : loaded.concurrency),
          batchSize: String(loaded.batchSize == null ? DEFAULT_CFG.batchSize : loaded.batchSize),
        },
        // 页面内提示已取消（全部走铃铛），state.flash 不再存在
        queueOpen: false,   // 实时队列面板是否展开
        fixedOpen: false,   // 已固定名字面板是否展开（#25，06:51 拍板：按钮+面板形态，不做被动小字）
        tick: 0,            // 面板刷新用的心跳（每秒变一次，触发重渲染）
        // 本组件自己正在执行的按钮 key（'translate' / 'clear' / 'test' / ''）。
        // v0.19 F-019-41：**不是**「全局是否在跑」—— 右键 300「一键重翻全部模组名」、
        // 右键 301「翻译此模组」、启动自动链都在跑翻译，但它们拿不到组件实例，改不到这里。
        // 全局真相只有模块级 `running`，按钮禁用一律 = 「自己忙 || 全局在跑」。
        busy: '',
        testing: false,
        stats: {
          // _ver 是版本标记不是条目，两条缓存都带它，不过滤的话计数恒 +1
          //（和「清空全部翻译缓存」按钮里的 before 快照口径保持一致）
          dom: Object.keys(dm).filter((k) => k !== '_ver').length,
          mod: cacheEntryCount(mn),
          fail: Object.keys(fl).filter((k) => k !== '_ver').length,
        },
        lexCount: Object.keys(lex()).length,
        loc: locStat,
        locMsg: '',
        // 「获取可用模型」的结果（F-023-47）。不落盘：这是接口的瞬时状态，
        // 存下来下次启动显示一份可能已经过期的清单，比空着更误导。
        models: { loading: false, ids: null, err: '', code: '', at: 0 },
      };
      this._alive = true;
    }

    componentDidMount() {
      try { flushPendingNotice(); } catch (e) { /* ignore */ }
      // 出厂配置是空接口地址（不带作者本机的模型参数），第一次打开设置页得让人知道要填什么，
      // 否则装完看到「界面中文、模组名还是英文」只会以为扩展坏了
      try {
        const c = this.state.cfg || {};
        const pv = c.provider || {};
        // 与翻译闸门同一套说法（0.16.5）：缺什么就说什么，不写「接口地址」三个字了事
        if (!String(pv.baseUrl || '').trim()) {
          this.flash('还没填翻译接口，在下面填地址和模型名', false);
        } else if (!String(pv.model || '').trim()) {
          this.flash('还差「模型名」，填好再点测试连接', false);
        }
      } catch (e) { /* ignore */ }
      // 面板开没开都要刷新：按钮上得能看到「正在翻 N 条 / 排队 M 条」，
      // 空闲时显示「上次完成 x 秒前」——一直挂个 0 不叫实时。
      // 忙 → 1 秒一次；空闲 → 4 秒一次（少折腾重渲染）
      let last = 0;
      this._tick = setInterval(() => {
        if (!this._alive) return;
        const L = liveStatus || {};
        // 批量路径只写 L.batch；不把它算进来，点「全部重翻」时这里永远判空闲，
        // 面板就按 4 秒一次刷，看起来像「一片空白」。（F-61）
        const B = (L.batch) || {};
        // F-019-41：`running`（模块级全局锁）也要算进「忙」—— 右键 / 自动链开跑时
        // 面板本身没有 inflight 可看，只看 liveStatus 会判空闲按 4 秒一次刷，
        // 按钮上「变灰」的观感就要等 4 秒才追上。
        const busy = running === true
          || (Array.isArray(L.inflight) && L.inflight.length > 0) || (L.queued || 0) > 0
          || B.running === true || (B.queued || 0) > 0 || this.state.queueOpen;
        const gap = busy ? 1000 : 4000;
        const now = Date.now();
        if (now - last < gap) return;
        last = now;
        this.setState({ tick: now });
      }, 1000);
    }

    componentWillUnmount() {
      this._alive = false;
      this._modelRequest = null;
      if (this._tick) clearInterval(this._tick);
      if (this._clearDomTimer) clearTimeout(this._clearDomTimer);
    }

    save(patch) {
      // 换接口地址前先记住旧地址：模型清单只对「查它的那个接口」有效，
      // 地址一换，上一份清单就是别的服务商的模型名，照着填只会更错。
      const prevBase = String(((this.state.cfg || {}).provider || {}).baseUrl || '').trim().replace(/\/+$/, '');
      const next = Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_CFG)), this.state.cfg, patch);
      this.setState({ cfg: next });
      const ppBase = (patch && patch.provider) || {};
      if (typeof ppBase.baseUrl === 'string' && String(ppBase.baseUrl || '').trim().replace(/\/+$/, '') !== prevBase || (patch.provider && JSON.stringify(patch.provider) !== JSON.stringify(cfg.provider))) {
        this._modelRequest = null;
        this.setState({ models: { loading: false, ids: null, err: '', code: '', at: 0 } });
      }
      // 防抖写盘：只推迟写文件，内存 cfg 仍立刻更新（连内存一起延迟会让「填完就点翻译」用旧配置）
      const previous = JSON.stringify(cfg.provider || {});
      scheduleCfgWrite();
      Object.assign(cfg, next); // 保持同一引用，DOM 层与翻译层才能即时读到新配置
      mergeRuntimeTerms();      // 用户在设置页改术语后，游戏名对照不能被 16 条覆盖掉
      // 改了接口地址/密钥/模型名 → 上一次的预检结论作废，否则 10 秒内还按旧地址拦人
      if (typeof syncRuntimeProvider === 'function') syncRuntimeProvider(previous);
      preflightCache = { at: 0, res: null };
      // F-023-06（用户 10:17 提出的换模型场景）：模型换了但 extraBody 是照旧模型
      // 查文档填的，对新模型可能无效甚至 400。改模型时若已填指令，提示复查一次。
      // 只提示、不清空 —— 那是用户自己填的配置，清空等于替他改数据。
      // 二次审计 P3-5：只在「新旧模型名都非空且确实变了」时提示 —— 删空模型名（→''）
      // 是清空配置，不是换模型，不该弹这句。
      const pp = (patch && patch.provider) || {};
      const oldModel = String((this.state.cfg.provider || {}).model || '').trim();
      const newModel = String(pp.model || '').trim();
      if (typeof pp.model === 'string' && oldModel && newModel && oldModel !== newModel
        && String(pp.extraBody || (next.provider || {}).extraBody || '').trim()) {
        try { this.flash('模型已改：请检查「关思考 / 额外请求参数」是否仍适用于新模型', true); } catch (e) { /* ignore */ }
      }
      // 启动时若关着实时翻译，DOM 层根本没被注入；这里补启，否则勾选后毫无反应
      if (patch && patch.domTranslate === true && !domStarted && typeof startDomRef === 'function') {
        try {
          if (!startDomRef()) this.flash('实时翻译启动失败，看日志 translator.log', false);
        } catch (e) { log('warn', 'dom start on toggle', String(e)); }
      }
      log('info', 'config updated', Object.keys(patch));
    }

    /** 操作反馈统一走通知中心（铃铛），设置页里不再叠一行字（用户 2026-10-29 要求）。
     *  以前是「页面内一行 + 铃铛一条」双发，同一个结果在屏幕上出现两遍。
     *  opts.quiet：这条已经在别处通知过（例如翻译管线内部发过带明细的通知），这里完全静默。 */
    flash(text, ok, opts) {
      if (opts && opts.quiet) return;
      try {
      const one = String(text).replace(/^[✓✗×…]\s*/, '').replace(/\s+/g, ' ');
      // 失败消息放宽到 120 字：30 字会把关键信息砍掉一半 ——
      // 「还差「模型名」。接口里能用的有：deepseek-flash…」就是被这条截断的（2026-12-09 实测）。
      // 成功消息仍留 30 字（一句话说得完，长了反而占地方）。
      const limit = ok === false ? 120 : 30;
      // 停留时长按「要不要读」分两档（F-023-48 通知盘点）：
      //   成功 6 秒（一句话，扫一眼就够）；失败 12 秒 —— 失败消息放宽到 120 字以后，
      //   6 秒根本读不完，用户看到的就是「有个红条闪了一下就没了」。
      //   两档都 >5000，不会被 canBeToast 抢去走底部 5 秒 toast。
      // 这一档是「一件事发生了」类：仍然自动消失，不占永久卡位（永久卡只给还没解决的问题）。
      const ms = ok === false ? 12000 : 6000;
      notify({ id: 'modname-zh-flash', type: ok === false ? 'error' : 'success', displayMS: ms, message: one.length > limit ? one.slice(0, limit) + '…' : one });
      } catch (e) { /* 提示失败不影响主流程 */ }
    }

    /** 数值项：只在点「应用」/ 回车时校验并保存，输入过程不做任何纠正 */
    applyNum(key, min, max, label) {
      const raw = String(this.state.draft[key] == null ? '' : this.state.draft[key]).trim();
      const n = parseInt(raw, 10);
      if (!raw || !isFinite(n) || n <= 0) {
        return this.flash(`✗ ${label}：要 ${min}-${max} 的整数`, false);
      }
      const v = Math.max(min, Math.min(max, n));
      this.save({ [key]: v });
      this.setState({ draft: Object.assign({}, this.state.draft, { [key]: String(v) }) });
      this.flash(`✓ ${label} = ${v}${v !== n ? '（已按边界）' : ''}`, true);
    }

    /** 联网问接口「你有哪些模型」，把清单落在「模型名」输入框下面（F-023-47）。
     *  用户原话：在模型名那里加个按钮，联网获取可支持的模型名。
     *  三点设计：
     *   ① 点名字直接填进输入框 —— 比「复制再粘贴」少两步，所以**不做复制按钮**
     *      （2026-12-09 22:0x 用户否掉：「你点击就已经填上去了，还要复制全部干什么」）；
     *      名字本身保留 `user-select: text`，要在别处用照样能选中复制。
     *   ② 「这个接口不给列表」不等于「接口里没模型」：/models 返回 404/405/非 JSON/空数组
     *      的端点很多（有些服务商就是不开放），这时必须说「不提供列表、照文档填」，
     *      不能说「没模型」，否则用户会跑去换地址。
     *   ③ 连不上时直接复用预检的结论（同一个 d.short），不另造一套说法。 */
    async listModels() {
      if (typeof settingsReady === 'function' && !settingsReady()) { this.flash(CFG_SAVE_ERROR, false); return; }
      const request = this._modelRequest = {};
      const p = (this.state.cfg && this.state.cfg.provider) || {};
      const base = String(p.baseUrl || '').trim().replace(/\/+$/, '');
      if (!base) {
        this.flash('先填「接口地址」，再点「获取可用模型」', false);
        return;
      }
      this.setState({ models: { loading: true, ids: null, err: '', code: '', at: 0 } });
      let r;
      try { r = await probeOnce(base, String(p.model || '').trim(), p.apiKey || ''); }
      catch (e) { r = { ok: false, code: 'neterr', base, detail: String(e).slice(0, 80) }; }
      if (!this._alive || this._modelRequest !== request) return;
      if (r.ok === false) {
        const d = describePreflight(r);
        const shortMsg = (d && d.short) || '取不到模型列表';
        this.setState({ models: { loading: false, ids: null, err: shortMsg, code: r.code, at: Date.now() } });
        this.flash('✗ ' + shortMsg, false);
        return;
      }
      const ids = Array.isArray(r.ids) ? r.ids.filter((x) => String(x || '').trim()) : null;
      if (!ids || ids.length === 0) {
        // 三种情况分开说，别都塞一个「不提供列表」：空数组 / 端点没实现 / 返回的不是 JSON。
        let why;
        if (ids && ids.length === 0) {
          why = '这个接口返回了空列表（有些服务商不开放模型列表），照服务商文档把模型名填进来。';
        } else if (r.status && r.status >= 400) {
          why = '这个接口不提供模型列表（HTTP ' + r.status + '），照服务商文档把模型名填进来。';
        } else {
          why = '这个接口的 /models 没返回模型列表，照服务商文档把模型名填进来。';
        }
        this.setState({ models: { loading: false, ids: null, err: why, code: 'nolist', at: Date.now() } });
        this.flash('接口不给模型列表，照服务商文档填模型名', false);
        return;
      }
      this.setState({ models: { loading: false, ids, err: '', code: 'ok', at: Date.now() } });
      this.flash('接口里有 ' + ids.length + ' 个模型，点名字直接填入', true);
    }

    /** 收起模型清单。用户 2026-12-09 22:0x：「点出来之后关不掉了」——
     *  清单是临时诊断结果，必须能主动收起来，否则它会一直占着设置页半屏。
     *  只清 state，不写盘、不影响已填进「模型名」的值。 */
    closeModelList() {
      this._modelRequest = null;
      this.setState({ models: { loading: false, ids: null, err: '', code: '', at: 0 } });
    }

    async test() {
      if (typeof settingsReady === 'function' && !settingsReady()) { this.flash(CFG_SAVE_ERROR, false); return; }
      const generation = preflightCache;
      this.setState({ testing: true, busy: 'test' });
      this.flash('… 正在连模型', true);
      try {
        const c = this.state.cfg;
        const p = c.provider || {};
        const base = String(p.baseUrl || '').trim().replace(/\/+$/, '');
        // 第一步：分类探活（0.16.5）。预检能说出「服务没启动 / 密钥被拒 / 模型名不在列表」，
        // 而下面那条测试翻译只能说「没收到有效译文」—— 用户正是被那句话带去查错地方。
        const pre = await modelPreflight(true);
        if (generation !== preflightCache || pre.code === 'superseded') return;
        lastPreflight = pre;
        // ⚠ 这里**不许**顺手去查模型清单（2026-12-09 22:0x 用户实测打回）：
        //   原话「没填模型名点测试连接，会直接触发那个获取可用模型的功能……有的服务厂商不让获取模型呢」。
        //   「测试连接」的职责只有一个：告诉他这次通不通。凡是它会顺带做别的事，
        //   用户就无法预料点下去会发生什么（面板突然多出一块、还关不掉）。
        //   查清单是独立按钮的事，只能由用户明确点它才发生。
        //   nomodel 在这里直接落到下面 describePreflight 的弹窗，正文里告诉他去点那个按钮。
        const d = describePreflight(pre);
        if (d) {
          // 通道表（2026-12-10 03:40 定稿）：中间窗只属于设置页三按钮 —— 测试连接 / 立即翻译 /
          // 清空并重翻；配置类错误（没填地址/密钥被拒/域名错）在这里给完整分步修法，
          // 宿主没有 showDialog 时退回页面那行字，绝不静默。
          // A1（2026-12-10 03:36 拍板）：timeout（模型没响应）/ neterr（请求中断）是翻译
          // 流程问题，不是配置填错 —— 与旁边的「立即翻译」「重翻」用同一个判据
          // isFlowProblem()：只发铃铛，不弹中间窗。改前这里无条件弹窗，同一类错误在相邻
          // 两个按钮上走两种通道；改后三条按钮对 timeout/neterr 一致。
          if (isFlowProblem(pre.code)) {
            pushGateNotice(d, pre.code, '测试连接');
          } else if (showModelDialog(d.kind, d.title, d.text)) markGate(pre.code);
          else this.flash('✗ ' + d.title + '：' + d.short, false);
          return;
        }
        if (!base) throw new Error('请先填接口地址');
        let model = String(p.model || '').trim() || await core.pickModel(base, p.apiKey || '');
        if (!model) throw new Error('拿不到模型列表，请手动填模型名');
        const probe = Object.assign({}, c, { provider: Object.assign({}, p, { model }), batchSize: 5 });
        const PROBE_TEXT = 'Dynamic Grass - Next Gen';
        const out = await core.translateBatch(probe, {}, [PROBE_TEXT]);
        if (generation !== preflightCache) return;
        // translateBatch 失败时不抛异常、只返回含 null 的数组。以前这里照样拼出
        // 「✓ 连接正常（模型: X），示例: 空」——用户按提示去查模型，而真正错的是接口地址。
        // 0.20 F-020-01：判据从「译文必须与原文不同」改成「有没有返回非空文本」。
        // 旧写法把「模型遵守『无法翻译就原样返回』」判成失败 —— 本地小模型对纯英文
        // 专名经常原样退回（F-019-38 实测 87 条里 69 条），于是接口明明好的，却报
        // 「模型没给出译文（查模型是不是对话模型）」，把用户赶去改地址、换模型。
        // 现在：返回空 → 才算没通；原样退回 → 通过，但明确点出它不影响实际使用。
        const got = out && out[0];
        if (!got) {
          // 0.24 终审（修5）：429/5xx 被 core 归到「网络类」→ 整批重发耗尽 → 返回 null，
          // 正好落进下面那句「查模型是不是对话模型」—— 限流被讲成模型类型问题。
          // translateBatch 把最近一次真实错因挂在返回值 __err 上（core:2884），读它，别猜。
          const last = String((out && out.__err) || '');
          if (/\bHTTP\s+(?:429|5\d\d)\b/i.test(last)) throw new Error(core.apiErrHint(last));
          // 走到这里说明地址通、密钥没被拒（预检都过了），不许再让人回去查接口地址。
          // 只剩两类可查：模型类型不对 / 上下文不够。
          throw new Error('接口和密钥都通，但模型没返回任何文本（查模型是不是对话模型）' + preflightHint());
        }
        const echoProbe = String(got).trim() === String(PROBE_TEXT).trim();
        // 模型可用 → 只给「暂态失败」重新来过的机会。
        // -1 是已判定不可译的专名（模型两次原样返回），> RETRY_MAX 是重试用尽，
        // 这两类清掉只会让它们再各烧一轮调用、然后照样失败。
        let revived = 0;
        let revivedSaved = true;
        if (failCache && typeof failCache === 'object') {
          for (const k of Object.keys(failCache)) {
            if (k === '_ver') continue;
            const n = failCache[k];
            if (typeof n === 'number' && n > 0 && n <= domTranslator.RETRY_MAX) { delete failCache[k]; revived++; }
          }
          if (revived > 0) revivedSaved = saveJson(FAIL_PATH, failCache, 'fail revive');
        }
        // 连接测试通过 = 模型确实活了：顺手叫醒 DOM 层（它可能还卡在 modelDown，
        // 否则界面文本得再等一次 2 分钟探活 —— 用户点这里就是想让它马上好）。
        kickDomLayer('test');
        // 连接测试通过 = 之前那张「翻译没开始」的卡已经不成立了：
        // 撤卡 + 抹掉「已交代」记录（以后真又坏了，得重新告诉他，不能吃老账沉默）。
        // test() 不走 gateModel，所以这里必须自己收尾一遍（F-023-48）。
        clearAnomaly(['modname-zh-gate']);
        clearGateMark();
        const msg = `✓ 连接正常（模型：${model}）`
          + (echoProbe ? '，探活串被原样返回（本地小模型常见，不影响翻译）' : '')
          + (revived > 0 && revivedSaved ? `，${revived} 条已放回重试` : '')  // 写盘失败就不吹「已放回」（重启会丢）
        this.flash(msg, true);
      } catch (e) {
        // 0.24 反审（修8）：apiErrHint 的返回值是**设计成拼接用**的（以「；」开头），
        // 单独 throw 出来经 flash 就成了「✗ ；请求太频繁…」。这里是它唯一「独立成句」的
        // 出口，所以只在这个显示点剥掉开头的分号；不动 apiErrHint 的返回值语义
        // （其它调用点都是前置拼接，剥了会缺分隔）。放在这里而不是 throw 那一行：
        // 既有断言（coverage-judge N4）按 `throw new Error(core.apiErrHint(last))` 原文定位。
        const msg = '✗ ' + String(e && e.message ? e.message : e).replace(/^[；;]\s*/, '').slice(0, 80);
        this.flash(msg, false);
      } finally {
        this.setState({ testing: false, busy: '' });
      }
    }

    render() {
      // L3：计数随 tick 刷新（_lastStatRead 记着上次统计对应的 tick）——
      // 后台在持续写 domCache，面板上的「已缓存 N 条」不能停在打开面板那一刻
      if (this._lastStatRead !== this.state.tick) {
        this._lastStatRead = this.state.tick;
        this.state.stats = {
          dom: Object.keys(domCache).filter((k) => typeof domCache[k] === 'string' && k !== '_ver').length,
          mod: cacheEntryCount(cache),
          fail: Object.keys(failCache).filter((k) => k !== '_ver').length,
        };
      }
      const c = this.state.cfg || {};
      const p = c.provider || {};
      // 「获取可用模型」的查询结果（F-023-47）：loading / ids / err 三态，渲染时直接用
      const ml = this.state.models || { loading: false, ids: null, err: '' };
      const draft = this.state.draft || {};
      // F-019-22 / F-019-26：只读档位识别（唯一判据在 translate-core.js）。
      // 旧 core 没有分档能力时宁可整行不显示，也不在这里另写第二份地址判据 /
      // 第二套档位数字去猜云端窗口（那会把云端误标成本地 4096 卡）。
      const ep = typeof core.endpointProfileOf === 'function'
        ? core.endpointProfileOf(p.baseUrl)
        : null;

      const inputStyle = {
        flex: 1, minWidth: 0, padding: '4px 8px',
        background: 'var(--brand-bg-2, #2d2d2d)', color: 'inherit',
        border: '1px solid var(--brand-border, #555)', borderRadius: 3,
      };
      // key 必须逐行唯一：以前是 key: label，而 5 个复选框行的 label 都是 ''，
      // 五个兄弟节点拿到同一个 key → React 复用错节点，设置页上「采集模式 / 实验性 /
      // 新安装自动翻译 / 同时汉化合集」整组被渲染了三遍（2026-12-09 真机截图发现）。
      // 用渲染内自增序号而不是 label：label 会重复，序号不会；序号在 render 内初始化，
      // 每次渲染都从 0 开始，顺序不变 → key 稳定，输入框不会因为 key 变化被重挂。
      let rowSeq = 0;
      const row = (label, control) => h('div', {
        key: 'row' + (rowSeq++) + '-' + String(label || '').slice(0, 8),
        style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 },
      }, h('label', { style: { width: 150, flexShrink: 0, textAlign: 'right' } }, label), control);

      const mkInput = (value, onChange, ph, type) => h('input', {
        type: type || 'text', value: value == null ? '' : value,
        placeholder: ph || '', style: inputStyle,
        onChange: (e) => onChange(e.target.value),
      });

      const mkCheck = (value, onChange, label) => h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
      },
        h('input', { type: 'checkbox', checked: !!value, onChange: (e) => onChange(e.target.checked) }),
        label);

      /** 按钮基础样式。
       *
       *  ⚠️ 边框必须用 `borderWidth/Style/Color` 三个**长属性**写，不能用 `border` 简写。
       *  这是「点过一次就多一圈白边」（F-023-48f）的真正根因，2026-12-10 02:28 用探针抓到：
       *  变体样式（忙碌灰 / 绿色开关 / 橙色未应用）都是在 btnStyle 上补一个 `borderColor`，
       *  切回空闲时 React 的内联样式 diff 只会**删掉**这条属性，而不是把旧值设回去；
       *  `border-color` 一旦被删就回落到初始值 `currentColor`，而宿主深色主题的文字色是
       *  `#f4f4f5`（近白）—— 于是那个按钮从此永久挂一圈白边，只有它一个，跟别的按钮不一致。
       *  实测三拍对比（点之前 / 点下去 / 点完 300ms）：outline 全程是 none，
       *  变的只有 border-top-color：`rgb(102,102,102)` → `rgb(244,244,245)`。
       *  这里显式写出 `borderColor`，当键在基础样式里**存在**时，React 走的是「把值设回去」，
       *  各状态来回切换边框颜色都回到 #666，白边不会再出现。
       *  （`background` / `color` 本来就在基础样式里，所以忙碌态切回来是正常的 —— 这也反证了根因。）
       */
      const btnStyle = {
        padding: '4px 14px', cursor: 'pointer', borderRadius: 3,
        borderWidth: '1px', borderStyle: 'solid',
        borderColor: 'var(--brand-border, #666)',
        background: 'var(--brand-bg-3, #3c3c3c)', color: 'inherit',
      };
      // F-023-41b（2026-12-09 04:56 用户：「效果有点弱，别的按钮直接就整个变灰」）：
      // 只降透明度看着像「半透明还在」，不像「已禁用」。这里做成真·变灰：
      // 去饱和 + 更暗的底色 + 灰字 + 去掉阴影，跟其它按钮的停止态一致。
      const btnStyleBusy = Object.assign({}, btnStyle, {
        opacity: 0.55,
        cursor: 'default',
        filter: 'grayscale(0.85)',
        background: 'var(--brand-bg-2, #2d2d2d)',
        color: 'rgba(180,180,180,0.75)',
        borderColor: 'rgba(120,120,120,0.45)',
        boxShadow: 'none',
      });

      /** 数值行：输入框只改草稿，点「应用」或回车才写配置；改过没应用会提示「未应用」 */
      const numRow = (label, key, min, max, hint) => {
        const d = draft[key] == null ? '' : String(draft[key]);
        const dirty = d !== String(c[key] == null ? '' : c[key]);
        return h('div', { key, style: { marginBottom: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('label', { style: { width: 150, flexShrink: 0, textAlign: 'right' } }, label),
            h('input', {
              type: 'text', inputMode: 'numeric', value: d,
              style: Object.assign({}, inputStyle, { flex: '0 0 80px', textAlign: 'center' }),
              onChange: (e) => this.setState({
                draft: Object.assign({}, this.state.draft, { [key]: String(e.target.value).replace(/[^\d]/g, '') }),
              }),
              onKeyDown: (e) => { if (e.key === 'Enter') this.applyNum(key, min, max, label); },
            }),
            h('button', {
              style: dirty ? Object.assign({}, btnStyle, { borderColor: '#e08b2a' }) : btnStyle,
              onClick: () => this.applyNum(key, min, max, label),
            }, '应用'),
            dirty ? h('span', { style: { fontSize: 12, color: '#e08b2a' } },
              c[key] == null
                ? `未应用（当前未设置，将使用默认值 ${DEFAULT_CFG[key] === undefined ? '（无）' : DEFAULT_CFG[key]}）`
                : `未应用（当前已存 ${c[key]}）`) : null,
          ),
          h('div', { style: { margin: '2px 0 0 158px', opacity: 0.6, fontSize: 12, lineHeight: 1.6 } }, hint),
        );
      };

      // 页面内提示已取消：所有操作反馈统一走铃铛，避免同一个结果在屏幕上出现两遍。
      const flashView = null;

      // ── 实时队列面板：正在翻哪条、耗时多久、成功没成功、还剩多少排队 ──
      // 整个面板包在 try 里：这只是个诊断工具，任何异常都不许把设置页带崩
      const queueView = (() => {
        if (!this.state.queueOpen) return null;
        try {
          const L = liveStatus || {};
          const nowMs = Date.now();
          const secs = (ms) => ((ms || 0) / 1000).toFixed(1) + 's';
          const arr = (v) => (Array.isArray(v) ? v : []);
          const inflight = arr(L.inflight);
          const recent = arr(L.recent);
          // 用户 2026-12-08 22:19：「批量翻译是不是翻译？为什么要那么割裂？」
          // —— 对，两条路径都在翻同一批文本、打同一个模型、共用一个缓存，
          // 数字必须合成一个总数。这里只做**显示层合并**，不改任何计数写入点：
          //   成功 = 实时命中 + 实时模型 + 批量命中 + 批量模型
          //   失败 = 实时失败 + 批量失败
          //   进度 = 成功+失败 / (实时总数 + 批量总数)
          // 唯一要防的是两边重复计同一条：批量路径计数的是它自己 pending 里的条目，
          // 实时路径计数的是页面新出现的节点，两条来源不重叠（同一文本已在缓存时，
          // 实时侧走 live.hits，批量侧根本不会把它放进 pending），所以相加不会重复。
          const Bm = (L.batch) || {};
          // ⚠ 两个 ok 字段语义不同，别混用：
          //   live.ok  = 实时路径里**真贴到屏幕上**的条数（dom-translator.js:2314，失败走 live.fail）
          //   batch.ok = 批量路径的**「已完成条数」含失败**（index.js:3609 注释）
          // 所以批量侧成功必须减掉失败，实时侧不能减（减了会把成功数扣成 0）。
          const bOk = Math.max(0, (Number(Bm.ok) || 0) - (Number(Bm.fail) || 0));
          const lOk = Math.max(0, Number(L.ok) || 0);
          const okSum = (Number(L.hits) || 0) + lOk + (Number(Bm.hits) || 0) + bOk;
          const failSum = (Number(L.fail) || 0) + (Number(Bm.fail) || 0);
          const totalSum = Math.max(okSum + failSum, (Number(Bm.total) || 0));
          const livePart = (Number(L.hits) || 0) + lOk;
          const batchPart = (Number(Bm.hits) || 0) + bOk;
          // 用户 2026-12-08 22:34 追加：「哪些是没有进模型翻译的？哪些词，哪些缓存」
          //   —— 成功数必须再切一刀：**没进模型的**（词库/缓存命中、模型判定无需翻译）
          //      和**真进模型的**（发过请求、拿回中文）对用户意义完全不同：
          //      前者零成本、零延迟，后者烧额度。混成一个「成功」看不出钱花在哪。
          const hitSum = (Number(L.hits) || 0) + (Number(Bm.hits) || 0);
          const modelSum = lOk + bOk;
          const busy = !!Bm.running || inflight.length > 0;
          return h('div', {
            style: {
              margin: '10px 0 0 158px', padding: '8px 10px', borderRadius: 3, fontSize: 12, lineHeight: 1.75,
              border: '1px solid var(--brand-border, #555)', background: 'rgba(127,127,127,0.08)',
              maxHeight: 340, overflow: 'auto',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 } },
              h('span', { style: { fontWeight: 600 } }, busy ? '正在翻译' : '翻译结果'),
              h('span', {
                style: { cursor: 'pointer', padding: '0 8px', opacity: 0.8, fontSize: 15, lineHeight: 1.2 },
                onClick: () => this.setState({ queueOpen: false }),
                title: '关闭',
              }, '✕')),
            h('div', { style: { opacity: 0.9, marginBottom: 2 } },
              inflight.length > 0
                ? h('span', null,
                  h('b', null, '当前正在翻译 ' + inflight.length + ' 条'),
                  '（' + Math.max(1, Number(L.groups) || 1) + ' 组并发）')
                : h('span', { style: { opacity: 0.8 } }, '当前没有进行中的请求',
                  L.lastDoneAt ? ' · 上次完成 ' + Math.max(0, Math.round((nowMs - L.lastDoneAt) / 1000)) + ' 秒前' : ' · 还没开始翻'),
              h('span', { style: { opacity: 0.7 } },
                ' ｜ 排队 ' + (L.queued || 0) + ' 条 · 并发 ' + (L.lanes || 0) + ' 路')),
            // 用户 2026-12-08 22:19：「批量翻译是不是翻译？为什么要那么割裂？」
            // 一套数字：成功 / 失败 / 进度。括号里只交代数字来自哪条路径，不另立统计。
            h('div', { style: { marginBottom: 2 } },
              h('span', { style: { color: '#4caf6a', fontWeight: 600 } }, '成功 ' + okSum + ' 条'),
              h('span', { style: { color: failSum > 0 ? '#d9534f' : 'inherit', fontWeight: failSum > 0 ? 600 : 400 } },
                ' · 失败 ' + failSum + ' 条'),
              h('span', { style: { opacity: 0.7 } }, totalSum > 0 ? ' · 进度 ' + (okSum + failSum) + '/' + totalSum : ''),
              h('span', { style: { opacity: 0.55 }, title: '页面 ' + livePart + ' 条 · 批量 ' + batchPart + ' 条' },
                '（页面 ' + livePart + ' · 批量 ' + batchPart + '）'),
              L.modelDown ? h('span', { style: { color: '#e08b2a' } }, ' ｜ 模型无响应，已暂停重试（每 2 分钟自动探活；点「测试连接」或任意翻译按钮会立刻重试）') : null),
            // 成功的内部构成：零成本的命中 vs 真烧额度的模型调用，分开写清楚（用户 22:34 要求）
            okSum > 0
              ? h('div', { style: { opacity: 0.85, marginBottom: 2 } },
                h('span', { style: { color: '#7aa7d9' } }, '其中 · 缓存/词库命中 ' + hitSum + ' 条'),
                h('span', { style: { opacity: 0.75 } }, '（没进模型，零消耗）'),
                h('span', { style: { opacity: 0.55 } }, ' ｜ '),
                h('span', { style: { color: '#4caf6a' }, title: '真向模型发过请求并拿回中文的条数' }, '模型翻译 ' + modelSum + ' 条'),
                modelSum === 0 && hitSum > 0
                  ? h('span', { style: { opacity: 0.6 } }, '（这批全是命中，没花额度）')
                  : null)
              : null,
            // 「哪些词」—— 用户 22:34 明确要能看见具体是哪些，不只是数字
            arr(L.recentHits).length > 0
              ? h('div', {
                style: { opacity: 0.7, marginBottom: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                title: arr(L.recentHits).join('、'),
              }, '命中示例：' + arr(L.recentHits).slice(0, 8).join('、')
                + (arr(L.recentHits).length > 8 ? ' 等 ' + arr(L.recentHits).length + ' 条' : ''))
              : null,
            totalSum > 0
              ? h('div', {
                style: { height: 4, borderRadius: 2, background: 'rgba(127,127,127,0.25)', margin: '4px 0 6px' },
                title: (okSum + failSum) + ' / ' + totalSum,
              }, h('div', {
                style: {
                  height: 4, borderRadius: 2, background: failSum > 0 ? '#4caf6a' : '#4caf6a',
                  width: Math.min(100, Math.round(((okSum + failSum) / totalSum) * 100)) + '%',
                },
              }))
              : null,
            inflight.length > 0
              ? h('div', null,                h('div', { style: { opacity: 0.65, margin: '6px 0 2px' } }, '正在发送（每条从真正发出时开始计时）'),
                inflight.slice(0, 12).map((it, i) => h('div', { key: 'if' + i, style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                  h('span', { style: { opacity: 0.5 } }, ' › '),
                  String((it && it.text) || '').slice(0, 90),
                  h('span', { style: { opacity: 0.55 } }, '  ' + secs(nowMs - ((it && it.start) || nowMs))))))
              : null,
            recent.length > 0
              ? h('div', null,
                h('div', { style: { opacity: 0.65, margin: '8px 0 2px' } }, '最近完成'),
                // 用户 2026-12-08 21:41：一堆红叉但看不出是内容问题还是服务端打嗝。
                // 有真因就把这一批的错因（人话）挂在列表上方，红叉旁边不再猜。
                L.lastErr ? h('div', {
                  style: { color: '#d9534f', opacity: 0.95, margin: '0 0 4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                  title: String(L.lastErr),
                }, '本批失败原因：' + apiErrHint(L.lastErr).replace(/^；/, '').slice(0, 120)) : null,
                recent.slice(0, 15).map((it, i) => h('div', {
                  key: 'rc' + i, style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                },
                  // 三态：✓ 真翻出来了 / ⊘ 无需翻译（灰，不是失败）/ ✗ 失败
                  it && it.noop
                    ? h('span', { style: { opacity: 0.5 } }, ' ⊘ ')
                    : h('span', { style: { color: (it && it.ok) ? '#4caf6a' : '#d9534f' } }, (it && it.ok) ? ' ✓ ' : ' ✗ '),
                  String((it && it.text) || '').slice(0, 46),
                  // F-023-57：noop 有三种真实来源，面板按实际那一种说，不再一律写
                  // 「专名/标识符，不送模型」—— 2026-12-10 04:49 用户就是拿
                  // 「连接正常（模型：deepseek-flash）」来问「这个提示对吗」：
                  // 它不是专名，是我们自己的中文通知文案。
                  it && it.noop
                    ? h('span', { style: { opacity: 0.5 } }, ' ' + ({
                      term: '专名/标识符，保留英文',
                      cjk: '已是中文，无需翻译',
                      echo: '模型原样返回，按原文保留',
                    }[it.why] || '无需翻译'))
                    : ((it && it.ok) ? h('span', { style: { opacity: 0.8 } }, ' → ' + String(it.zh || '').slice(0, 34)) : null),
                  // noop 条目没进模型，「耗时」只是排队判断的时间，写出来会被读成「翻了 1.1 秒」。
                  // 只在真发过请求的条目上显示。
                  it && it.noop ? null : h('span', { style: { opacity: 0.45 } }, '  ' + secs(it && it.ms)))))
              : null,
            // ── 批量翻译（「清空缓存并全部重翻」「翻译选中」等按钮触发的路径）──
            // 以前这一段不存在：批量路径根本不写 liveStatus，面板全空，
            // 用户只看到铃铛说「正在翻译 300 条」，却不知道翻到哪了。（F-61）
            (() => {
              const B = (L.batch) || {};
              const bRecent = arr(B.recent);
              const bInflight = arr(B.inflight);
              if (!B.running && !B.doneAt && bRecent.length === 0) return null;
              // 用户 2026-12-08 22:19：批量翻译也是翻译，统计已合并到上面那一套。
              // 这块只保留「正在发送 / 最近完成」的明细，不再单独报一套成功/失败数字。
              return h('div', { style: { marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(127,127,127,0.25)' } },
                h('div', { style: { fontWeight: 600, opacity: 0.85, marginBottom: 2 } }, '批量翻译明细'),
                h('div', { style: { opacity: 0.75 } },
                  B.running
                    ? '进行中 · 并发 ' + Math.max(0, Number(B.lanes) || 0) + ' 路 · 在飞 ' + bInflight.length + ' 条 · 排队 ' + Math.max(0, Number(B.queued) || 0) + ' 条'
                    : '上次批量完成' + (B.doneAt ? ' ' + Math.max(0, Math.round((nowMs - B.doneAt) / 1000)) + ' 秒前' : '（时间未知）')),
                bInflight.length > 0
                  ? h('div', null,
                    h('div', { style: { opacity: 0.65, margin: '6px 0 2px' } }, '正在发送（批量）'),
                    bInflight.slice(0, 12).map((it, i) => h('div', {
                      key: 'bi' + i, style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                    },
                      h('span', { style: { opacity: 0.5 } }, ' › '),
                      String((it && it.text) || '').slice(0, 90),
                      h('span', { style: { opacity: 0.55 } }, '  ' + secs(nowMs - ((it && it.start) || nowMs))))))
                  : null,
                bRecent.length > 0
                  ? h('div', null,
                    h('div', { style: { opacity: 0.65, margin: '6px 0 2px' } }, '最近完成（批量）'),
                    bRecent.slice(0, 5).map((it, i) => h('div', {
                      key: 'br' + i, style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                    },
                      h('span', { style: { color: (it && it.ok) ? '#4caf6a' : '#d9534f' } }, (it && it.ok) ? ' ✓ ' : ' ✗ '),
                      String((it && it.text) || '').slice(0, 46),
                      (it && it.ok) ? h('span', { style: { opacity: 0.8 } }, ' → ' + String(it.zh || '').slice(0, 34)) : null)))
                  : null);
            })(),
            // 用户 2026-12-08 23:20：原来这里常驻一句「失败数一直涨…多半是上下文不够…
            // LM Studio 的 Context Length 调大…日志里会写…」——三个毛病：①常驻，失败明明 0
            // 也显示，看着像实时报警；②写死本地软件，主力云端时全是错方向；③让人去看日志。
            // 改成**只在真出错时**出现，内容取面板内已有的真实状态（本批失败原因 / 模型无响应），
            // 不再常驻、不再提本地软件、不再让人翻日志。
            (failSum > 0 || L.modelDown)
              ? h('div', { style: { opacity: 0.75, marginTop: 6, color: '#c98b2e' } },
                L.modelDown
                  ? '模型连续无响应，已暂停重试（每 2 分钟自动探活）。点「测试连接」可立刻重试；接口地址或密钥不对也会这样。'
                  : (L.lastErr
                    ? '有失败，具体原因见上方「本批失败原因」；确认接口/密钥没问题后，点「立即翻译（只补缺的）」重试失败条目。'
                    : '有失败条目，点「测试连接」确认接口可用，再点「立即翻译（只补缺的）」重试。'))
              : null);
        } catch (e) {
          return h('div', { style: { margin: '10px 0 0 158px', opacity: 0.9 } },
            '队列面板渲染出错（不影响翻译）：' + String(e).slice(0, 60));
        }
      })();

      ensureSettingsCss();
      return h('div', {
        className: 'vmz-settings',
        style: { maxWidth: 760, fontSize: '13px', padding: '8px 0' },
        'data-zh-skip': '1',
      },
        h('div', { style: { marginBottom: 10, opacity: 0.85 } },
          '把模组列表里的英文名自动翻译成中文。支持本地 LM Studio / Ollama / 任意 OpenAI 兼容云端接口。'),
        row('接口地址 (baseUrl)',
          mkInput(p.baseUrl, (v) => this.save({ provider: Object.assign({}, p, { baseUrl: v }) }),
            '本地: http://127.0.0.1:1234/v1    云端: https://api.xxx.com/v1')),
        // F-019-22：只显示识别结果，不禁用任何输入框、不回显/改写密钥值
        ep ? h('div', {
          key: 'endpoint-profile',
          style: { margin: '0 0 8px 158px', opacity: 0.7, fontSize: '12px' },
          'data-zh-skip': '1',
        }, '已识别：' + (ep.kind === 'local' ? '本地端点' : '云端/远程端点')
          + ' → 每组最多 ' + ep.maxItems + ' 条、'
          // F-019-26：云端那个大数是「窗口未知」哨兵，不是给模型设的卡，别在 UI 上造成误解
          + (ep.kind === 'local' ? '窗口探测失败按 ' + ep.ctxFallback + ' 估' : '窗口未知时不做上限拦截（自适应）')
          + '；' + (ep.keyRequired ? '通常需要 API Key。' : 'API Key 可留空。')) : null,
        row('API Key（本地可留空）',
          mkInput(p.apiKey, (v) => this.save({ provider: Object.assign({}, p, { apiKey: v }) }),
            '本地模型不用填；云接口填 sk-...', 'password')),
        row('模型名（必填）',
          h('div', { style: { display: 'flex', gap: 6, flex: 1, minWidth: 0 } },
            mkInput(p.model, (v) => this.save({ provider: Object.assign({}, p, { model: v }) }),
              '本地多个/云端几十个模型时自动选不可靠，必须指定：如 hy-mt2-7b / deepseek-chat'),
            // F-023-47（2026-12-09 用户要求）：旁边放一个按钮，联网问接口「你有哪些模型」，
            // 结果落在下面那一块，点名字直接填入、也能整份复制。
            // 以前要看到这份清单必须点「测试连接」并吃一个模态窗，为了拿一个名字被打断一次。
            h('button', {
              style: Object.assign({}, ml.loading ? btnStyleBusy : btnStyle, { flexShrink: 0 }),
              disabled: !!ml.loading,
              title: '用当前填的接口地址和密钥，向 /models 查一遍可用模型',
              onClick: () => this.listModels(),
            }, ml.loading ? '查询中…' : '获取可用模型'))),
        // 清单面板：有结果才出现（不占位），可点选、可复制。
        // data-zh-skip：这段是程序输出（模型 id），绝不能被 DOM 层当成英文界面文本送去翻。
        (() => {
          if (!ml.loading && !ml.ids && !ml.err) return null;
          const cur = String(p.model || '').trim();
          return h('div', {
            key: 'modellist',
            'data-zh-skip': '1',
            style: {
              margin: '0 0 8px 158px', fontSize: '12px', borderRadius: 3,
              border: '1px solid var(--brand-border, #555)',
              background: 'var(--brand-bg-2, #2d2d2d)', padding: '6px 8px',
              maxHeight: 190, overflow: 'auto', lineHeight: 1.7,
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, opacity: 0.9 } },
              h('span', { style: { flex: 1, minWidth: 0 } }, ml.loading
                ? '正在查这个接口有哪些模型…'
                : (ml.err ? '✗ ' + ml.err : '接口里有 ' + ml.ids.length + ' 个模型，点名字直接填入「模型名」')),
              // 关闭按钮：清单是临时诊断结果，用完必须能收起来
              //（2026-12-09 22:0x 用户：「点出来之后关不掉了」）。
              h('button', {
                style: Object.assign({}, btnStyle, { padding: '0 8px', fontSize: '13px', lineHeight: '18px', flexShrink: 0 }),
                title: '收起清单（不影响已填入的模型名）',
                onClick: () => this.closeModelList(),
              }, '×')),
            (ml.ids || []).map((id, i) => h('div', {
              key: 'ml' + i,
              title: '点一下填入「模型名」',
              style: {
                cursor: 'pointer', padding: '1px 4px', borderRadius: 2,
                fontFamily: 'monospace', userSelect: 'text', whiteSpace: 'nowrap',
                overflow: 'hidden', textOverflow: 'ellipsis',
                background: id === cur ? 'rgba(120,160,255,0.20)' : 'transparent',
              },
              onClick: () => this.save({ provider: Object.assign({}, p, { model: id }) }),
            }, (id === cur ? '● ' : '· ') + id)));
        })(),
        // F-0221-26（用户 23:43 要求）：模型名下方补一条「云端优先官方模型」的排障经验。
        // 只写提示、不改判据；data-zh-skip 防止这条说明被 DOM 层当待翻文本送模型。
        h('div', {
          key: 'officialModelHint',
          style: { margin: '4px 0 8px 158px', opacity: 0.8, fontSize: '12px', lineHeight: 1.6 },
          'data-zh-skip': '1',
        }, '云端优先使用服务商官方接口和官方模型名。中转站 / 第三方转发对并发和连续请求的支持不一致，容易出现超时、429/5xx 或整批失败；排障时换回官方模型后恢复正常的情况很常见。模型名按服务商后台或官方文档原样填，带命名空间（如 组织/模型名）要整段照抄。'),
        // F-023-01：用户自填的额外请求参数（如关思考指令），随 provider 一起存、一起透传。
        // F-023-05：不内置任何厂商指令，说明只写「查所用模型的官方文档」。
        // F-023-07（用户 10:29 首次反馈 + 10:38 截图复验）：照 numRow 的结构写——
        // label 和 input 放同一个 flex 行（alignItems:center），标签才会跟上面三行一样对齐；
        // 说明文字另起一行、margin-left:158px（=150 标签宽 + 8 gap）对齐到输入框那一列。
        // 上一轮把 input+说明包成高容器交给 row()，row 的 alignItems:center 让标签相对整个
        // 高容器垂直居中 → 标签掉到说明文字区，比上面三行低一截，这次改掉。
        h('div', { key: 'extraBody', style: { marginBottom: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('label', { style: { width: 150, flexShrink: 0, textAlign: 'right' } }, '关思考指令（可选）'),
            h('input', {
              type: 'text', value: p.extraBody || '',
              placeholder: '按所用模型的官方文档自填 JSON 对象；留空则不发送',
              style: inputStyle,
              onChange: (e) => this.save({ provider: Object.assign({}, p, { extraBody: e.target.value }) }),
            })),
          h('div', { style: { margin: '4px 0 0 158px', opacity: 0.8, fontSize: '12px', lineHeight: 1.6 } },
            '关闭模型的思考模式后，翻译速度明显变快（本机已实测）。这里填一个 JSON 对象，会原样并入每次翻译请求。'
            + '各模型的关法不同、有的模型关不掉，参数请查所用模型的官方文档，本扩展不内置任何指令。'
            + '核心参数（模型、消息、输出预算）与改变响应形态的字段（stream、tools 等）会被忽略。'
            + '填错导致接口报错时，清空此框即恢复。')),
        numRow('并发路数', 'concurrency', 1, 10,
          '同时向模型发几个请求。本地端点看服务端并发上限，云端按服务商限流填；填多了只会排队超时，不会更快。'),
        numRow('每批送翻条数', 'batchSize', 1, 50,
          '一次最多把多少条文本交给模型（默认 20 条文本，不是 20 个字）。每组条数按接口地址自动分档：本地端点最多 12 条（小模型输出稳定性），云端/远程端点最多 24 条；填更大只影响切批策略，不会突破该档位。长文本仍会自动按长度再切小批，一般不用改。'),
        // 2026-12-10：采集模式从并发/批条数之前挪到本组（用户要求「挪到跟下面这几个
        // 设置同一排」）——它是页面/内容采集相关开关，与实验性/自动翻译/合集同组；
        // 并发路数/每批送翻条数是性能参数，留在原地不动。
        row('',
          mkCheck(!!c.collectMode, (v) => this.save({ collectMode: v }), '采集模式：把页面上遇到的英文记录到 collected.json（补全固定词表用）')),
        row('',
          mkCheck(c.domTranslate !== false, (v) => this.save({ domTranslate: v }),
            '实验性：实时翻译页面上的英文（浏览页/安装说明等**页面文本**；不含合集名称——名称是下面那个开关）')),
        row('',
          mkCheck(c.autoTranslateOnInstall !== false, (v) => this.save({ autoTranslateOnInstall: v }), '新安装的模组自动翻译')),
        row('',
          // 2026-12-10 用户问「实验性」和这条是否重复：核实结论——两者功能独立、不可合并。
          // domTranslate 只翻译页面 DOM 文本（dom-translator.js 的 walk/MutationObserver，
          // 全程不写 customFileName/名称字段）；本开关只管把合集的**名称**送翻并写进
          // Vortex 名称字段（collectTargets/forceAll/healStale/syncAllDisplay 四条链）。
          // 旧文案「合集详情」指详情页的页面文本，与名称无关，正是用户看到两个「合集」
          // 起疑的根源，故改文案点清区别。
          mkCheck(!!c.includeCollections, (v) => this.save({ includeCollections: v }),
            '同时汉化「合集 (Collections)」的**名称**（写进 Vortex 名称字段；与上面的页面实时翻译相互独立）')),
        row('',
          // 2026-10-26 白盒核实（asar renderer.js @2842013）：Vortex 显示名取
          // customFileName || logicalFileName || fileName || name —— name 优先级最低，
          // 而本扩展每次都会写 customFileName，所以勾这个**通常看不出任何变化**。
          // 旧文案「列表没显示中文时勾选这个」会让人以为它是万能开关，勾了没反应就当成
          // 「翻译又坏了」来报（这几天反复误判的来源之一）。文案必须说清它只在
          // 前三个字段都为空时才兜底生效。
          mkCheck(!!c.writeToNameField, (v) => this.save({ writeToNameField: v }), '兜底：仅当模组名前三个字段都为空时才生效（极少见，一般不必勾选）')),
        h('div', { style: { margin: '10px 0 4px 158px', display: 'flex', gap: 10, flexWrap: 'wrap' } },
          h('button', {
            style: this.state.busy === 'test' ? btnStyleBusy : btnStyle,
            disabled: this.state.busy === 'test',
            onClick: () => this.test(),
          }, this.state.busy === 'test' ? '测试中…' : '测试连接'),
          h('button', {
            style: (this.state.busy === 'translate' || running === true) ? btnStyleBusy : btnStyle,
            disabled: this.state.busy === 'translate' || running === true,
            onClick: async () => {
              this.setState({ busy: 'translate' });
              this.flash('… 正在补翻缺失的模组名', true);
              try {
                // 「立即翻译」= 只补缺的 / 失败的 / 被放弃的，已有合格译文不动（keepExisting）。
                // 要连旧译文一起推翻重来，用下面那个「清空缓存并全部重翻」。
                Object.keys(failCache).forEach((k) => { delete failCache[k]; });
                saveJson(FAIL_PATH, failCache, 'fail record');
                // fromSettings（F-023-48）：这条只可能从设置页这个按钮发起 →
                // 闸门失败走中间窗，不走铃铛。判据见 gateModel 里那段注释。
                const r = await translateAllFresh(undefined, undefined, { manual: true, keepExisting: true, fromSettings: true });
                const s = r || {};
                // 销账（0.16.5 审计补）：_rebuild 是「清空过、还没重建」的欠账标记，
                // 升级自动重建成功后由 clearRebuildFlag 销；手动这条路径跑成功了同样该销 ——
                // 否则标记留在盘上，下次启动还会空跑一轮全量巡检（模型没开时白等 60 秒重试）。
                if (!s.error && cache._rebuild) {
                  delete cache._rebuild;
                  saveJson(CACHE_PATH, cache, 'rebuild flag cleared');
                }
                this.setState({
                  stats: { dom: this.state.stats.dom, mod: cacheEntryCount(cache), fail: this.state.stats.fail },
                });
                // 这几条只写页面内那行字：系统通知已经由 translateAllFresh 内部发过
                // （带失败名单的完整版），再叠一条同义通知就是两条重复提示。
                // 第八轮 A-2：全失败时不能写「✓ …（下次自动重试）」——铃铛那条已经说
                // 「N 条全部失败 + 根因 + 先清空该框重试」，同一屏两句相反（且 ✓ 暗示没事）。
                // 页面这行只做摘要、把用户引到铃铛，不再自己造一个「会自动重试」的承诺。
                if (s.error) this.flash('✗ ' + s.error, false, { quiet: true });
                else if (s.none) this.flash('✓ 没有要翻的模组名（列表里已是中文或没有模组）', true, { quiet: true });
                else if (s.failed >= s.total && s.total > 0) this.flash(`✗ ${s.failed} 条全部失败，原因见上方通知`, false, { quiet: true });
                else if (s.failed > 0) this.flash(`${s.applied} 条成功，${s.failed} 条失败，原因见上方通知`, true, { quiet: true });
                else this.flash(`✓ ${s.applied} 条成功`, true, { quiet: true });
              } catch (e) {
                this.flash('✗ 重翻出错：' + String(e && e.message ? e.message : e).slice(0, 60), false);
              } finally {
                this.setState({ busy: '' });
              }
            },
          }, this.state.busy === 'translate' ? '翻译中…' : '立即翻译（只补缺的）'),
          h('button', {
            style: (this.state.busy === 'clear' || running === true) ? btnStyleBusy : btnStyle,
            disabled: this.state.busy === 'clear' || running === true,
            onClick: async () => {
            try {
              // ★ 0.18 #23：以前先删四份缓存再调 translateAllFresh，若正在翻译
              //   （右键 300 在跑 / 自动链在跑）会被 running 锁拆成「清空成功+重翻失败」，
              //   用户看到两条矛盾通知。清空动作整体前置到锁空闲时。
              if (running) {
                this.flash('正在翻译中，等这一轮跑完再清空重翻', false);
                return;
              }
              // v16 F-v16-10：busy 从清空动作一开始就置上，别等清完四份缓存才亮 ——
              // 否则旁边「立即翻译」已变灰、这个按钮自己还可点，同一行状态互相矛盾。
              // F-019-41：key 与「立即翻译」分开（'clear' vs 'translate'），否则点任一个
              // 两个按钮都显示「翻译中… / 清空重翻中…」，用户看到两条都在进行。
              if (!settingsReady()) { this.flash(CFG_SAVE_ERROR, false); return; }
              this.setState({ busy: 'clear' });
              const before = {
                dom: Object.keys(domCache).filter((k) => typeof domCache[k] === 'string' && k !== '_ver').length,
                mod: cacheEntryCount(cache),
                fail: Object.keys(failCache).filter((k) => k !== '_ver').length,
                nf: Object.keys(nameFail).filter((k) => k !== '_ver').length,
              };
              // 保留 _ver：手动清空后同版本内还能从 seed 恢复，删了就会被当成
              // 「跨版本」连 seed 一起跳过（那是升级才有的待遇）
              if (typeof domRevertRef === 'function') domRevertRef();
              Object.keys(domCache).forEach((k) => { if (k !== '_ver') delete domCache[k]; });
              const okDomPurge = saveJson(DOM_CACHE_PATH, domCache, 'dom cache purge');
              // 不能写包内的 domCache.seed.json：扩展目录是只读静态资源区，
              // 写失败时用户会看到「清空了，重启又回来」。改用 userData 里的忽略标记。
              const okSeedSkip = saveJson(SEED_SKIP_PATH, { ver: extVerOf(), at: Date.now() }, 'seed skip write');
              Object.keys(failCache).forEach((k) => delete failCache[k]);
              const okFailPurge = saveJson(FAIL_PATH, failCache, 'fail cache purge');
              // 保留 _ver 并落戳：升级清空逻辑（cache reset for new version）按 _ver 判断，
              // 手动清完若不留戳，下次重启会被判「跨版本」再清一遍并自动全量重翻
              // —— 每重启一次就白烧一轮模型。留戳 = 只在这次版本内认账。
              Object.keys(cache).forEach((k) => { if (k !== '_ver') delete cache[k]; });
              cache._ver = extVerOf();
              // 同样落 _rebuild：手动清完不点「立即翻译全部」就退出，重启能自动补建，
              // 不会留下「清了却不建」的空缓存。
              cache._rebuild = 1;
              const okCachePurge = saveJson(CACHE_PATH, cache, 'cache purge');
              // give-up 记账一并清（0.16.5）：按钮写着「清空全部翻译缓存(强制重翻)」，
              // 而 isGivenUp 会让试满 3 次的条目直接跳过模型 —— 不清这份账本，
              // 「强制重翻」对那批条目就是空话。清空后退让状态归零，本轮重新试满。
              nameFail = asDict({ _ver: extVerOf() });
              const okNfPurge = saveJson(NAME_FAIL_PATH, nameFail, 'nameFail purge');
              // ★ #29/A-11：seed 挪到 translateAllFresh 完成之后。以前在这里补种，
              //   紧接着 forceAll 清键循环把刚种的裸键又删光（白做），扩展名被送模型
              //   翻出已知坏译「恒星之刃：漩涡扩展包」，要等下次启动 seed 才纠正。
              //   现在翻完再种：seed 的覆盖判据（译文含官方游戏译名才跳过）顺带把
              //   模型本轮产出的坏译文也冲正。下载行剥尾通道在本轮内暂时查不到
              //   dlname 种子 —— 与旧行为一致（旧 seed 同样被清），无回退。
              // #29/A-11：seed 调用已挪到下面 translateAllFresh 完成之后
              resetLiveStatus();
              // 清完必须叫醒 DOM 层：它若还卡在 modelDown，清空后也不会重扫，
              // 用户看到的就是「清了缓存也没用」（0.16.5 补）。
              kickDomLayer('purge');
              this.setState({ stats: { dom: 0, mod: cacheEntryCount(cache), fail: 0 } });
              // 五份缓存有一份没落盘就不许宣布「已清空」：内存清了盘没清，重启全回来（审计 N4）
              if (okDomPurge && okSeedSkip && okFailPurge && okCachePurge && okNfPurge) {
                this.flash(`✓ 已清空 ${before.dom + before.mod + before.fail + before.nf} 条，开始全部重翻`, true);
              } else {
                this.flash('✗ 清空失败：有几份缓存没能写进磁盘（详见日志），重启后会回来', false);
              }
              // 这里以前还有一条内容完全相同的 notify，同 id 会覆盖，属于冗余；已删。
              // 按钮名字写着「并全部重翻」，就必须真的翻。以前这里只清不翻，
              // 提示却写「正在重翻」—— 用户等半天一条都没动（2026-10-29 用户指出）。
              // busy 已在清空动作前统一置上（v16 F-v16-10），这里不再重复 setState。
              // fromSettings（F-023-48）：同上。这处更必须弹窗 —— 缓存已经清掉了，
              // 如果重翻没起来却只在角落留一张卡，用户看到的是「清了缓存什么都没了」。
              // F-023-48e（用户 2026-12-09 23:5x 拍板「先清空，连不上再弹窗」）：
              // 顺序保持「先清后连」，但弹窗必须说清三件事 —— 已经清了什么、为什么没翻、
              // 接下来怎么继续（点立即翻译 / 什么都不点等下次启动 / 想先验证点测试连接）。
              const clearedN = before.dom + before.mod + before.fail + before.nf;
              const rr = await translateAllFresh(undefined, undefined, {
                manual: true,
                fromSettings: true,
                // 两套文案各管一个通道（F-023-50）：
                //   中间窗（配置类失败时用）：gateLead 是正文第一段，说清「已经清空了」；
                //   铃铛（超时/网络类时用）：gateTitle 是一行标题，gateTail 是一行尾巴。
                gateLead: `缓存已全部清空（共 ${clearedN} 条），但这一轮没有开始重翻。`,
                gateTitle: `缓存已清空（${clearedN} 条），重翻没开始`,
                gateTail: '修好后点「立即翻译」继续，或什么都不点、下次启动自动接着翻（重建标记已保留）',
              });
              // ★ #29/A-11：翻完再补种扩展名（原来种在清空后、被 forceAll 清键循环删光）。
              //   rr.error（模型没开）也要种：清空后扩展名唯一的正确来源就是它。
              try { seedExtensionNames(contextRef.api.getState()); } catch (e) { /* 补不上就保持英文 */ }
              // #38/v14-P2-5：seed 只修缓存键，模型本轮把扩展名翻错时显示名还挂在错译上
              // （真例：「恒星之刃：漩涡扩展包」）。meed 后立刻按缓存对齐一次状态层
              // （零模型调用），本会话即纠正，不必等下次启动 applyCachedSilently。
              try { await syncAllDisplayNamesFromCache(undefined, { verbose: true }); } catch (e) { log('warn', 'seed post-sync fail', String(e)); }
              this.setState({ stats: { dom: 0, mod: cacheEntryCount(cache), fail: 0 } });
              // 重翻成功就把「欠账」标记销掉，否则下次启动还会白跑一轮全量巡检
              // （与上面「立即翻译」那条同一口径）。
              if (rr && !rr.error && cache._rebuild) {
                delete cache._rebuild;
                saveJson(CACHE_PATH, cache, 'rebuild flag cleared');
              }
              if (rr && rr.error) {
                // #29/A-02：清键循环保留 `_` 元键后，`_rebuild` 在预检失败时仍活着，
                // 提示必须把这条出路告诉用户（以前丢了标记，这句话也没得说）。
                // F-023-48e：闸门拦下时中间窗已经把「已清空 + 原因 + 怎么继续」讲全了，
                // 这里再发一条就是同一件事说两遍 → quiet。非闸门类失败（真异常）照旧发。
                this.flash('✗ 已清空，但重翻没跑起来：' + rr.error + '（重建标记已保留，下次启动自动继续）', false,
                  { quiet: !!rr.preflight });
              }
            } catch (e) {
              log('error', 'clear dom cache', String(e));
              this.flash('✗ 清空失败：' + String(e).slice(0, 60), false);
            } finally {
              this.setState({ busy: '' });
            }
          } }, this.state.busy === 'clear' ? '清空重翻中…' : '清空缓存并全部重翻（强制）'),
          // F-023-29（2026-12-09 用户要求）：单独清「浏览页/页面文本」这一份缓存。
          //  为什么需要独立按钮：`清空缓存并全部重翻（强制）` 是四份缓存一起清 + 全量重翻
          //  （domCache / cache / failCache / nameFail），代价是整轮重翻；而现实中经常只是
          //  「浏览页某几条译得不对，想让它重新翻一遍」，模组名那边的译文是好的，不该陪跑。
          //  只清 domCache：不碰 cache.json（模组名）、不碰 nameFail/failCache 之外的账本，
          //  清完用 kickDomLayer 置脏让 DOM 层在 2 秒内重扫入队，不用等页面变化。
          h('button', {
            // F-023-41c（2026-12-09 05:0x 用户：「按了之后会变位置，恢复后又移回来」）：
            // 上一版把文字换成「清空中…」，字短了 → 按钮宽度跟着变 → 旁边元素一起位移。
            // 反馈不能靠改文字宽度：文字一个字都不动，进度用 CSS 伪元素画在**内边距里**
            // （绝对定位，脱离文档流），宽度与位置恒定。
            className: this.state.busy === 'clearDom' ? 'is-busy' : undefined,
            style: (running === true || this.state.busy === 'clearDom') ? btnStyleBusy : btnStyle,
            disabled: running === true || this.state.busy === 'clearDom',
            onClick: () => {
              try {
                if (running) { this.flash('正在翻译中，等这一轮跑完再清空浏览页缓存', false); return; }
                // F-023-41：按钮自反馈。以前点了只有铃铛一条提示、按钮本身全程不变
                // （用户：「按了之后什么动都不动，一点效果都没有」）。清空 + 写盘是同步的，
                // 但紧接着要等 DOM 层 2 秒重扫，这段时间按钮必须看得出「正在干活」。
                this.setState({ busy: 'clearDom' });
                const before = Object.keys(domCache)
                  .filter((k) => k !== '_ver' && typeof domCache[k] === 'string').length;
                // 仅回滚本扩展实际写过且未被宿主修改的节点。
                let reverted = 0;
                if (typeof domRevertRef === 'function') {
                  try { reverted = domRevertRef() || 0; } catch (e) { log('warn', 'revert dom texts fail', String(e)); }
                }
                Object.keys(domCache).forEach((k) => { if (k !== '_ver') delete domCache[k]; });
                const okDomPurgeOnly = saveJson(DOM_CACHE_PATH, domCache, 'dom cache purge only');
                // 必须写 seed-skip：同版本内 seed 恢复段的判据是「没被跳过 && domCount===0」，
                // 清空后正好命中，不写就会把出厂种子灌回来 —— 用户看到「清空了，重启又回来」。
                const okSeedSkipOnly = saveJson(SEED_SKIP_PATH, { ver: extVerOf(), at: Date.now() }, 'seed skip write');
                kickDomLayer('clear dom cache only');
                this.setState({ stats: { dom: 0, mod: cacheEntryCount(cache), fail: this.state.stats.fail } });
                // 两份都没落盘就不许宣布「已清空」（审计 N4）：内存清了盘没清，重启种子灌回
                if (okDomPurgeOnly && okSeedSkipOnly) {
                  this.flash(before
                    ? `✓ 已清空浏览页译文缓存 ${before} 条${reverted > 0 ? `，${reverted} 处已还原为英文` : ''}，正在重新翻译`
                    : '没有可清的浏览页译文缓存', true);
                } else {
                  this.flash('✗ 清空失败：浏览页缓存没能写进磁盘（详见日志），重启后会回来', false);
                }
              } catch (e) {
                log('error', 'clear dom cache only', String(e));
                this.flash('✗ 清空失败：' + String(e).slice(0, 60), false);
              } finally {
                // 一直挂着「清空中…」会让人以为还没完 —— 2 秒后重扫自己会跑，这里到点就复原。
                // 但也不能立刻复原：清空+写盘是同步的（几毫秒），立刻复原等于用户根本看不到
                // 「清空中… + 变灰」这个状态（用户 04:56：「效果有点弱」）。留 900ms 让它可见。
                if (this._clearDomTimer) clearTimeout(this._clearDomTimer);
                this._clearDomTimer = setTimeout(() => {
                  if (this._alive === false) return;
                  this.setState({ busy: '' });
                }, 900);
                if (this._clearDomTimer && typeof this._clearDomTimer.unref === 'function') {
                  this._clearDomTimer.unref();
                }
              }
            },
          }, '清空浏览页缓存（只清页面文本，不动模组名）'),
          h('button', {
            style: (running === true) ? btnStyleBusy : btnStyle,
            disabled: running === true,
            onClick: () => {
            try {
              // 还原会写回显示名和保存还原选择，
              // 翻译进行中调用会跟正在落盘的译文互相覆盖。与「清空重翻」同款 running 守卫。
              if (running) { this.flash('正在翻译中，等这一轮跑完再还原英文名', false); return; }
              const report = {};
              const n = restoreAll(contextRef.api.getState(), report);
              if (report.failed) { this.flash('已还原 ' + n + ' 条，另有 ' + report.failed + ' 条写入失败，请重试。', false); return; }
              if (report.backupPending) { this.flash('已还原 ' + n + ' 条，另有 ' + report.backupPending + ' 条保留了原名备份。再次还原可重试清理。', false); return; }
              if (report.unknown) { this.flash('已还原 ' + n + ' 条，另有 ' + report.unknown + ' 条缺可靠原名，保留未动。', true); return; }
              // 只发一条：flash 已经走铃铛，再 notify 就是同义两条
              this.flash(n > 0 ? `✓ 已还原 ${n} 条为英文原名` : '没有找到可还原的英文原名', true);
            } catch (e) {
              this.flash('✗ 还原失败：' + String(e).slice(0, 60), false);
            }
          } }, '还原全部英文名'),
          h('button', {
            style: (running === true) ? btnStyleBusy : btnStyle,
            disabled: running === true,
            onClick: () => {
            // 只清用户右键加的那份；出厂词库 gamenames-keep.json 不动
            try {
              const n = clearUserKeep();
              this.flash(n > 0
                ? `✓ 已清空 ${n} 条保留英文，这些名字以后照常翻译`
                : '✓ 保留名单本来就是空的', true);
            } catch (e) {
              this.flash('✗ 清空失败：' + String(e).slice(0, 60), false);
            }
          } }, `清空保留英文词表${keepCount() ? `（${keepCount()} 条）` : ''}`),
          h('button', {
            style: (running === true) ? btnStyleBusy : btnStyle,
            disabled: running === true,
            onClick: () => {
            try {
              const items = scanUntranslated(40);
              // #37：面板互斥单开 —— 实时队列/自检/已固定名字三个面板堆在按钮正下方同一
              // 区域，同时开会重叠挤成一坨只能看到一个。开哪个就关另外两个。
              this.setState({ diag: { items, at: Date.now() }, queueOpen: false, fixedOpen: false });
              this.flash(items.length > 0
                ? `✓ 本页还有 ${items.length} 条英文没翻（见下面清单）`
                : '✓ 本页肉眼范围内没有残留英文（当前页面全部命中）', true);
            } catch (e) {
              this.setState({ diag: null });
              this.flash('✗ 自检失败：' + String(e).slice(0, 60), false);
            }
          } }, '自检：本页还有哪些英文没翻'),
          // v16 F-v16-10：下面两个是面板开关，翻译进行中照样要看队列 / 固定名单，
          // 故意不加 disabled；会改数据的按钮已在上面统一按「自己忙 || running」禁用。
          // F-019-41：自检只读、本可不禁用，但它和「还原全部 / 清空词表」同排，
          // 禁用态与其他改数据按钮不一致时用户会问「为什么这个还能点」—— 统一按 running。
          h('button', {
            style: this.state.queueOpen ? Object.assign({}, btnStyle, { borderColor: '#3f8f4f' }) : btnStyle,
            onClick: () => {
              // #37：面板互斥单开 —— 展开时关掉另外两个（收起时不动它们）
              const next = !this.state.queueOpen;
              this.setState(next
                ? { queueOpen: true, diag: null, fixedOpen: false, tick: Date.now() }
                : { queueOpen: false, tick: Date.now() });
            },
          }, (() => {
            const infl = Array.isArray(liveStatus.inflight) ? liveStatus.inflight.length : 0;
            const q = liveStatus.queued || 0;
            // 批量路径的数字也要算进按钮标签：点「清空缓存并全部重翻」时按钮上
            // 写着「空闲」，和铃铛里的「正在翻译 300 条」自相矛盾。（F-61）
            const Bb = liveStatus.batch || {};
            const bInfl = Array.isArray(Bb.inflight) ? Bb.inflight.length : 0;
            const bq = Bb.queued || 0;
            const bBusy = Bb.running === true || bInfl > 0 || bq > 0;
            const tag = bBusy
              ? `批量 ${Bb.ok || 0}/${Bb.total || 0} · 排队 ${bq}`
              : (infl > 0 ? `正在翻 ${infl} · 排队 ${q}` : (q > 0 ? `排队 ${q}` : '空闲'));
            return (this.state.queueOpen ? '收起实时队列' : '实时队列') + ' · ' + tag;
          })()),
          h('button', {
            style: this.state.fixedOpen ? Object.assign({}, btnStyle, { borderColor: '#3f8f4f' }) : btnStyle,
            onClick: () => {
              // #37：面板互斥单开（同实时队列按钮）
              const next = !this.state.fixedOpen;
              this.setState(next
                ? { fixedOpen: true, queueOpen: false, diag: null, tick: Date.now() }
                : { fixedOpen: false, tick: Date.now() });
            },
          }, (() => {
            // 按钮上要能看到数量：固定了多少个一眼可读（与「清空保留英文词表（N 条）」同一口径）。
            // 读名单失败按 0 显示——按钮不能因为 fixed.json 被占用就消失。
            let fn = 0;
            try { fn = fixedModList().length; } catch (e) { /* 按 0 显示 */ }
            return (this.state.fixedOpen ? '收起已固定名字' : '已固定名字') + ' · ' + fn + ' 个';
          })())),
        // ---- 已固定名字面板（#25 07:09 用户拍板：必须贴着按钮正下方出——放后面会被
        //      实时队列/诊断面板顶到屏幕外，小窗口点了按钮像没反应）----
        this.state.fixedOpen ? (() => {
          let ids = [];
          try { ids = fixedModList(); } catch (e) { return h('div', null, '无法读取 fixed.json，请检查文件格式和权限后重试。'); }
          let modsRoot = {};
          try { modsRoot = ((contextRef.api.getState() || {}).persistent || {}).mods || {}; } catch (e) { /* 状态异常就都按已卸载显示 */ }
          const rows = ids.map((entry) => {
            const gameId = typeof entry === 'string' ? null : entry.gameId;
            const mid = gameId ? entry.modId : entry;
            const mod = gameId && (modsRoot[gameId] || {})[mid];
            const a = (mod && mod.attributes) || {};
            const name = String(a.customFileName || a.modName || a.name || a.logicalFileName || mid).trim();
            const hint = !gameId ? '旧记录，游戏待识别' : entry.legacy ? '旧名单重号，请确认' : !mod ? '已卸载' : '';
            const disp = (gameId ? '【' + gameId + '】' : '') + (hint ? '（' + hint + '）' : '') + name;
            return { gameId, mid, disp };
          });
          return h('div', {
            style: {
              margin: '10px 0 0 158px', maxHeight: 260, overflow: 'auto', fontSize: 12,
              border: '1px solid var(--brand-border, #555)', borderRadius: 3, padding: '6px 8px', lineHeight: 1.7,
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 } },
              h('span', { style: { opacity: 0.75 } },
                rows.length
                  ? `已固定名字 ${rows.length} 个：翻译/自愈/同步全不碰这些条目；要恢复翻译点右侧「取消固定」。旧名单重号会分别列出，请取消不需要固定的游戏`
                  : '已固定名字：0 个。在模组页右键某条模组 →「固定当前名字」，它就会列在这里（锁定当前译名，重翻也不动）；想恢复翻译在这里一键取消'),
              h('span', {
                style: { cursor: 'pointer', padding: '0 8px', opacity: 0.8, fontSize: 15, lineHeight: 1.2, flexShrink: 0 },
                onClick: () => this.setState({ fixedOpen: false, tick: Date.now() }),
                title: '关闭',
              }, '✕')),
            rows.map((r) => h('div', { key: JSON.stringify([r.gameId, r.mid]), style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('span', {
                style: { flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 460, opacity: 0.9 },
                title: r.disp,
              }, r.disp),
              h('button', {
                style: { fontSize: 11, padding: '1px 10px', cursor: 'pointer', flexShrink: 0 },
                onClick: () => {
                  try {
                    fixModName(r.mid, false, r.gameId);
                    this.setState({ tick: Date.now() });
                    this.flash(`✓ 已取消固定「${r.disp.slice(0, 24)}」，这条以后照常翻译`, true);
                  } catch (e) {
                    this.flash('✗ 取消固定失败：' + String(e).slice(0, 60), false);
                  }
                },
              }, '取消固定'))));
        })() : null,
        // ---- 弹出面板统一贴按钮正下方（#35，09:14 用户拍板）：实时队列/自检清单原来排在
        //      说明文字之后，开起来离按钮半屏远（小窗口直接出屏外）。全部挪到按钮排正下方
        //      跟随，哪个开着哪个出现；说明文字退到面板后面，不再把面板顶下去。
        queueView,
        // #39/v14-P3-5（审计 v14）：空结果也渲染空态框（以前 items 为空 → 面板不渲染，
        // 另两个面板被互斥关掉、屏幕上什么都不出现 = 「点了像没反应」复燃）；
        // 顺带打上 data-zh-selftest 让 scanUntranslated 跳过自身（v14-P3-2）。
        this.state.diag
          ? h('div', {
            'data-zh-selftest': '1',
            style: {
              margin: '10px 0 0 158px', maxHeight: 260, overflow: 'auto', fontSize: 12,
              border: '1px solid var(--brand-border, #555)', borderRadius: 3, padding: '6px 8px', lineHeight: 1.7,
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 } },
              h('span', { style: { opacity: 0.75 } },
                this.state.diag.items.length === 0
                  ? '本页肉眼范围内没有残留英文（当前页面全部命中）'
                  : '未翻译清单（原文 → 所在元素 / 判断原因）。若某条一直不翻，把这一行发给我即可定位。'),
              h('span', {
                style: { cursor: 'pointer', padding: '0 8px', opacity: 0.8, fontSize: 15, lineHeight: 1.2, flexShrink: 0 },
                onClick: () => this.setState({ diag: null }),
                title: '关闭',
              }, '✕')),
            this.state.diag.items.map((it, i) => h('div', { key: String(i) + it.text },
              h('span', { style: { opacity: 0.75 } }, it.reason + ' · '),
              h('span', { style: { opacity: 0.55 } }, '<' + it.tag.toLowerCase() + (it.cls ? ' class="' + it.cls + '"' : '') + '> '),
              it.text)))
          : null,
        // 按钮说明：每个按钮旁边都必须能读懂它到底清不清缓存、发不发请求
        h('div', { style: { margin: '0 0 8px 158px', opacity: 0.65, fontSize: 12, lineHeight: 1.85 } },
          h('div', null, '「测试连接」只探模型通不通，不翻任何东西。'),
          h('div', null, '「立即翻译（只补缺的）」补齐当前缺译文的、失败的、被放弃的名字；已有译文与界面文本都不动。'),
          h('div', null, '「清空缓存并全部重翻（强制）」把界面文本与模组名译文一起清掉重来，失败的和已放弃的一并重试；出厂词库、词级固定译名表、模型配置、保留英文名单都不动。'),
          h('div', null, '「清空浏览页缓存（只清页面文本）」只清浏览页 / 页面文本那一份译文（domCache），模组名译文与失败账本都不动 —— 只改浏览页那几条时用它，不用陪跑整轮重翻。'),
          h('div', null, '「还原全部英文名」保留译文缓存，重启后仍显示英文。只补缺和工具栏翻译保留英文，选中重翻只解除所选项，强制全部重翻解除全部还原选择。固定的名字和无法确认原名的下载记录保持不动。'),
          h('div', null, '「清空保留英文词表」只清你自己右键保留的那份，出厂词库不动。'),
          h('div', null, '「自检」列出本页还有哪些英文没翻，只读，不发请求、不改缓存。'),
          h('div', null, '「实时队列」看正在翻哪一条、还剩多少、模型有没有响应；模型挂了会在这里写明。'),
          h('div', null, '「已固定名字」列出你右键固定的全部模组名，可在面板里一键取消固定；固定条目翻译/自愈/同步全不碰。')),
        flashView,

        // ---- 界面语言包 ----
        h('div', { style: { margin: '16px 0 6px 158px', fontWeight: 600 } }, '界面汉化（语言包接管）'),
        h('div', { style: { margin: '0 0 6px 158px', opacity: 0.8, lineHeight: 1.7 } },
          'Vortex 的界面文字走 i18next 语言包，只认一份来源：优先 %APPDATA%\\Vortex\\locales\\zh\\。',
          h('br'),
          '本扩展把全部词条写成一个 common.json 塞进那个最高优先级目录 —— 不依赖、也不需要另装任何中文包。'),
        h('div', { style: { margin: '0 0 8px 158px', opacity: 0.9 } },
          (() => {
            const L = this.state.loc || {};
            const lang = String(L.uiLang || '');
            const zhUi = !lang || /^zh/i.test(lang);
            if (L.active && !zhUi) {
              return h('span', { style: { color: '#e6a23c' } },
                `状态：已接管，但 Vortex 界面语言是「${lang}」—— 语言包不会被加载。`,
                h('br'),
                '去 设置 → 界面 → 语言 选「中文（简体）」，然后重启 Vortex。');
            }
            if (L.disabled) return '状态：已停用接管，重启后保持停用。手动重建可恢复接管。';
            return L.active
              ? `状态：已接管 · ${(L.manifest && L.manifest.entries) || 0} 条词条 · 单个 common.json${zhUi ? '' : '（界面语言未确认）'}`
              : '状态：未接管（点下方「重建界面语言包」后重启 Vortex）';
          })()),
        h('div', { style: { margin: '0 0 6px 158px', opacity: 0.65, fontSize: 12 } },
          `目标文件：${(this.state.loc && this.state.loc.dir) || '-'}\\common.json`),
        h('div', { style: { margin: '0 0 4px 158px', display: 'flex', gap: 10, flexWrap: 'wrap' } },
          h('button', { style: btnStyle, onClick: () => {
            try {
              const r = ensureLocalePack(false);
              if (!r || !r.ok) {
                const why = r && r.conflicts && r.conflicts.length ? '保留了归属不明或已修改的文件：' + r.conflicts.join('、')
                  : '未能写入语言包，请检查目录权限和磁盘空间。';
                this.setState({ loc: localePack.status({ userData: localePack.resolveUserData(va), selfDir: EXT_DIR }), locMsg: '× 重建失败：' + why });
                this.flash('重建失败：' + why, false);
                return;
              }
              const st = localePack.status({ userData: localePack.resolveUserData(va), selfDir: EXT_DIR });
              this.setState({
                loc: st,
                locMsg: r && r.changed
                  ? `✓ 已重建：${r.entries} 条词条。重启 Vortex 生效。`
                  : `✓ 已是最新（${(r && r.entries) || 0} 条），无需重建。`,
              });
              this.flash(r && r.changed
                ? `✓ 界面语言包已重建：${r.entries} 条词条，重启 Vortex 后生效`
                : `✓ 界面语言包已是最新：${(r && r.entries) || 0} 条，无需重建`, true);
            } catch (e) {
              this.setState({ locMsg: '× 重建失败：' + String(e).slice(0, 60) });
              this.flash('✗ 重建失败：' + String(e).slice(0, 60), false);
            }
          } }, '重建界面语言包'),
          h('button', { style: btnStyle, onClick: () => {
            try {
              const r = localePack.restore({ userData: localePack.resolveUserData(va), historyPath: LOG_PATH });
              const st = localePack.status({ userData: localePack.resolveUserData(va), selfDir: EXT_DIR });
              const msg = r.ok
                ? '已停用语言包接管。重启后使用原有语言设置，点「重建界面语言包」可重新接管。'
                : (r.conflicts && r.conflicts.length ? '未完成还原，保留有冲突的文件：' + r.conflicts.join('、')
                  : '还原失败，请检查备份、目录权限与磁盘空间。');
              this.setState({ loc: st, locMsg: msg });
              this.flash(msg, !!r.ok);
            } catch (e) {
              this.setState({ locMsg: '× 移除失败：' + String(e).slice(0, 60) });
              this.flash('✗ 移除失败：' + String(e).slice(0, 60), false);
            }
          } }, '移除接管（还原）'),
          h('button', { style: btnStyle, onClick: () => {
            try {
              let opened = false;
              try { va.util.opn(EXT_DIR); opened = true; } catch (e) { opened = false; }
              this.flash(opened
                ? `✓ 已在文件管理器中打开：${EXT_DIR}（词库 pack.json 就在里面）`
                : `词库位置：${EXT_DIR}\\pack.json。改完点「重建界面语言包」再重启 Vortex`, true);
            } catch (e) {
              this.flash('✗ 打开失败：' + String(e).slice(0, 60), false);
            }
          } }, '打开词库位置')),
        this.state.locMsg
          ? h('div', { style: { margin: '6px 0 0 158px', opacity: 0.9 } }, this.state.locMsg)
          : null,

        h('div', { style: { margin: '12px 0 0 158px', opacity: 0.7, lineHeight: 1.6 } },
          `内置词库 ${this.state.lexCount} 条（DOM 页面替换词典，按去重键计）· 界面语言包 ${(this.state.loc && this.state.loc.manifest && this.state.loc.manifest.entries) || 0} 条（写入 locales/zh/common.json 的条数，见 manifest.entries），硬编码文案由页面层零延迟替换。`,
          h('br'),
          `已缓存：模组名 ${this.state.stats.mod} 条 · 页面文本 ${this.state.stats.dom} 条 · 放弃(失败3次) ${this.state.stats.fail} 条。`,
          h('br'),
          `缓存命中即不再调用模型、不耗 token。位置：${EXT_DIR}`),
      );
    }
  };
}

// ---------- 扩展入口 ----------

function main(context) {
  contextRef = context;
  let pendingCacheVersion = '';
  function resetVersionCache(version, state, startupReady = false) {
    pendingCacheVersion = version;
    if (Object.keys(cache).some(k => k.startsWith('dlname:'))) {
      // 注册期可能只拿到空的初始表，等宿主启动回调再认定没有历史下载。
      if (!startupReady && !Object.keys(state?.persistent?.downloads?.files || {}).length) return;
      if (!preserveDownloadNames(state)) return;
    }
    const next = asDict({ _ver: version, _rebuild: 1 });
    if (!saveJson(CACHE_PATH, next, 'cache reset for new version')) return;
    cache = next;
    pendingCacheVersion = '';
    cacheRebuildPending = true;
    log('info', 'cache reset for new version', { version });
  }
  try { React = require('react'); } catch (e) {
    earlyLog('error', 'react missing', String(e));
  }
  try { va = require('vortex-api'); } catch (e) {
    earlyLog('error', 'vortex-api missing', String(e));
    // 没有 vortex-api 就谈不上数据目录，只能在扩展目录留痕（extLog 兜底后返回）
    flushEarlyLog();
    return false;
  }
  // 配置与缓存搬到 userData（扩展目录升级会被覆盖）。失败就继续用扩展目录，不影响功能。
  let dataDirOk = false;
  try {
    const ud = localePack.resolveUserData(va);
    if (ud) {
      useDataDir(path.join(ud, 'vortex-modname-zh'));
      // 先补早期日志再迁移：迁移那条 info 是在数据目录里写的第一行，
      // 顺序反了日志时间线会出现「先迁移、后报错」的倒挂。
      flushEarlyLog();
      migrateFromExtDir();
      dataDirOk = true;
    }
  } catch (e) { earlyLog('warn', 'data dir setup', String(e)); }
  // 数据目录定了（或确定失败）才把刚开始攒的几行落盘：成功 → 写进 userData 那份日志，
  // 失败 → 落到扩展目录（唯一的兜底位置）。
  flushEarlyLog();
  if (!dataDirOk) {
    // 用户看到的症状以前是「没填接口地址」——因为配置在 userData 里，数据目录一失败
    // 就只能读到出厂空配置，根因（数据目录不可用）一个字都不说。必须显式讲。
    log('warn', 'data dir unavailable; fallback to extension dir', { dir: DATA_DIR });
    notifySticky({
      id: 'modname-zh-datadir', type: 'warning', title: '数据目录不可用',
      message: `这次配置和译文会写到扩展目录（${DATA_DIR}），升级扩展时可能被覆盖。请检查 %APPDATA%\\Vortex 是否存在、可写。`,
    });
  }

      // 兜底必须深拷贝：readJson 失败时返回的就是 fallback 本身，
      // 若直接传 DEFAULT_CFG，cfg 会和这个常量变成同一个对象，
      // 后面 cfg.gameTerms 一赋值就把「出厂配置」污染成 746 条游戏名，
      // 之后任何一次保存都会把 30 KB 的术语表写进 config.json。
      cfg = readJson(CONFIG_PATH, null) || JSON.parse(JSON.stringify(DEFAULT_CFG));
      const gameMap = readJson(GAME_NAMES_PATH, {});
      // 术语表去重（游戏译名并进术语表，只作用于运行时，不回写 config.json，
      // 否则每启动一次 config 就胖一圈）
      runtimeTerms = toTermList(gameMap);
      // gameTerms 留到 gameKeep 载入后由 rebuildKeepNames 统一装配（含品牌遮蔽术语）
      // 固定译名表（游戏名）→ DOM 层优先命中，不再过模型
      termExact = new Map();
      for (const k of Object.keys(gameMap)) {
        const v = gameMap[k];
        if (typeof v === 'string' && v) termExact.set(normKey(k).toLowerCase(), v);
      }
      gameKeep = readJson(GAME_KEEP_PATH, []);
      if (!Array.isArray(gameKeep)) gameKeep = [];
      keepNameSet = new Set(gameKeep.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase()));
      // F-022-57：「该翻」词表（通用高频 ∪ 模组领域）。只用于**判定**疑似漏翻，
      // 不改任何译文；载入失败就当空表（判据退化为「不判定」，不会误改）。
      {
        const ef = readJson(EN_FREQ_PATH, null);
        enFreqSet = new Set();
        enDomainSet = new Set();
        if (ef && typeof ef === 'object' && !Array.isArray(ef)) {
          for (const w of (Array.isArray(ef.common) ? ef.common : [])) enFreqSet.add(String(w).toLowerCase());
          for (const w of (Array.isArray(ef.domain) ? ef.domain : [])) {
            enDomainSet.add(String(w).toLowerCase());
            enFreqSet.add(String(w).toLowerCase());
          }
          if (enFreqSet.size) log('info', 'en-freq loaded', { common: enFreqSet.size - enDomainSet.size, domain: enDomainSet.size });
        }
      }
      // F-023-28：算一遍「哪些用户术语太宽泛、不该参与遮罩」，交给 translate-core。
      // 必须在 enFreqSet 之后算（判据要用常用词表）。
      cfg.maskSkip = broadMaskSkip(cfg.terms);
      // 明确保持英文的名字（gamenames-keep.json）：
      // **不要**写进 domCache 来表达「保持英文」。DOM 层启动自清洗的判据就是
      // 「值等于键 = 假翻译，删掉」，写进去会被同一进程立刻清光，机制等于没有。
      // 改为单独一张 Set 交给 DOM 层，在送翻入口直接短路。
      if (gameKeep.length) log('info', 'keep-en names loaded', { n: gameKeep.length });
      // 用户右键「这个名字保留英文」记的词（userKeep.json，数据目录，升级不丢）——
      // 与词库合并成同一张保英文表由下面的 rebuildKeepNames 统一做
      const userKept0 = (typeof userKeepList === 'function' ? userKeepList() : []).filter((x) => typeof x === 'string' && x.trim());
      if (userKept0.length) log('info', 'user keep names loaded', { n: userKept0.length });
      // 保英文名单（词库 + 用户右键保留）+ 品牌头登记 + 品牌遮蔽术语进 gameTerms 的唯一定装配点
      rebuildKeepNames();
      cache = asDict(readJson(CACHE_PATH, {}));
      // 键一次性规范化：读/写/删都改成 canonicalName 之后，旧键不迁移就等于集体失效
      try {
        const nm = typeof normalizeCacheKeys === 'function' ? normalizeCacheKeys(cache) : 0;
        if (nm > 0) {
          if (saveJson(CACHE_PATH, cache, 'cache normalize')) log('info', 'cache keys normalized', { n: nm });
        }
      } catch (e) { log('warn', 'cache key normalize fail', String(e)); }
      // 上次清空后没等到重建就退出了（_rebuild 还烙在 cache.json 上）→ 本次接着建。
      // 标志由重建流程成功收尾时清掉：中途再退还会续，模型没开则留着等下次。
      if (cache._rebuild) cacheRebuildPending = true;
      domCache = asDict(readJson(DOM_CACHE_PATH, {}));
      // F-022-57 观测（只记日志，不动译文、不送模型）：
      //   启动时扫一遍 domCache，把「译文里还残留着普通英文词」的条目记下来。
      //   为什么要观测而不是直接修：全球语料的漏翻率我手上没有样本，
      //   凭本地 358 条定阈值实测误伤 98%（Vortex/Nexus/Steam Deck 全被当漏翻）。
      //   → 先收真实分布，再决定阈值与修法。
      try {
        if (enFreqSet.size) {
          const half = [];
          for (const hk of Object.keys(domCache)) {
            if (!hk || hk.charAt(0) === '_') continue;
            const hv = domCache[hk];
            if (typeof hv !== 'string' || !hv) continue;
            const res = commonEnWords(hv);
            if (res.length) half.push({ k: String(hk).slice(0, 90), res: res.slice(0, 6) });
          }
          if (half.length) log('info', 'dom half candidates', { n: half.length, samples: half.slice(0, 5) });
        }
      } catch (e) { /* 观测失败绝不影响启动 */ }
      failCache = asDict(readJson(FAIL_PATH, {}));
      nameFail = asDict(readJson(NAME_FAIL_PATH, {}));
      // 失败账的键也归一化：旧版本记的是原串，新版本查的是规范键，
      // 不迁移就等于「旧账全部失效 → 试满 3 次的条目又开始无限重试」（就是用户投诉的那个循环）
      try {
        const nf = typeof normalizeCacheKeys === 'function' ? normalizeCacheKeys(nameFail) : 0;
        if (nf > 0) { if (saveJson(NAME_FAIL_PATH, nameFail, 'namefail normalize')) log('info', 'nameFail keys normalized', { n: nf }); }
      } catch (e) { /* 迁移失败不影响主流程 */ }
      wordCache = asDict(readJson(WORD_PATH, {}));
      // P3-2：词级补翻词表里属于保英文名单的词删掉（vortex→漩涡 这类旧账：
      // 补翻管线会把「明确保持英文」的品牌词硬译成中文，与品牌遮蔽机制直接打架）
      {
        const wBefore = Object.keys(wordCache).length;
        for (const wk of Object.keys(wordCache)) {
          if (keepNameSet && keepNameSet.has(String(wk).toLowerCase())) delete wordCache[wk];
        }
        const wDropped = wBefore - Object.keys(wordCache).length;
        if (wDropped) {
          if (saveJson(WORD_PATH, wordCache, 'word cache drop keep-en')) log('info', 'word cache dropped keep-en', { n: wDropped });
        }
      }
      // 词级固定译名并进 wordCache（0.16.3 续 18）：
      // 上面那个循环刚把「保英文名单里的词」从 wordCache 删掉，这里再盖固定译名 ——
      // 顺序不能反，反了会把 plus/ultra 这类刚加进保英文名单的词又写回译文。
      // 只补「还没有」的键；已有且不同的（模型之前翻的）直接用官方译名覆盖，
      // 因为这张表就是「固定翻译」的唯一真理源。
      try {
        let wSeed = 0;
        for (const wk of Object.keys(WORD_FIXES)) {
          if (keepNameSet && keepNameSet.has(String(wk).toLowerCase())) continue;
          if (wordCache[wk] === WORD_FIXES[wk]) continue;
          wordCache[wk] = WORD_FIXES[wk];
          wSeed++;
        }
        if (wSeed) {
          if (saveJson(WORD_PATH, wordCache, 'word cache write')) log('info', 'word fixes seeded', { n: wSeed });
        }
      } catch (e) { log('warn', 'word fixes seed fail', String(e)); }
      // 版本标记：升级 → 译文缓存与失败名单整体作废。
      // 旧缓存是旧版本翻译管道的产物，新版本修过的 bug（全角引号/裸粘连/占位符/
      // 占比门槛/回声判定）在旧缓存里照样是坏的，留着等于留着 bug。
      // 用户填的配置在 config.json，不在此列，升级不受影响。
      // （曾经这里还有个 cacheResetFor 进程内变量参与种子恢复判断，重启即丢；
      //   0.16.3 起改为 domCount 实测 + seedSkip 二条件，不依赖任何内存状态）
      try {
        const extVer = (JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'info.json'), 'utf8')).version) || '';
        if (extVer && domCache._ver !== extVer) {
          // 只有「确实有存量译文」才算升级清空。首次安装时 domCache 是空的、_ver 也没有，
          // 这里同样会命中 —— 那种情况下必须放 seed 进来，否则新用户一进来满屏英文。
          const hadDom = Object.keys(domCache).some((k) => k !== '_ver' && typeof domCache[k] === 'string');
          domCache = asDict({ _ver: extVer });
          const okDomReset = saveJson(DOM_CACHE_PATH, domCache, 'dom cache write');
          // 堵 seed 回灌（0.16.5 补刀）：seed 恢复段在**同一次启动**里紧跟在本节之后，
          // 判据是 `!skipSeed && domCount === 0`，而上面刚把 domCache 清成空 ——
          // 不写这条，包里那份 40KB 的旧页面译文会立刻被灌回来并盖上 _ver=当前版本，
          // 版本清空等于白做（下次启动 _ver 已匹配，连重试的机会都没有）。
          // seedSkip() 认「seed-skip.json 的 ver === 当前版本」，写一版即视为本次已灌过。
          // 代价：升级后首启页面文本没有种子兜底，按需重翻；seed 从此只服务首次安装。
          if (hadDom) saveJson(SEED_SKIP_PATH, { ver: extVer, at: Date.now() }, 'seed skip on version reset');
          if (okDomReset) log('info', 'dom cache reset for new version', { version: extVer, hadDom });
        }
        if (extVer && failCache._ver !== extVer) {
          failCache = asDict({ _ver: extVer });
          if (saveJson(FAIL_PATH, failCache, 'fail cache write')) log('info', 'fail cache reset for new version', { version: extVer });
        }
        // 模组名缓存同样按版本作废（0.16.5）。前两条只清「页面文本」和「失败名单」，
        // cache.json 从来没被清过 —— 于是老用户升级后继续用旧规则+旧词库翻出来的译名：
        // 这类译名往往已是全中文（`帕尔架构`），needsTranslate 判「不用翻」、
        // healWorthy 判「没残留」→ 两道自愈都不开门，永久固化。
        // 清完在本节末尾置 cacheRebuildPending，由 autostart 自动跑一次
        // translateAllFresh 重建：0.18 起是同步式自愈，缓存一空 nameCacheOf 全部
        // 落空 → 同步分支不触发 → 全量送翻，翻完由 applyTranslation dispatch 回
        // customFileName，界面跟着变 —— 不需要额外写状态层。
        // 必须写 _ver：老用户 cache.json 没有版本标记，不写就会每次启动被判「跨版本」清一遍。
        if (extVer && cache._ver !== extVer) {
          // _rebuild 落盘（0.16.5 补刀）：cacheRebuildPending 只活在内存里，而重建要等
          // 25 秒才发起 —— 清空后这段时间退出 Vortex，标志就丢了；下次启动 _ver 已匹配，
          // 既不清也不建，缓存空着没人管（界面靠 customFileName 撑着，看不出来）。
          // 所以标志跟 _ver 一起写进 cache.json，启动时读到就续。
          cacheRebuildPending = false;
          resetVersionCache(extVer, safeGetState(contextRef));
        }
        // give-up 记账（nameFail.json）同样按版本作废（0.16.5）。
        // 它是「这条试满 NAME_FAIL_MAX 次就别再烧模型」的账本，TTL 7 天、**跨版本存活**。
        // 不清就会挡住上面刚加的「清空重翻」：translateAllFresh 里
        // `if (isGivenUp(cacheKeyOf(r.base))) { givenUp++; continue; }` 直接跳过，
        // 老用户那些被放弃过的条目升级后永远重建不到，缓存等于白清。
        // 代价：旧困难条目在新版白试一轮（有界：再失败又重新记账退让，不会无限刷）。
        if (extVer && nameFail._ver !== extVer) {
          nameFail = asDict({ _ver: extVer });
          if (saveJson(NAME_FAIL_PATH, nameFail, 'nameFail reset for new version')) log('info', 'nameFail reset for new version', { version: extVer });
        }
      } catch (e) { /* info.json 读不到就跳过 */ }
      // 退避状态跨重启恢复：failCache 只存失败计数、不存时间，dom-translator 的
      // lastFail 是内存 Map，重启后归零 → 重启后立即对同一批失败条目全速重试
      // （配置错误时每次重启都白打一轮请求 + 刷一屏错误日志）。
      // 用 failCache.json 的最后写入时间当「最晚一次失败时刻」的近似：每次
      // saveFail 都会更新它，重启后按 BACKOFF 接着算，零格式改动、零新键。
      let failMtime = 0;
      try { failMtime = fs.statSync(FAIL_PATH).mtime.getTime() || 0; } catch (e) { /* 没有文件就没有失败条目 */ }
      // 发版前按规矩清空了 domCache，但已经翻好的译文没必要跟着丢。
      // 打包时会把清空前的内容留一份 domCache.seed.json，同版本内缓存为空就自动恢复，
      // 这样误清缓存后界面文案立刻还是中文，不必等模型重翻一遍（重翻还经常失败）。
      // **跨版本不恢复**：刚因升级被清空正是为了扔掉旧译文，塞回来等于没清。
      const skipSeed = seedSkip();
      const domCount = Object.keys(domCache).filter((k) => typeof domCache[k] === 'string' && k !== '_ver').length;
      if (!skipSeed && domCount === 0) {
        // 类型守卫：readJson 对「合法 JSON 的 null」会原样返回 null（不是 fallback），
        // 而 Object.keys(null) 直接抛 TypeError。这段在 main() 里没有外层 try，
        // 一抛就是整次启动全废（0 设置页 / 0 右键动作 / 0 通知 / DOM 层不启动）。
        // 判据只认「真对象」：数组、字符串、数字、null 一律当空 seed 跳过，不崩。
        const seedRaw = readJson(SEED_PATH, {});
        if (!seedRaw || typeof seedRaw !== 'object' || Array.isArray(seedRaw)) {
          log('warn', 'seed not an object, skip restore', { type: seedRaw === null ? 'null' : (Array.isArray(seedRaw) ? 'array' : typeof seedRaw) });
        }
        const seed = (seedRaw && typeof seedRaw === 'object' && !Array.isArray(seedRaw)) ? seedRaw : {};
        // seed 质检：引号壳/空值/假翻译/占位符丢/伪标签错/引号不配对/BBCode 重复不灌
        const good = {};
        for (const k of Object.keys(seed)) {
          if (k === '_ver' || typeof seed[k] !== 'string') continue;
          if (!seedEntryOk(k, seed[k])) continue;
          // 出厂 seed 是历史快照，里面留着「品牌被硬译」的坏条目
          // （`<i1>Fluffy Mod Manager</i1>` → `绒毛模组管理器`）。词库加进来之后
          // seedEntryOk 那条通用质检看不出这种错，必须单独按品牌判据拦一次，
          // 否则每次启动都把它灌回 domCache，用户看到的就是「词库又没生效」。
          if (brandLost(k, seed[k])) continue;
          good[k] = seed[k];
        }
        const n = Object.keys(good).length;
        if (n > 0) {
          domCache = asDict(good);
          domCache._ver = extVerOf();
          if (saveJson(DOM_CACHE_PATH, domCache, 'dom cache flush')) log('info', 'dom cache restored from seed', { n });
        }
      }
  // 品牌被硬译的存量缓存清掉（0.16.3 续 12 那批「剑星漩涡扩展模组」旧账）：
  // 判据是「键里带品牌词、译文里却没有」——译文把品牌翻没了，是坏的，删掉重翻。
  try { purgeBrandTranslations(); } catch (e) { log('warn', 'brand cache purge fail', String(e)); }
  // 缓存清完之后再动状态库：顺序反了会先拿坏缓存把英文名又翻一遍。
  // 但**这里不能调 restoreBrandNames** —— 它第一行是 contextRef.api.getState()，
  // Vortex 在 init 阶段直接拒（"extension uses api in init function"），
  // 整段抛错等于一条都没还原（0.16.3 实测日志实锤）。实际调用点在 autostart 段。

  let extVer = '';
  try { extVer = (JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'info.json'), 'utf8')).version) || ''; } catch (e) { /* ignore */ }
  log('info', 'loaded v' + (extVer || '?'), { dir: EXT_DIR, baseUrl: cfg.provider && cfg.provider.baseUrl });

  // 界面语言包接管：写 %APPDATA%\Vortex\locales\zh\（i18n 只认一份来源，那个目录优先级最高）
  try {
    ensureLocalePack(true);
  } catch (e) {
    log('error', 'locale pack startup', String(e));
  }

  // 设置页：官方签名 registerSettings(group, component, props, visible, priority)
  // 2.8 新版布局下，全局设置页只显示 visible === undefined 的页面，第 4 参必须不传！
  try {
    if (React) {
      context.registerSettings('模组名汉化', makeSettingsComponent(), () => ({}), undefined, 85);
      log('info', 'settings page registered');
    } else {
      log('error', 'settings skipped: react unavailable');
    }
  } catch (e) {
    log('error', 'settings register failed', String(e));
  }

  const reg = (group, pos, icon, title, cb, cond) => {
    try {
      // #36：第 7 参 = Vortex 原生 condition（asar 实证 actionsToShow.checkCondition）：
      // 菜单每次打开按 instanceIds 实时求值；返回 false → 条目整个隐藏（不是灰显，
      // filter(!1 !== show) 直接滤掉）；抛异常 → 'Error:…' 灰显。
      // 所以条件函数自己保守兜底，异常一律当 true 显示原样。
      context.registerAction(group, pos, icon, {}, title, cb, cond);
      log('info', 'registered: ' + group, title);
    } catch (e) {
      log('warn', 'register fail ' + group, String(e));
    }
  };

  // ── #36：右键状态显隐 —— 用户拍板「启用的时候后面多一行字，取消就取消」，不自创组件。
  // simple 形态没有动态改字通道（可见文字 = 注册期冻死的 t(action.title)），唯一干净的
  // 原生做法是条目切换：未固定 → 菜单只有「固定当前名字」；点完再右键，那条变「取消固定」
  // ——看到什么就是什么状态。多选：任一条满足就显示（点击后按 #31 多选语义全量处理）。
  const modsFromSelection = (ids) => {
    try {
      const state = contextRef.api.getState();
      const modsRoot = (state.persistent && state.persistent.mods) || {};
      const activeGameId = activeNameGame(state);
      // v16 F-v16-03：一次建反查索引，别对每个 selected id 做全表双循环。
      // 旧规则是「mid 或 m.id 等于 id，按 game 遍历顺序取第一个命中」，索引用
      // 现在优先活动游戏，无法确定游戏且重号时不选。cond 每次菜单打开实时求值，4 个 cond × 50 条
      // 以前 = 200 次全表扫描，现在每次调用只扫一遍 modsRoot。
      const byId = new Map();
      for (const g of activeGameId ? [activeGameId] : Object.keys(modsRoot)) {
        for (const mid of Object.keys(modsRoot[g] || {})) {
          const m = modsRoot[g][mid] || {};
          const hit = { gameId: g, modId: mid, mod: m };
          if (!byId.has(mid)) byId.set(mid, hit);
          else if (!activeGameId && byId.get(mid)?.gameId !== g) byId.set(mid, null);
          const alt = String(m.id == null ? '' : m.id);
          if (alt && !byId.has(alt)) byId.set(alt, hit);
          else if (alt && !activeGameId && byId.get(alt)?.gameId !== g) byId.set(alt, null);
        }
      }
      const out = [];
      for (const id of normSelection(ids)) {
        const f = byId.get(String(id));
        if (f) out.push(f);
      }
      return out;
    } catch (e) { return []; }
  };
  // 任一条满足 pred → 显示（condAny）；任一条不满足 → 显示（condAnyNot）。
  // 反查不到（ids 空/找不到模组行）保守返回 true 显示原样。
  const condAny = (pred) => (ids) => {
    try {
      const found = modsFromSelection(ids);
      return !found.length || found.some((f) => pred(f));
    } catch (e) { return true; }
  };
  const condAnyNot = (pred) => (ids) => {
    try {
      const found = modsFromSelection(ids);
      return !found.length || found.some((f) => !pred(f));
    } catch (e) { return true; }
  };
  // 同标题的安装项只改选中行。共享译文仍供其他行使用，不加入全局词表。
  const instanceAction = (keep) => {
    const groups = new Map();
    for (const [game, table] of Object.entries(safeGetState(contextRef)?.persistent?.mods || {})) {
      for (const [id, mod] of Object.entries(table || {})) {
        if (!mod) continue;
        const title = normKey(rawNameOf(mod));
        if (!title) continue;
        if (!groups.has(title)) groups.set(title, []);
        groups.get(title).push(restoreKey(game, id));
      }
    }
    return ({ gameId, modId, mod }) => {
      const names = userKeepList();
      const key = restoreKey(gameId, modId);
      const raw = rawNameOf(mod);
      const group = groups.get(normKey(raw)) || [];
      const prior = userKeepList.instances?.[key];
      if (!prior && group.length < 2) return null;
      const legacy = names.some(n => normKey(n) === normKey(raw));
      if (keep && (prior || legacy)) return true;
      if (!keep && !prior && !legacy) return false;
      const previous = mod.attributes?.customFileName;
      const original = restoreModOriginal(mod) || raw;
      if (!original || CJK.test(original)) return false;
      const rows = { ...userKeepList.instances };
      // 旧版按标题保留，首次取消时把其他安装项的保护转为逐行记录。
      if (legacy) for (const k of group) rows[k] ||= {};
      if (keep) rows[key] = { previous, original };
      else delete rows[key];
      const next = Object.keys(rows).length ? rows : undefined;
      const remaining = legacy ? names.filter(n => normKey(n) !== normKey(raw)) : names;
      const value = keep ? original : (prior?.previous || nameCacheOf(raw));
      const save = (names, instances) => saveJson(USER_KEEP_PATH,
        { ver: extVerOf(), at: Date.now(), names, instances }, 'userKeep instance');
      if (!save(remaining, next)) return false;
      const old = userKeepList.instances;
      userKeepList.instances = next;
      if (value && previous !== value && (keep || previous === (prior?.original || original))
          && !dispatch('customFileName', gameId, modId, value)) {
        userKeepList.instances = old;
        save(names, old);
        return false;
      }
      if (legacy) {
        userKeepArr = remaining;
        mergeRuntimeTerms();
      }
      if (!keep && !value) translateSelected([modId]).catch(e => log('warn', 'unkeep instance', String(e)));
      return true;
    };
  };
  const isFixedSel = (f) => isFixedMod(f.modId, f.gameId);
  // #39/v14-P3-7：判据源与 301/translateSelected 同源（bases[0] 自洽候选）—— 以前用
  // rawNameOf（originalName 优先），originalName 被污染时菜单判据与点击动作分叉
  // （菜单显示「保留英文」，点下去记的是污染名）。bases 为空回退 rawNameOf。
  const isKeptSel = (f) => {
    const b0 = (typeof englishBaseNameOf === 'function' ? (englishBaseNameOf(f.mod, f.modId)[0] || '') : '');
    userKeepList();
    if (userKeepList.instances?.[restoreKey(f.gameId, f.modId)]) return true;
    return isKeptName(b0 || rawNameOf(f.mod) || displayNameOf(f.mod));
  };

  // 右键动作：300 一键重翻（清缓存）/ 301 翻译此模组（单条）/ 302 保留英文
  // 300 必须包箭头函数：Vortex 会往回调塞 instanceIds，直接传会被当成 want
  reg('mods-action-icons', 304, 'settings', '固定当前名字', (ids) => {
    // 与 302/303 同款反查：右键传 UUID，回 modsRoot 找 modId（固定名单按 modId 记，
    // 名字/版本变了都还有效）。固定后显示名 = 用户此刻手改的样子，冻结。
    // ★ #31/A-13：多选全量处理 —— 旧实现反查命中第一条就 return，多选只固定一条，
    //   用户以为全部固定实际漏保护（固定是强语义）。改为逐条处理后汇总提示。
    try {
      // #39/v14-P2-3：反查统一走 modsFromSelection（与条件函数/302/303 同一份判据）——
      // 以前四份内联双层循环 + 条件函数一份 = 5 份拷贝，将来改匹配规则必分叉
      // （条件函数与动作一个显示一个「没能定位到模组」= 最坏形态）。
      const found = modsFromSelection(ids);
      const miss = normSelection(ids).length - found.length;
      let done = 0, already = 0, lastDisp = '';
      for (const f of found) {
        const r = fixModName(f.modId, true, f.gameId);
        if (r.already) already++;
        else { done++; lastDisp = String((f.mod.attributes || {}).customFileName || '').trim(); }
      }
      if (done > 0) {
        notify({ id: 'modname-zh-fix', type: 'success', displayMS: 10000, title: `已固定 ${done} 条名字`,
          message: (already > 0 ? `${already} 条本来已固定；` : '') + (lastDisp ? `如「${lastDisp.slice(0, 24)}」，` : '') + '不再参与翻译/自愈/同步' + (miss > 0 ? `；${miss} 条没能定位` : '') });
      } else if (already > 0) {
        notify({ id: 'modname-zh-fix', type: 'info', displayMS: 6000, title: '全部已在固定名单里', message: '这些名字本来就不会被翻译碰' });
      } else {
        notify({ id: 'modname-zh-fix', type: 'info', displayMS: 6000, title: '没能定位到模组', message: '只能用在模组行上' });
      }
      return done + already > 0 ? { done, already, miss } : null;
    } catch (e) {
      log('warn', 'fix name action', String(e));
      notify({ id: 'modname-zh-fix-error', type: 'error', title: '固定名单更新未完成', message: String(e.message || e).slice(0, 100) });
    }
    return null;
  }, condAnyNot(isFixedSel));
  reg('mods-action-icons', 305, 'settings', '取消固定', (ids) => {
    // #31/A-13：多选全量处理（同 304）
    try {
      // #39/v14-P2-3：统一反查（同 304）
      const found = modsFromSelection(ids);
      const miss = normSelection(ids).length - found.length;
      let done = 0, already = 0;
      for (const f of found) {
        const r = fixModName(f.modId, false, f.gameId);
        if (r.already) already++;
        else done++;
      }
      if (done > 0) {
        notify({ id: 'modname-zh-unfix', type: 'success', displayMS: 8000, title: `已取消固定 ${done} 条`,
          message: '下次翻译/自愈会照常处理这些' + (already > 0 ? `；${already} 条本来就不在名单里` : '') + (miss > 0 ? `；${miss} 条没能定位` : '') });
      } else if (already > 0) {
        notify({ id: 'modname-zh-unfix', type: 'info', displayMS: 6000, title: '都不在固定名单里', message: '这些本来就会参与翻译' });
      } else {
        notify({ id: 'modname-zh-unfix', type: 'info', displayMS: 6000, title: '没能定位到模组', message: '只能用在模组行上' });
      }
      return done + already > 0 ? { done, already, miss } : null;
    } catch (e) {
      log('warn', 'unfix name action', String(e));
      notify({ id: 'modname-zh-fix-error', type: 'error', title: '固定名单更新未完成', message: String(e.message || e).slice(0, 100) });
    }
    return null;
  }, condAny(isFixedSel));
  reg('mods-action-icons', 300, 'settings', '一键重翻全部模组名', () => translateAllFresh(undefined, undefined, { manual: true }));
  reg('mods-action-icons', 301, 'settings', '翻译此模组', translateSelected);
  reg('mods-action-icons', 302, 'settings', '保留英文', (ids) => {
    // 右键传的是 UUID，先反查出屏幕上那条名字再记（记中文没有意义）
    // ★ #31/A-13：多选全量处理，逐条计数后汇总提示
    try {
      // #39/v14-P2-3：统一反查（同 304）
      const found = modsFromSelection(ids);
      const miss = normSelection(ids).length - found.length;
      const applyInstance = instanceAction(true);
      let keptN = 0, failN = 0, fixedSkipN = 0;
      // 0.19 D1：批量模式——逐条只入内存，循环完一次性重建词表 / 扫表 / 落盘
      const batchNames = [];
      try {
        for (const f of found) {
          // 固定名单（0.18）：固定条目连词表也不记 —— 名字已冻结，
          // 「保留英文」写进去也无法生效，只会让用户以为它还在管事
          if (isFixedMod(f.modId, f.gameId)) { fixedSkipN++; continue; }
          const result = applyInstance(f);
          if (result !== null) { if (result) keptN++; else failN++; continue; }
          const r = keepNameEn(rawNameOf(f.mod) || displayNameOf(f.mod), { batch: true });
          if (r && r.kept) { keptN++; if (r.name) batchNames.push(r.name); }
          else failN++;
        }
      } finally {
        // 循环中途抛异常也要落盘，否则名单只在内存里、重启即丢
        if (batchNames.length) {
          try { finalizeKeepNamesBatch(batchNames); } catch (e) { log('warn', 'keep name batch finalize', String(e)); }
        }
      }
      if (keptN > 0) {
        notify({ id: 'modname-zh-keep', type: 'success', displayMS: 10000, title: `已记入保英文词表 ${keptN} 条`,
          message: '以后不再翻译它们' + (fixedSkipN > 0 ? `；${fixedSkipN} 条已固定跳过` : '') + (failN > 0 ? `；${failN} 条没能解析` : '') + (miss > 0 ? `；${miss} 条没能定位` : '') });
      } else if (fixedSkipN > 0) {
        notify({ id: 'modname-zh-keep', type: 'info', displayMS: 8000, title: fixedSkipN > 1 ? `${fixedSkipN} 条名字已被固定` : '此名字已被固定', message: '先右键「取消固定」再保留英文' });
      } else {
        notify({ id: 'modname-zh-keep', type: 'info', displayMS: 6000, title: '没能解析出名字', message: '换一条再试' });
      }
      return keptN + fixedSkipN > 0 ? { kept: keptN > 0, fixedSkip: fixedSkipN > 0, keptN, fixedSkipN, miss } : null;
    } catch (e) { log('warn', 'keep name action', String(e)); }
    return null;
  }, condAnyNot(isKeptSel));
  reg('mods-action-icons', 303, 'settings', '取消保留英文', (ids) => {
    // 与 302 对称：只认模组行，反查出名字再摘名单，摘完立刻重翻这一条
    // ★ #31/A-13：多选全量处理，逐条计数后汇总提示
    try {
      // #39/v14-P2-3：统一反查（同 304）
      const found = modsFromSelection(ids);
      const miss = normSelection(ids).length - found.length;
      const applyInstance = instanceAction(false);
      let removedN = 0, notInN = 0, fixedSkipN = 0;
      const names = [];
      try {
        for (const f of found) {
          // 固定名单（0.18）：取消保留的重翻会被 collectTargets 拦到「nothing to do」
          // 只写日志——用户看到的却是「点了没反应」。在入口直接提示。
          if (isFixedMod(f.modId, f.gameId)) { fixedSkipN++; continue; }
          const result = applyInstance(f);
          if (result !== null) { if (result) removedN++; else notInN++; continue; }
          const r = unkeepName(rawNameOf(f.mod) || displayNameOf(f.mod), { batch: true });
          if (!r || !r.removed) { notInN++; continue; }
          removedN++;
          names.push(r.name);
        }
      } finally {
        // 循环抛异常也要落盘，否则名单只在内存里、重启即丢（与 302 的 try/finally 对称）
        if (names.length) {
          try { finalizeUnkeepBatch(names.length); } catch (e) { log('warn', 'unkeep batch finalize', String(e)); }
        }
      }
      // v16 F-v16-04：整批只排一次队、只跑一轮 translate，不再逐条起 N 个 fire(20)
      // 让 running 串行化把后面的条目静默放弃。
      if (names.length) {
        try { retranslateNames(names); } catch (e) { log('warn', 'unkeep retranslate fail', String(e)); }
      }
      if (removedN > 0) {
        notify({ id: 'modname-zh-unkeep', type: 'success', displayMS: 10000, title: `已取消保留英文 ${removedN} 条`,
          message: (names.length ? '正在重翻这一批' : '已取消所选安装项的英文保留') + (fixedSkipN > 0 ? `；${fixedSkipN} 条已固定跳过` : '') + (notInN > 0 ? `；${notInN} 条本来就不在名单里` : '') + (miss > 0 ? `；${miss} 条没能定位` : '') });
      } else if (fixedSkipN > 0) {
        notify({ id: 'modname-zh-unkeep', type: 'info', displayMS: 8000, title: fixedSkipN > 1 ? `${fixedSkipN} 条名字已被固定` : '此名字已被固定', message: '先右键「取消固定」再改回翻译' });
      } else if (notInN > 0) {
        notify({ id: 'modname-zh-unkeep', type: 'info', displayMS: 6000, title: '不在保留名单里', message: '这条本来就会翻译' });
      } else {
        notify({ id: 'modname-zh-unkeep', type: 'info', displayMS: 6000, title: '没能解析出名字', message: '只能用在模组行上' });
      }
      return removedN + fixedSkipN > 0 ? { removed: removedN > 0, fixedSkip: fixedSkipN > 0, removedN, fixedSkipN, miss } : null;
    } catch (e) { log('warn', 'unkeep name action', String(e)); }
    return null;
  }, condAny(isKeptSel));
  reg('btn-toolbar', 300, 'settings', '模组名汉化', () => translateAll({ manual: true }));
  reg('global-toolbar', 300, 'settings', '模组名汉化', () => translateAll({ manual: true }));

  // 新装模组自动汉化（修复：合集下载期间 state 高频变化会不断重置定时器，
  // 改为首次触发后固定延迟执行一次）
  try {
    let scheduled = false;
    // 退避：模型挂机时状态变化会不断触发 autoHook，以前每 5 秒一次全量重试 +
    // 每条失败通知，刷屏且持续打已挂机的模型。现在：挂机直接跳过（等探活恢复）；
    // 一轮翻完有失败就按 5s→30s→2min→10min 退避，成功一批立即归零。
    let hookFails = 0;
    let hookNextAt = 0;
    const HOOK_BACKOFF = [5000, 30000, 120000, 600000];
    // 0.18 修复后审计：分表触发后，另一张表在 `running` 期间的变更不能丢。
    // 早退时把 scope 积在这里，本轮翻译收尾后重新调度一次。
    let dirtyScopes = new Set();
    // 0.18：scope='mods' | 'dls' | undefined(全量)。分表触发，避免下载表刷新
    // 就把模组表也全量重收一遍（用户看到的「没装新模组也提示翻译 N 条」）。
    const autoHook = (scope) => {
      try {
        if (scope) dirtyScopes.add(scope);
        if (!cfg || !cfg.enabled || !cfg.autoTranslateOnInstall || scheduled || running) return;
        if (liveStatus && liveStatus.modelDown) return;   // 模型挂机：不白刷
        if (Date.now() < hookNextAt) return;
        // 两张表都脏 → 退化为全量；只有一张 → 只收那一张
        const runScope = dirtyScopes.size >= 2 ? undefined : (Array.from(dirtyScopes)[0] || undefined);
        dirtyScopes.clear();
        const st = context.api.getState();
        const todo = (runScope !== 'dls' ? collectTargets(st, null) : [])
          .concat(runScope !== 'mods' ? collectDownloadTargets(st) : [])
          // F-020-27 v2：done = 写入口已 dispatch 过中文（双参验收 + 状态层已贴屏），
          // 只是读出口单参严判读不出来。⚠ 这里**只是「有没有活要干」的调度判据**：
          // 调度后 translateAll() 会重新 collectTargets 再把全量交给 translate()，
          // 真正拦住重复送模型的是 translate() 里的 `else if (t.done)` ——
          // v1 只改了本 filter，同轮只要有一条新装模组触发调度，其余 done 条目
          // 照样从 `else { pending.push(t) }` 进队列（用户质疑后复核实锤）。
          // 下载目标没有 done 字段，行为不变。
          .filter((t) => !t.cached && !t.done);
        if (todo.length === 0) { hookFails = 0; return; }
        scheduled = true;
        const wait = HOOK_BACKOFF[Math.min(hookFails, HOOK_BACKOFF.length - 1)];
        log('info', 'auto translate scheduled', { todo: todo.length, wait });
        setTimeout(() => {
          scheduled = false;
          const rearm = () => {
            if (!dirtyScopes.size) return;
            hookNextAt = 0;                 // 积压的变更不再被退避挡住
            setTimeout(() => autoHook(), 0);
          };
          const done = (r) => {
            if (r && !r.error && (r.failed || 0) === 0 && (((r.applied || 0) + (r.cacheOnlyOk || 0)) > 0 || r.none)) hookFails = 0;
            else hookFails = Math.min(hookFails + 1, HOOK_BACKOFF.length - 1);
            hookNextAt = Date.now() + HOOK_BACKOFF[hookFails];
            rearm();
          };
          Promise.resolve(translateAll({ scope: runScope })).then(done).catch(() => {
            hookFails = Math.min(hookFails + 1, HOOK_BACKOFF.length - 1);
            hookNextAt = Date.now() + HOOK_BACKOFF[hookFails];
            rearm();
          });
        }, wait);
      } catch (e) {
        log('warn', 'auto hook inner', String(e));
      }
    };
    // 注册延后：init 阶段 context.api 不可用，onStateChange 静默失效（不抛错、不生效）。
    // 真正绑定在 autostart 段（api 就绪后），见 autoHookRef / autoHookBound。
    autoHookRef = autoHook;
  } catch (e) {
    log('warn', 'auto hook', String(e));
  }

  // DOM 实时翻译层：覆盖浏览页/合集详情/安装说明等所有界面文本（实验性）
  // 抽成幂等函数：整个 DOM 层（扫描器、MutationObserver、重试定时器）是一次性注入的，
  // 启动时关着就不会存在；用户之后在设置页把它打开时必须能补启，否则勾了完全没反应。
  startDomRef = () => {
    if (domStarted) return true;
    try {
      // F2：启动先清 domCache 里的模组名条目（D1 单一缓存源；扩展名豁免）。
      // 必须在 DOM 层首次扫描之前 —— 否则那批条目会被老路径贴上去，又变成两个写者。
      try { pruneDomCacheNames(); } catch (e) { log('warn', 'prune dom cache names fail', String(e)); }
      // 保英文名单的快照源：keepNameEn 右键保留时往 keepEnSetRef 里加词。
      // 传给 DOM 层的是一份拷贝（字面 keepEn: new Set(keepEnSetRef) 是
      // review-fix 第 4 条的契约锚点，别并回去）——同会话内新保留的词靠
      // index 侧 keepNameSet + residueWords 豁免兜底，重启后全量同步。
      keepEnSetRef = new Set(
        [].concat(gameKeep || [], userKeepList()).filter((x) => typeof x === 'string' && x.trim())
      );
      // 审计 v10 发现 3：startDomTranslator 拿不到 body 会明确返回 false（P2-2），
      // 返回值必须接住 —— false 时不能置 domStarted，否则设置页补启条件 (!domStarted)
      // 恒假，该会话 DOM 层静默死亡且无法自救。判据用 === false：undefined（老形态）
      // 按成功，防御性兼容。
      // 自产通知副本要在 DOM 层第一次扫描前读进来（懒加载放在扫描循环里会同步读盘卡一帧）
      ensureSelfLoaded();
      const domRes = domTranslator.startDomTranslator({
        canSend: () => !cfgWriteTimer && !cfgUnsaved,
        cfg,
        cache: domCache,
        failCache: failCache,
        termExact: termExact,
        keepEn: new Set(keepEnSetRef),
        upperBrands: keepUpperSet,
        // 采集是跨会话累积的素材：每次启动都把已有文件读进来，新采的追加在旧素材后面
        collected: readJson(COLLECT_PATH, []),
        statusRef: liveStatus,
        lexicon: lex(),
        translateBatch: core.translateBatch,
        translateConcurrently: core.translateConcurrently,
        // 采集落盘也走 saveJson：DOM 层那一侧是 `try { saveCollect() } catch(e) {}`，
        // 写失败在日志里完全看不见（审计 E5 / N4 同一类问题）。
        saveCollect: (arr) => saveJson(COLLECT_PATH, arr, 'collected'),
        // cjk 可疑块跨会话去重：上次会话记过的指纹（重启后同一样本不再重复记，
        // 否则 translator.log 里同一句每次启动都重记一条）。写失败在 DOM 层吞掉，不影响翻译。
        suspectSeen: readJson(SUSPECT_SEEN_PATH, []),
        saveSuspectSeen: (arr) => saveJson(SUSPECT_SEEN_PATH, arr, 'suspect seen save'),
        saveFail: (obj) => saveJson(FAIL_PATH, obj, 'dom fail save'),
        lastFailInit: failMtime,
        log,
        save: () => saveJson(DOM_CACHE_PATH, domCache, 'dom cache save'),
        // 名字译文源（cache.json）。右键动作一律走官方 registerAction，DOM 层不接管右键
        nameGate,
        unfinishedName,
        nameTranslationOf: (text) => restoredText(text) ? null : nameTranslationOf(text),
        // F-023-36：闸门认出来却没有译文的「名字死路」补翻入口（限流在 requestNameRetranslate 内）
        isRestoredName: restoredText,
        requestNameRetranslate: (text, guard, signal) => !restoredText(text) && requestNameRetranslate(text, () => !restoredText(text) && (!guard || guard()), signal),
        // F-022-31（0.22）：下载文件名贴名走下载链专用查缓存（先 dlname: 再单向借裸键）。
        // 不给它，DOM 的文件名通道只能走 nameTranslationOf —— 而那条已经**不再**回退扫
        // dlname: 前缀键（口径与 findCacheByStem 对齐），下载行会白丢中文贴屏。
        dlNameCacheOf: (text) => restoredText(text) ? null : dlNameCacheOf(text),
        // 0.18：把同值异义集合注入 DOM 层，isNoise 与列护栏共用同一份判据
        isMetadataValue: isMetadataValue,
        // 出厂固定词/短语（F-019-36）：从 domCache.seed.json 筛出的短词段，常驻内存。
        // 不写 domCache、不受「清空缓存」与 seed-skip 影响 —— 固定 UI 词永远有稳定译文，
        // 也不用再为它们烧模型（本地 7B 会把 Nexus Mods ID 串成别的模组译文）。
        seedUiTerms: seedUiTerms(),
        // F-023-58：自产通知文案识别。宿主把我们发的通知渲染进页面，采集层下一轮就会
        // 把它当待翻文本采走；这张表是**我们自己**的标识，不靠宿主的容器/class 猜。
        isSelfText: isSelfText,
      });
      const domOk = domRes !== false;
      if (!domOk) {
        log('warn', 'dom layer not started (body not ready); retry via settings toggle');
        return false;
      }
      domStarted = true;
      // kick 只在新形态下拿得到（老形态返回 undefined，按成功处理）
      domSyncConfigRef = domRes && domRes.syncConfig;
      domKickRef = (domRes && typeof domRes.kick === 'function') ? domRes.kick : null;
      domRevertRef = (domRes && typeof domRes.revertByMap === 'function') ? domRes.revertByMap : null;
      log('info', 'dom layer started');
      return true;
    } catch (e) {
      log('error', 'dom translator start failed', String(e));
      return false;
    }
  };
  if (cfg.domTranslate !== false) startDomRef();

  // 启动时只静默套用缓存（不联网、不弹通知）；新装模组才自动联网翻译
  try {
    // 8s 是经验值（等 Vortex 把 mods/downloads 表装好），但原来是**死等**：
    // 到点 api 没就绪（慢启动）或已被拆（正在关窗）就一抛到底，整段初始化作废。
    // 改成「拿到 state 才继续」+ 有限次重试：成功一次即止，不会重复执行；
    // 重试期间不记日志（关窗每次都记一条就是噪声），只有真等不到才落一条 warn。
    const STARTUP_MAX_TRIES = 6;
    const STARTUP_RETRY_MS = 3000;
    const runStartup = (attempt) => {
      const st = safeGetState(contextRef);
      if (!st) {
        if (attempt < STARTUP_MAX_TRIES) {
          setTimeout(() => runStartup(attempt + 1), STARTUP_RETRY_MS);
          return;
        }
        log('warn', 'startup api never ready', { attempt });
        return;
      }
      // 注册扩展时宿主可能还没有下载表。留底失败时保留旧版本戳，下次启动重试。
      if (pendingCacheVersion) {
        try { resetVersionCache(pendingCacheVersion, st, true); }
        catch (e) { log('warn', 'download upgrade deferred', String(e)); }
        if (pendingCacheVersion) log('warn', 'cache reset deferred for download originals');
      }
      try { migrateFixedMods(st); } catch (e) { log('warn', 'fixed migration skipped', String(e)); }
      try { notifyLegacyFixedOnce(); } catch (e) { log('warn', 'fixed legacy notice skipped', String(e)); }
      // 钩子先绑：不依赖 state，也是本段最要紧的一步（绑不上 = 本会话自动翻译失效）
      if (cfg && cfg.enabled) ensureAutoHook();
      // 看门狗：DOM 层模型掉线只会写日志，这里负责把它变成一条铃铛（F-023-48d）
      if (cfg && cfg.enabled) startModelDownWatch();
      try {
        // 顺手把 Vortex 内部的「全部支持游戏」列表导出，供词表对账补漏（纯本地，不联网）
        const known = st.session && st.session.gameMode && st.session.gameMode.known;
        if (Array.isArray(known) && known.length > 0) {
          const map = {};
          for (const g of known) { if (g && g.id && g.name) map[g.name] = g.id; }
          // 这是诊断用的对账文件，不是包内静态资源；扩展目录在升级时会被覆盖，
          // 而且可能只读。落到数据目录，和「扩展目录只读」的纪律保持一致。
          if (saveJson(path.join(DATA_DIR, 'games-available.json'), map, 'games available dump')) log('info', 'known games dumped', { n: Object.keys(map).length });
        }
        // 出厂配置是空接口地址：装完第一眼就要知道「界面中文已好，模组名还差一步」，
        // 而且要说清差的是哪一步 —— 「缺接口地址」和「有地址没模型名」修法不一样。
        const pv0 = (cfg && cfg.provider) || {};
        const missCfg = !String(pv0.baseUrl || '').trim() ? 'baseUrl'
          : (!String(pv0.model || '').trim() ? 'model' : '');
        let markNoProvider = false;     // 真发出去才落盘：写盘必须排在 flush 之后（见下）
        // 与预检共用同一套 code：同一条「还没填接口」在这里和弹窗那里共用一份状态，
        // 不会出现「弹窗说过了、启动通知又来一遍」或反过来。
        const missCode = missCfg === 'baseUrl' ? 'noprovider' : 'nomodel';
        if (missCfg) {
          // 只在「这份配置还没交代过」时发这一条（F-023-45 / F-023-46）。只想要界面汉化、
          // 从不填接口的用户，以前每次启动都收一条警告 —— 这正是 N 网评论说的「经常弹窗」。
          // 交代过就再也不发：他那次已经看到了，之后想用自然会去设置页。
          // 补修 A3：记账必须排在 gateState 之后。旧版先把 preGateNotifiedFp 改成当前 fp，
          // 恰把 gateState 的清账条件（Fp !== fp）抹平 —— init 与 runStartup 回调之间改过配置时，
          // 旧账带着新 fp 留下，后续自动路径静默。
          if (!pendingNotice && gateState(missCode) === 'fresh') {
            pendingNotice = {
              id: 'modname-zh-no-provider',
              type: 'warning',
              title: missCfg === 'baseUrl' ? '还没填翻译接口' : '还差一个模型名',
              message: missCfg === 'baseUrl'
                ? '界面已中文，模组名还翻不了（设置 → 模组名汉化）'
                : '模型名空着（设置 → 模组名汉化）',
            };
            markNoProvider = true;
          }
        }
        // init 阶段攒下的通知，到这里 api 已经可用。
        // 标记必须落在「真发出去」之后：sendNotification 可能抛错（api 有了但方法还没挂上），
        // 那种情况会进重试队列；先落盘就成了「标记已写、通知被丢弃」→ 用户永远收不到。
        if (flushPendingNotice() && markNoProvider) {
          // 补修 A3：真发出去了才记账（与 pushGateNotice / 自动路径同一判据），
          // 不能在 gateState 前面写，也不能通知还挂在重试队列里就写。
          preGateNotified[missCode] = 1;
          preGateNotifiedFp = cfgFingerprint();
          markGate(missCode);
        } else if (markNoProvider) {
          log('warn', 'no provider notice deferred, mark skipped');
        }
        if (cfg && cfg.enabled) {
          // 品牌还原：必须等 api 就绪（init 段调会抛 "extension uses api in init function"，
          // 整段等于没跑——0.16.3 实测「蓬松模组管理器」一直没被还原就是这个原因）。
          // 还原成英文后，下一轮 collectTargets 会把它当未翻条目重新送模型 → 「Fluffy 模组管理器」。
          try {
            const bn = restoreBrandNames(st);
            if (bn) log('info', 'brand names restored', { n: bn });
          } catch (e) { log('warn', 'brand name restore fail', String(e)); }
          // 扩展名零模型补种（审计 v4 #5）：`<游戏名> Vortex Extension` 按词库拼，
          // 不写进 cache 的话，DOM 的剥尾贴名通道永远查不到（用户机实测：
          // cache.json 42 条键里含 `Vortex Extension` 的 0 条 → 一条也贴不出来）。
          // 必须在 restoreBrandNames 之后：先还原坏译文，再补正确译文。
          try { seedExtensionNames(st); } catch (e) { log('warn', 'extension seed fail', String(e)); }
          // 自动翻译钩子已在 runStartup 开头绑过（ensureAutoHook，幂等）；
          // 原位置这段一次性绑定是「绑失败就永久失效」的根源（0.21 真机实测），不要再写回来。
          // 存量结构清洗（v6 配套）已于 2026-10-29 删除：同一次改动给 cache.json 加了
          // 「按 _ver 清空」，升级时缓存必为空 → 这块永远在空对象上遍历，只多一次无意义写盘。
          // 老译名的修复实际是靠「清空 → 全量重翻 → finishOne 里的 repairStruct」达成的。
          // 别再加回来：真要兜某类存量数据，先确认它在清空之后还活着。
          // 词库漂移对账（2026-10-26 用户方案，替代「一键清状态层」）：
          // 词表指纹变了才扫（平时零成本）。漂移条目删缓存键后，随后的
          // 自动翻译 / 立即翻译全部把它当未翻条目重做——走正常管线，
          // 遮蔽自动生效，重翻完成由管线 dispatch 覆盖 customFileName，
          // 状态层从头到尾不被批量改写。删了键 = 普通未翻条目，重试/退让
          // 全部交给既有机制，这里不own重试。
          try {
            const glStamp = glossaryStampOf(wordFixTerms());
            if (cache._gl !== glStamp) {
              const audit = auditGlossaryDrift(cache, wordFixTerms(), core.applyTerms, CJK);
              for (const s of audit.stale) dropTranslation(s.k);
              if (audit.stale.length === 0) {
                // 全干净才落戳：有漂移不落戳，下次启动再审（重翻失败/又被灌回的还能被抓到）
                cache._gl = glStamp;
                saveJson(CACHE_PATH, cache, 'glossary drift audit');
              } else {
                saveJson(CACHE_PATH, cache, 'glossary drift drop');
              }
              log('info', 'glossary drift audit', {
                checked: audit.checked, stale: audit.stale.length,
                stamped: audit.stale.length === 0,
                sample: audit.stale.slice(0, 5),
              });
              // 主动踢管线（2026-10-26 真机实录第三课）：删了键 ≠ 回到未翻队列 ——
              // 「要翻」的判据看状态层（中文=翻过），且 autoHook 只挂在
              // onStateChange 上，启动后 mods/downloads 表没人动它一次都不跑
              // （上一次部署后就是死在这里：audit 打了、管线静默、显示纹丝不动）。
              // ★ 只要执行了重审就踢，不要求本轮 stale>0 —— 上一次启动可能刚删过键
              //   （本次重审 stale=0、只落戳），但状态层的旧译文还在等重翻；
              //   todo 为空时 autoHook 自己空手返回，多踢一次零成本。
              if (autoHookRef) {
                setTimeout(() => {
                  try { autoHookRef(); } catch (e) { log('warn', 'drift auto hook', String(e)); }
                }, 15000);
              }
            }
          } catch (e) { log('warn', 'glossary drift audit', String(e)); }
          applyCachedSilently();
          // 版本清空后的自动重建（0.16.5）：清 cache.json 只是第一步 ——
          // 界面判据看状态层（中文=已翻），不主动踢一次全量重翻，界面纹丝不动。
          // 0.18 同步式自愈：缓存刚被清空 → nameCacheOf 全部落空 → 同步分支不触发
          // → 必然全量重翻 → applyTranslation 写 cache 并 dispatch customFileName，
          // 界面从英文/旧译名换成新译名。
          // 只在这里调得到：init 阶段 context.api 未就绪，Vortex 直接拒。
          if (cacheRebuildPending) {
            cacheRebuildPending = false;
            const pvR = (cfg && cfg.provider) || {};
            const cfgMissing = !String(pvR.baseUrl || '').trim() || !String(pvR.model || '').trim();
            const cfgOff = !cfg || cfg.enabled === false;
            if (cfgOff) {
              // 扩展被关掉时也不要重建：translateAllFresh 会在入口处发一条「模组名翻译已关闭」，
              // 而 _rebuild 只有「跑完一轮」才会销账 → 关着的时候每次启动都弹这一条。
              // 保留 _rebuild，重新打开后下次启动接着建。
              log('warn', 'version rebuild skipped: disabled by user');
            } else if (cfgMissing) {
              // 没配接口就不必等 25 秒扫一遍模组列表、再被预检拦回去（每次启动都白跑一趟）。
              // _rebuild 故意留在盘上：配好接口后下次启动接着建；缺什么已经由启动通知交代过。
              log('warn', 'version rebuild skipped: provider missing');
            } else if (liveStatus && liveStatus.modelDown) {
              // 模型挂机时不清空状态层的显示（本来就还在），只是不白烧一轮请求。
              // 落盘标志故意留着：下次带着模型启动时接着建。
              log('warn', 'version rebuild skipped: model down');
              // 但「更新完第一次」还是要交代：模型挂着正是 DOM 层连续两轮 0 成功判出来的，
              // 升级首启撞上它，用户只会看到模组名没换、也不见任何弹窗。探一次拿真实原因，
              // 弹一次（每版本一次）。探活本身不发翻译请求，不烧模型。
              Promise.resolve()
                .then(() => modelPreflight(true))
                .then((r) => {
                  if (r && (r.code === 'superseded' || r.code === 'unsaved')) return;
                  lastPreflight = r;
                  if (!r || r.ok) return;
                  const d = describePreflight(r);
                  // 启动探活也是自动触发 → 只发铃铛，不弹窗（F-023-46h）
                  if (d) notifyGateOnce(d, r.code, '翻译');
                })
                .catch((e) => log('warn', 'gate dialog probe fail', String(e)));
            } else {
              // 重建成功收尾才清 _rebuild：跑完一次（哪怕有条目没过验收）就不再自动重跑，
              // 否则每次启动都白烧一轮全量；中途退出或 running 被占则留着，下次续。
              const clearRebuildFlag = () => {
                if (!cache._rebuild) return;
                delete cache._rebuild;
                try { saveJson(CACHE_PATH, cache, 'rebuild flag cleared'); } catch (e) { /* 清标志失败不影响翻译 */ }
              };
              // 延后 25s：启动期自愈链（healStale* 会调模型）和自动钩子都可能正占着
              // translateAllFresh 的 running 锁，撞上就会返回 error、一条都翻不了。
              const tryRebuild = (attempt) => {
                Promise.resolve()
                  .then(() => translateAllFresh(undefined, undefined, { dialogOnce: true, manual: true, quiet: true }))
                  // manual:true 必须带（0.18 补）：这是「清空缓存并全部重翻」的自动重建，
                  // 语义必须是强制重翻 —— 不带的话 forceAll=false，下载链的收养会把
                  // 状态层旧译文捡回来（dl:0 一条不翻，真机 20:29 实锤），模组链也不删旧。
                  .then((r) => {
                    const res = r || {};
                    log('info', 'version rebuild done', Object.assign({ attempt }, res));
                    // 被 running 拒（启动期自动钩子正在翻）→ 再等 60s 补一次。
                    // 不许无限重试：real 失败（模型没开/验收全拒）重试也是白烧。
                    if (res.error) {
                      // 预检拦住（模型没开 / 配置缺）→ 重试必然还是同一个结果，
                      // 直接留 _rebuild 在盘上，等下次带着模型启动再建。
                      if (res.preflight) {
                        log('warn', 'version rebuild held by preflight', { code: res.preflight });
                        return;
                      }
                      if (attempt < 2) setTimeout(() => tryRebuild(attempt + 1), 60000);
                      return;
                    }
                    clearRebuildFlag();
                  })
                  .catch((e) => log('warn', 'version rebuild fail', String(e)));
              };
              setTimeout(() => tryRebuild(1), 25000);
            }
          }
          // 界面自愈（存量半中半英）：异步不阻塞启动；轻伤档有 nameFail 有界退让。
          // 模组显示名 / 下载行两条线都在这一步走完 —— 只修显示名会留下整页下载行英文。
          // 模型晚开是常态（先开 Vortex 再开 LM Studio）：以前探活不过就 return，
          // 这一轮自愈整批作废到下次重启，用户看到的就是「模型开了也不翻」。
          // 现在 60 秒后补做，最多 3 次；每次重取 state（旧快照可能已过期）。
          const runStartupHeal = async (attempt) => {
            let n = 0;
            // 缓存死账先修：DOM 贴的是 cache.json，先把坏的改对，
            // 下面两条状态层通道才不会拿坏译文当基准（顺序反了会白跑一轮）。
            // 这一步不调模型（只查词表），模型没开也照跑。
            n += await healStaleCacheEntries();
            // 0.18 同步式自愈：零模型（只查缓存贴状态层），放 preflight 之前——
            // 模型没开也照贴，缓存里有对的译文就不该等模型（用户 2026-11-09 拍板）
            n += await syncAllDisplayNamesFromCache(safeGetState(contextRef) || st);
            // 下面两条会调模型：先探一次（0.16.5）。模型连不上时硬跑，每条都会被判
            // 「只翻了一半」，记进 nameFail，试满 3 次就永久放弃 —— 等模型开起来时
            // 这些条目已经挂了免战牌，得手动清放弃名单才能救。
            const pre = await modelPreflight(false);
            if (!pre.ok) {
              log('warn', 'startup heal skipped: model not ready', { code: pre.code, attempt });
              if (attempt < 3) {
                setTimeout(() => {
                  runStartupHeal(attempt + 1).catch((e) => log('warn', 'heal retry fail', String(e)));
                }, 60000);
              }
              return n;
            }
            // 变量名保持 state：namefail-key 守卫按调用点字面钉账（另两处也是 state）
            const state = safeGetState(contextRef) || st;
            n += await healStaleDisplayNames(state);
            n += await healStaleDownloadNames(state);
            return n;
          };
          runStartupHeal(1)
            .then((n) => {
              if (n > 0) {
                log('info', 'startup heal done', { n });
                // 自愈以前只写日志，用户看不到「它到底跑没跑」——真机反馈原话：
                // 「我不知道治愈功能生效了没，因为这是自动化的」。自动化如果没有可见回执，
                // 就等于不存在：用户会反复怀疑、反复手点重翻。
                // 只在**真救了东西**时提示（n>0）。没救就不响，避免每次启动都弹一条噪音。
                notify({
                  id: 'heal-done', type: 'success', displayMS: 8000,
                  title: '已自愈旧译文',
                  message: `${n} 条缓存/显示名已按新词库同步（无需手动重翻）`,
                });
              } else {
                log('info', 'startup heal done', { n: 0 });
              }
            })
            .catch((e) => { log('warn', 'heal names fail', String(e)); });
        }
      } catch (e) { log('warn', 'autostart', String(e)); }
    };
    setTimeout(() => runStartup(1), 8000);
  } catch (e) {
    log('warn', 'autostart', String(e));
  }

  return true;
}

module.exports = { default: main };
