'use strict';
// DOM 实时翻译层 —— 段落单元（block-level）翻译引擎
//
// ── 为什么改成这样（对照沉浸式翻译 / KISS-Translator 的做法）────────────────
// 旧实现以「文本节点」为翻译单位，这在富文本里必然碎：
//   <p>Links are now <a>exposed over IPC</a> (<code>nxm://</code> links)</p>
//   → "Links are now" / "exposed over IPC" / "(nxm:// links)" 三条分别送模型
//   → 碎片没有上下文，模型要么照抄要么吐不出 JSON，全部计失败 → 堵死队列
//   → 用户看到的现象：GPU 满载好几分钟，界面还是英文
//
// 现在的做法（和同类插件一致）：
//   1) 以「段落单元」为单位 —— 最内层的块级元素（p/li/h1-h6/td/dd/dt/div…）
//   2) 段落先序列化成带伪标签的串再送翻，**不丢链接、不丢图标**：
//        <a href=x>exposed over IPC</a>  →  <i1>exposed over IPC</i1>
//        <img src=y>                     →  {{2}}
//        <code>nxm://</code>             →  {{3}}
//   3) 模型只翻标签之间的文字，伪标签与占位符必须原样保留（提示词硬约束 + 回填前校验）
//   4) 回填时按伪标签把原元素 clone 回来，所以 a/b/strong 的样式与点击都不受影响
//
// MutationObserver 的回调在绘制之前执行，命中本地词库的替换必须在这里**同步**完成，
// 用户看到的直接就是中文，不会先闪一下英文。只有词库也没有的才排队等模型。

const CJK = /[\u4e00-\u9fff\u3400-\u4dbf]/;
/** 同一字符集的**全局**版本：只用于数个数（String#match 需要 /g）。
 *  单独一份而不是给 CJK 加 g —— 带 g 的正则带 lastIndex，test() 会隔次失灵。 */
const CJK_G = /[\u4e00-\u9fff\u3400-\u4dbf]/g;

/* ── 「这块其实是英文」的判据（F-023-39b，2026-12-09 用真语料标定）───────────────
 * 用途：中英混排的块，先判它到底以谁为主。之前只看「有没有中文」于是
 * `Are you sure you want to delete "入口"? This won't change…` 被判成已是中文、永不翻译。
 *
 * 为什么不能只看「拉丁字母总数 ≥ 某值 × 中文字数」：中文块夹几个英文模组名时，
 * 拉丁字母能轻松凑到二三十个，阈值一低就把整块中文又翻一遍。
 * 用 `local-docs/audit-corpus/descriptions.json`（1000 条真实模组描述、含中文的块 942 条）实测：
 *   20字母×3倍  → 会送翻 39 条（4.1%），抽样里 `原mod名称：Immersive Third Person…`
 *                 `可选兼容 Chests Anywhere、Producer Framework Mod…` 都在其中（明显不该翻）
 *   40字母×4倍  → 14 条（1.5%）
 *   40字母×4倍 + 至少 3 个英文功能词 → **6 条（0.64%）**，抽样全部是「英文句子夹中文名」
 *                 或双语块（该翻）。中文 ≥20 字的 316 条里只有 1 条被放行。
 * 所以还要：① 先剔掉 URL / BBCode / 路径 / 带符号 token（它们不是「自然英文」）；
 *          ② 要求出现 ≥3 个功能词（the/is/you/this/will…），一串专名凑不出句子。
 * 代价：命中的块多走一次模型（0.6% 的混排块）。收益：整段英文被当中文而永不翻译的情况消失。
 * 注意：正则里不许出现裸引号 —— 测试的函数体抽取器按引号配对，会被带偏（本机老坑）。
 */
const EN_NOISE = /\[[^\]]*\]|<[^>]*>|(?:https?:\/\/|www\.)\S+|[A-Za-z]:\\\S+|\S*[/\\=:]\S*/g;
const EN_WORD = /^[A-Za-z][A-Za-z\u2019-]*$/;
const EN_SPLIT = /[\s\u3000|·•>»«\u2014\u2013]+/;
const EN_FUNC = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'will', 'would',
  'can', 'could', 'should', 'this', 'that', 'these', 'those', 'you', 'your', 'it', 'its', 'to', 'of',
  'and', 'or', 'but', 'with', 'for', 'from', 'not', 'no', 'if', 'when', 'which', 'who', 'what',
  'have', 'has', 'had', 'do', 'does', 'did']);

/** 这块是不是「真正的英文」（够长 + 有句子结构），而不是中文里夹几个英文名 */
function englishDominant(t) {
  // 快速否决：这个判据会在**每一个含中文的文本节点**上跑（okUnit + isTranslatable 两处），
  // 而绝大多数中文块的拉丁字母远不到 40 个。先数一遍拉丁字母就返回，省掉两个正则 + 一次 split
  // （实测 500~900ns → 40~60ns；一页几千个中文节点，每轮 walk 差出 2~4ms）。
  // 注意：这里数的是**全部**拉丁字符，一定 ≥ 后面按词累加的 lat，所以提前返回不会改变结论。
  const raw = String(t == null ? '' : t);
  let latinChars = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) { if (++latinChars >= 40) break; }
  }
  if (latinChars < 40) return false;
  const s = raw.replace(EN_NOISE, ' ');
  let lat = 0, fw = 0;
  const toks = s.split(EN_SPLIT);
  for (const w of toks) {
    if (!w || !EN_WORD.test(w)) continue;
    lat += w.length;
    if (EN_FUNC.has(w.toLowerCase())) fw++;
  }
  if (lat < 40 || fw < 3) return false;
  const cj = (String(t).match(CJK_G) || []).length;
  return lat >= cj * 4;
}

// ── 文字系统判据（F-022-53，2026-12-08 用户要求「该翻的都翻」）────────────────
// 旧判据只有两档：①「有汉字 ⇒ 已经是中文」②「≥2 个拉丁字母 ⇒ 可译」。
// 真机日志实证（`trans:no-letters` / `unit:has-cjk`）两处都错：
//   ① 日文（汉字+假名）有汉字 → 被判「已是中文」**永不翻译**，还归到 has-cjk 里静默掉；
//   ② 韩文/纯假名/俄文/泰文/阿拉伯文/希伯来文/印地文 没有拉丁字母 → 被判「没有可译文字」
//      永不送翻。西里尔与希腊更别扭：< 0x2fff 被算进「总字符」却不在白名单里，
//      于是比例永远不达标（希腊文块级能翻、节点级翻不了，同一种文字两套结论）。
// 现在把「汉字 ≠ 中文」「拉丁字母 ≠ 可译文字」这两件事说清楚。
// 覆盖：希腊/西里尔/亚美尼亚/希伯来/阿拉伯/天城文/孟加拉/泰米尔/泰/老挝/缅甸/格鲁吉亚/
//      谚文(jamo+音节+兼容)/平假名/片假名(含半角)。
const NONLATIN_SCRIPT = /[\u0370-\u03ff\u0400-\u052f\u0530-\u058f\u0590-\u05ff\u0600-\u06ff\u0900-\u097f\u0980-\u09ff\u0b80-\u0bff\u0e00-\u0e7f\u0e80-\u0eff\u1000-\u109f\u10a0-\u10ff\u1100-\u11ff\u1780-\u17ff\u3040-\u30ff\u3130-\u318f\u31f0-\u31ff\uac00-\ud7af\uff66-\uff9f]/;

/** 这段**已经**是中文了吗？含汉字**且**不含任何其它文字系统。
 *  日文（汉字+假名）→ false（要翻）；中文里夹英文单词 → true（不翻，与旧行为一致）；
 *  纯假名/纯谚文/纯西里尔 → false（没有汉字，交给 hasLetters 判可译性）。 */
function looksChinese(s) {
  const t = String(s == null ? '' : s);
  return CJK.test(t) && !NONLATIN_SCRIPT.test(t);
}

/** 「无需翻译」到底是哪一种。面板要把原因说出来，不许一律写成「专名/标识符」。
 *
 *  2026-12-10 04:49 用户拿实时队列里的一条来问：
 *    `⊘ 连接正常（模型：deepseek-flash）  无需翻译（专名/标识符，不送模型）  1.1s`
 *  这条根本不是专名 —— 它是我们自己的 flash 文案，中文。
 *
 *  三种真实来源：
 *    term = keepSet 里的专名/品牌（Steam、VVS 这种，明确保留英文）
 *    cjk  = 本来就是中文（不需要翻）
 *    echo = 送去过模型，模型原样抄了回来（既不是专名也不是中文的短串）
 *  三者都不能再笼统说成「专名/标识符」。
 */
function noopWhyOf(s, kept) {
  if (kept) return 'term';
  const t = String(s == null ? '' : s);
  if (looksChinese(t) && !englishDominant(t)) return 'cjk';
  return 'echo';
}

/** 这段有没有「可译文字」：≥2 个拉丁字母，或任意非拉丁文字系统的字符。
 *  （旧的 `/[A-Za-z]{2,}/` 单独用，等于认定「只有英文可译」。） */
function hasLetters(s) {
  const t = String(s == null ? '' : s);
  return /[A-Za-z]{2,}/.test(t) || NONLATIN_SCRIPT.test(t);
}

// 零宽字符：Vortex 动态文案实测形态。必须与 index.js 的 ZW_RE/normKey 同一份口径，
// 否则「译文反查」「归一化查缓存」在带零宽字符的文本上会漏（modname-namepaste-test 组 9 对拍）。
// F-022-20（0.22）：补齐 U+2061-2064 不可见运算符、U+00AD 软连字符、U+200E/200F（LRM/RLM）、
// U+202A-202E bidi 嵌入/覆写、C0 控制符与 DEL（留 \t\n\r 给后面的 \s+ 折叠）。
// 三处（本文件 ZW_RE / index.js normKey / index.js canonicalName）必须逐字符一致。
const ZW_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
/** 取样顺序：可见优先 → 入队先后（= DOM 文档顺序）→ 不按长度重排。
 *
 *  F-022-58（2026-12-08 用户真机反馈「简介必须从上到下翻」）。
 *  旧实现是「可见优先 → **短的优先** → 早入队的优先」，真机数据已证死：
 *  清缓存后同一轮写入的 domCache 前 18 条源文长度是
 *  17/10/13/15/17/17/18/20/21/22/23/25/31/31/33/38/53/61（严格升序），
 *  而 12 条 ≥150 字的长简介全部堆在每批**末尾**（第 20~23 / 82~85 / 94~96 / 138 位），
 *  238 字的正文片段更是压到最后 —— 用户看到的就是「先零散几个词变中文，
 *  之后才一段段慢慢变」，而不是从上往下推。
 *
 *  为什么「入队顺序 = DOM 文档顺序」：walk() 是 document.body 的 DFS 前序，
 *  每遇到文本节点就把所属叶子块 processBlock→enqueue，queue 是 Set（保持插入序）。
 *  所以只要按 ts 排（同一毫秒的靠 V8 稳定排序保住插入序），就是页面从上到下。
 *  末位**必须 return 0**，不能退回按长度兜底 —— 一轮扫描里几十条往往同毫秒入队，
 *  按长度兜底等于把「短的先走」又装回来了（旧 bug 就是这么复发的）。
 */
function compareQueueOrder(a, b, meta) {
  const ma = meta.get(a) || {};
  const mb = meta.get(b) || {};
  // F-023-40（2026-12-09 用户要求「插队系统」）：焦点块 > 视口内 > 离视口中心越近越先 > 页面顺序。
  // 原实现只有 `visible`，而且**只在 enqueue 那一刻取过一次**（queueMeta.visible），
  // 用户滚走/滚回来都不更新 —— 队列里几百条旧记录会一直按「入队时不可见」排在后面，
  // 当前屏幕上的新内容反而排在它们之后，就是「我滑到下面了还得等上面那堆翻完」。
  // 现在可见性由 refreshQueuePriority() 在扫描结束 / 滚动停下 / 每批取样前重算。
  if (!!ma.focus !== !!mb.focus) return ma.focus ? -1 : 1;
  if (!!ma.visible !== !!mb.visible) return ma.visible ? -1 : 1;
  // 距离只在**视口内**的条目上算（不可见的没有 dist，按页面顺序走）
  const da = ma.dist === undefined ? Infinity : ma.dist;
  const db = mb.dist === undefined ? Infinity : mb.dist;
  if (da !== db) return da - db;
  const dt = (ma.ts || 0) - (mb.ts || 0);
  if (dt !== 0) return dt;
  return 0;
}

/** 蛇形标识符（机器名，不是给人看的文案）：`KaiCore_General`、`Makima_Sight`、
 *  `HogwartsLegacy-SaveEditor_v1.0.0`、`mod_Black_Pyramid_v0.1_Rus`。
 *
 *  F-022-63（2026-12-08 用户纠正「你说全库只有一个实例，我还有几千上万个名字」）。
 *  用真语料 `local-docs/audit-corpus/` 定量（24286 条去重）：
 *    含下划线 1297 → 无空格蛇形 938 → `fileStemOf` 压缩包通道已接管 665
 *    → **仍会送翻 273 条**（其中纯蛇形 110 条）。
 *  这 273 条送翻只会产出「KaiCore_通用」「Makima_视线」这类半翻垃圾 —— 比保持英文更糟，
 *  而且会写进 domCache 永久固化。
 *
 *  判据只用「无空格 + 含下划线」：人写的名字有空格，机器标识符没有，这一条就够分开。
 *  三类放行：
 *    ① 无空格蛇形（主力形态）；
 *    ② 「A / B / C」斜杠清单：每段无空格、且至少一段带下划线
 *      （真机 `Eve_Sit_legcrossing / ArmFolding / ChinResting / LeanForward`）；
 *    ③ 以上都要过字符集闸门（只允许标识符字符），挡掉带正文标点的句子。
 *  刻意**不拦**驼峰（`WolfCompanionRemastered`）：那是我们的 `camelSplitWord` 通道，
 *  该拆开翻，拦了反而错。 */
function looksLikeIdentifier(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t || t.length < 4 || t.length > 160) return false;
  // 剥伪标签/占位符后再判字符集（块级序列化会带 `<i1>`）
  const core = t.replace(/<\/?i\d+>/g, '').replace(/\{\{\d+\}\}/g, '').trim();
  if (!core) return false;
  const isSeg = (x) => /^[A-Za-z0-9_.\-]+$/.test(x) && (x.match(/[A-Za-z]/g) || []).length >= 2;
  // ② 斜杠清单：每段无空格、至少一段带下划线
  if (/\/|\s{2,}/.test(t) && /\s*\/\s*/.test(t)) {
    const parts = t.split(/\s*\/\s*/).map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.every((p) => !/\s/.test(p) && isSeg(p))
      && parts.some((p) => p.includes('_'))) return true;
  }
  // ① 无空格蛇形
  if (/\s/.test(t)) return false;
  if (!core.includes('_')) return false;
  if (!/^[A-Za-z0-9_.\-]+$/.test(core)) return false;
  const segs = core.split(/[_]+/).filter(Boolean);
  if (segs.length < 2) return false;
  // 纯数字段（`0_4` / `1_0`）是版本号变体，不是标识符
  if (segs.every((x) => /^\d+$/.test(x))) return false;
  return segs.some((x) => (x.match(/[A-Za-z]/g) || []).length >= 2);
}

// 半句碎片的「裸虚词」表（模块级：启动自检在 startDomTranslator 开头就要用它，
// 放函数体内会撞 TDZ —— Cannot access 'DANGLING_WORDS' before initialization）
const DANGLING_WORDS = /^(?:the|a|an|while|with|of|to|in|on|for|and|or|but|is|are|was|were|by|at|from|as|that|this|these|those|it|its|if|so|than|then|when|which|who|whom|what|how|no|not|can|could|will|would|shall|should|may|might|must|do|does|did|has|have|had|be|been|being|about|into|over|under|between|during|before|after|above|below|up|down|out|off|again|further|once|here|there|all|any|both|each|few|more|most|other|some|such|only|own|same|too|very|just|also|because|until|where|why)$/i;

// 自动重试上限：DOM 层与设置页共用同一个数（设置页「测试连接」要按这个边界只清暂态失败）
const RETRY_MAX = 3;

/** 压缩包文件名 → 名字骨架（不是文件名 / 剥完不像名字就返回空串）。
 *
 *  ★ 这是全项目唯一一份「文件名剥尾」实现。index.js 的 fileBaseName 已改为调它
 *    （0.16.3 审计 v4 S-1：同一判据两份实现，双向不一致 —— 旧 fileBaseName 剥不掉
 *    空格分隔的尾巴，还会把 `1.2.3.zip` 剥成 `1`、把 `a1b2c3d4e5f6.zip` 原样返回）。
 *
 *  下载页那几行的文本是整串文件名（实测），Nexus 标配形态：
 *    `Stellar Blade Vortex Extension 1.0.4 1.0.8-2025-10-19T15-42-60E1a5f8f9.zip`
 *          → `Stellar Blade Vortex Extension`
 *    `ModSkillSlotPages_Remaster-13188-1-8-2026-10-24T05-38-53Z.zip`
 *          → `ModSkillSlotPages_Remaster`
 *    `Cyberpunk 2077-1234-1-0-2026-10-24T05-38-53Z.zip`
 *          → `Cyberpunk 2077`   ← 2077 是名字的一部分，不是版本号
 *
 *  opts.requireArchive === false 时允许无压缩包后缀的输入（index.js 的下载记录
 *  fileName 可能不带后缀）。
 */
function fileStemOf(s, opts) {
  const o = opts || {};
  let t = String(s == null ? '' : s).trim();
  if (!t || t.length > 260) return '';
  if (/[<>{}『』]/.test(t)) return '';            // 带伪标签/占位符的不是文件名
  if (/\.(zip|7z|rar)$/i.test(t)) t = t.replace(/\.(zip|7z|rar)$/i, '').trim();
  else if (o.requireArchive !== false) return '';
  if (!t) return '';
  // 1) 日期戳：日期戳之后全是尾巴，直接扔（本体里不会出现 ISO 日期）。
  //    切完必须把残留的尾部分隔符一起去掉 —— 逐段剥是按「分隔符 + 段」匹配的，
  //    留着尾巴上的 `-` 会让第一轮就 match 不到（实测：整串原样返回）。
  const dt = t.search(/\d\d\d\d-\d\d-\d\dT/i);
  if (dt > 0) t = t.slice(0, dt).replace(/[\s_\-.]+$/, '').trim();
  // 2) 从尾逐段剥「版本号 / fileId / hash」。peel = 「这段像不像文件尾巴」，
  //    不是「该不该剥」—— 1~4 位纯数字既可能是版本号（`-1-0`）也可能是名字结尾
  //    （`Cyberpunk 2077`），由两件事定夺：
  //      a) 分隔符是不是空格 —— 名字里的数字用空格隔开（`Cyberpunk 2077` /
  //         `Fallout 4` / `The Witcher 3`），Nexus 拼 fileId 用的是 `-`（`-13188`）。
  //      b) 剥掉它之后，前一段还是不是尾巴。
  //    ★段分隔符不含 `.`：`1.0.8` 必须当成一整段。早期实现把点也当分隔符，
  //      `1.0.8` 被拆成 1/0/8 逐段剥，最后只剩个 `1` 被误判成名字结尾
  //      （实测：`Stellar Blade Vortex Extension 1.0.4 1.0.8-…zip` → `…Extension 1`）。
  const isVer = (w) => /^v?\d+(?:\.\d+)*[a-z]?$/i.test(w);
  const peel = (w) => isVer(w) || /\d{9,}/.test(w) || /^[0-9a-f]{8,}$/i.test(w);
  // 空格分隔的纯数字：是名字的一部分，还是 Nexus 拼进去的 fileId？按位数分：
  //   → 1~2 位（`The Witcher 3` / `Fallout 4`）＝ 名字里的序号，保留
  //   → 4 位年份 1900~2099（`Cyberpunk 2077`）＝ 名字里的年份，保留
  //   → 其余（3 位 `913` / `241`，5 位以上）＝ fileId，照剥
  // 早期判据是「1~4 位纯数字一律保留」，结果 `Resident Evil 4 (2023) Vortex Extension 913`
  // 把 913 留在骨架里 → 缓存查不到 → 落到模型手里把版本尾巴揉进中文（实测 `扩展包913`）。
  const isNameNumber = (w) => /^(?:\d{1,2}|(?:19|20)\d{2})$/.test(w);
  for (;;) {
    const m = t.match(/([\s_\-]+)([^\s_\-]+)$/);
    if (!m) break;
    const seg = m[2];
    if (!peel(seg)) break;
    const head = t.slice(0, m.index).trim();
    if (!head) return '';
    // 最靠名字的那段尾巴：head 末尾已经不是尾巴了。
    //   → `Cyberpunk 2077` 的 2077 留、`The Witcher 3` 的 3 留（空格分隔 = 名字一部分）；
    //   → `SwordFXRemaster-9999` 的 9999 照剥（`-` 分隔 = fileId）；
    //   → `1.0.4` 照剥（含点 = 版本号）。
    const m2 = head.match(/([\s_\-]+)([^\s_\-]+)$/);
    const isLast = !m2 || !peel(m2[2]);
    if (isLast && /^\s+$/.test(m[1]) && isNameNumber(seg)) break;
    t = head;
  }
  // 3) 骨架必须还像个名字：≥2 个 token（至少一个含字母），或 1 个 ≥6 字符的长词
  //    （长词允许下划线和数字：`ModSkillSlotPages_Remaster` 是单 token 的合法模组名）。
  //    token 数按「全部段」算而不是「含字母的段」—— 名字尾巴可以就是数字：
  //    `Cyberpunk 2077` / `Fallout 4` / `The Witcher 3` 都只有 1~2 个含字母 token。
  //    纯 hash / `1.2.3` / 纯数字 一律返空，免得拿去查缓存贴错译文。
  const toks = t.split(/\s+/).filter(Boolean);
  if (!toks.some((w) => /[A-Za-z]/.test(w))) return '';
  if (toks.length < 2 && !/^[A-Za-z][A-Za-z0-9_'’.\-]{5,}$/.test(t)) return '';
  if (/[0-9a-f]{8,}/i.test(t)) return '';
  return t;
}

/** 启动自检：清洗「一定是假翻译」的缓存条目，返回清掉的条数。
 *
 *  只清三类：译文为空 / 译文=原文 / 译文不含中文。keep 表污染（P3-3）也清。
 *
 *  **这里曾经还有一条 isHalfSentence（半句碎片）规则，2026-10-26 移除。**
 *  启动自检发生在任何渲染之前，此刻缓存里的每一条都是上一次会话真正写进过界面的
 *  译文，不可能是「React 撕裂中间态」。按 isHalfSentence 去删，只能删掉稳定的句子
 *  （实测每次启动清 51 条，全是更新日志里带内联链接的那种「句子前半截」），
 *  代价是每次启动都为同一批文本重新调一次模型 —— 翻出来的结果和上次一模一样。
 *  P1-1 的原意由 okUnit() 在**入队**时守着，那里才是中间态唯一能出现的地方。
 */
function cleanStaleCache(cache, keepSet, cjkRe) {
  let cleaned = 0;
  // F-025-43：只信本扩展收到明确 _noop 后记录的缩写和首字母大写品牌。
  // 旧缓存仅凭键值相同不足以区分缩写和照抄。清空缓存时元数据随之删除。
  const known = new Set(Array.isArray(cache._noopTerms) ? cache._noopTerms : []);
  const retained = [];
  for (const k of Object.keys(cache)) {
    // 元数据键（_ver 版本戳等）不是译文，值本来就不是中文 → 必须先跳，
    // 否则下面的无中文判定会把版本戳吃掉，每次启动都判「跨版本」重清一次。
    if (k.charAt(0) === '_') continue;
    const v = cache[k];
    // G3-②（0.24 修复轮）：「值=键」分两种，键形态可区分 ——
    //   ① 含伪标签/占位符的序列化单元（`<i1>Steam</i1>`、`{{2}}Missing…`）：这是
    //      noop 分支有意写的「模型判定无需翻译」标记。删了下次启动重入队重送模型
    //      （实测每次启动 cleaned=2，白烧调用）。留着无害：lookupRaw 的 `c !== t`
    //      判据本来就不把它当译文贴屏，enqueue 的「缓存命中即 return」正是用途。
    //      注意它**同时**躲开下面两条删除规则（值=键 / 无中文）—— noop 标记按定义
    //      就是纯英文原文，只豁免「值=键」会被无中文规则照杀，等于没修。
    //   ② 纯文本的「值=键」（`Self': 'Self'`）：旧版本污染/模型照抄的脏数据，
    //      照旧清（dom-cache-retain-test 组 B 钉死这条）。
    // 两种形态键上可分（序列化单元必带 <iN>/{{N}}），故按形态豁免而不是全放过。
    const isNoopMark = v === k && /<i\d+>|\{\{\d+\}\}/.test(k);
    if (isNoopMark) continue;
    if (v === k && known.has(k) && /^[A-Z][a-zA-Z]*$/.test(k)) {
      retained.push(k);
      continue;
    }
    if (!v || v === k || !cjkRe.test(v)) { delete cache[k]; cleaned++; continue; }
    // P3-3：keep 表名字被硬译进缓存（Vortex→漩涡 / UE4SS→Ue4ss插件）。keep 的 key
    // 入队时就被 keepSet 拦了，缓存里存在就是旧版本污染 → 启动即清。
    if (keepSet.has(k)) { delete cache[k]; cleaned++; continue; }
  }
  if (retained.length) cache._noopTerms = retained;
  else delete cache._noopTerms;
  return cleaned;
}

function startDomTranslator(opts) {
  // P2-2：拿不到 body 必须明确返回 false。以前这里静默 return undefined，
  // 调用方照置 domStarted=true，之后所有定时器都对着一个不存在的 document 跑。
  if (typeof document === 'undefined' || !document || !document.body) return false;
  const { cfg, cache, failCache, termExact, lexicon, keepEn, translateBatch, translateConcurrently, log, save, saveCollect, saveFail, saveSuspectSeen } = opts;
  // 名字闸门三件套（index.js 注入）：
  //   nameGate       这段文本是不是模组名（状态层签名表 + 同族兜底）
  //   nameTranslationOf  是名字 → 只读 cache.json 查译文（D1 单一缓存源）
  //   unfinishedName 翻了一半的显示名（供日志/后续词级补翻）
  // 没有注入就整档退回 step2 老行为（名字走普通文本路）。
  const nameGate = typeof opts.nameGate === 'function' ? opts.nameGate : null;
  const unfinishedName = typeof opts.unfinishedName === 'function' ? opts.unfinishedName : null;
  const nameTranslationOf = typeof opts.nameTranslationOf === 'function' ? opts.nameTranslationOf : null;
  // F-023-36（2026-12-09）：名字闸门认出来、cache.json 却没有译文时，以前直接放弃 ——
  // 那行永远英文且没有任何补救通道。这个回调让 DOM 层能请求状态层补翻一次（限流在 index.js）。
  const requestNameRetranslate = typeof opts.requestNameRetranslate === 'function' ? opts.requestNameRetranslate : null;
  const isRestoredName = typeof opts.isRestoredName === 'function' ? opts.isRestoredName : null;
  // F-022-31（0.22）：下载链专用查缓存。模组链的 nameTranslationOf 已不再回退扫 `dlname:`
  // 前缀键（与 findCacheByStem 口径对齐、消跨档串味），所以下载文件名贴名必须走这条。
  const dlNameCacheOf = typeof opts.dlNameCacheOf === 'function' ? opts.dlNameCacheOf : null;
  // F-023-58：自产通知文案识别（index.js 注入的指纹表）。宿主会把我们发的通知原样
  // 渲染进页面，这里在**入队之前**认出来并整块跳过 —— 不进队列、不送模型、不写 domCache。
  const isSelfText = typeof opts.isSelfText === 'function' ? opts.isSelfText : null;
  // 0.18：状态层「同值异义」（名字==版本）集合，与 index.js 共用同一份判据
  const isMetadataValue = typeof opts.isMetadataValue === 'function' ? opts.isMetadataValue : null;
  // 出厂固定词/短语表（F-019-36，index.js 从 domCache.seed.json 筛出后注入）：
  // 常驻内存、不写 domCache、**不受「清空缓存」与 seed-skip 影响**。
  // 作用：固定 UI 词永远有稳定译文，不再送模型（本地 7B 会把 `Nexus Mods ID`
  // 串成别的模组译文，云端则每次口径可能不同）。
  // 0.19 审计修正（F-019-39）：它排在 lookupRaw 的**最后**（术语 → 词库 → cache →
  // 静态表），只当兜底。原先排在 cache 之前是为了压住 domCache 脏值，但 domCache 是
  // 活缓存、seed 是历史快照，压在上面等于让旧值盖住模型新译的；而 seed 本身还混着
  // 模组名/合集名，压在上面反而会盖坏名字。详见 lookupRaw 内的注释。
  const seedUiTerms = (opts.seedUiTerms && typeof opts.seedUiTerms === 'object' && !Array.isArray(opts.seedUiTerms))
    ? opts.seedUiTerms : null;
  // 采集是跨会话累积的素材，启动时接着上次的攒，不能每次清空
  const collected = new Set(Array.isArray(opts.collected) ? opts.collected : []);
  // 采集上限（审计 E5 补漏，2026-12-10）：collected.json 出厂是空的、开关关着时
  // 完全静止，但一旦打开采集模式，原本没有任何 truncate / 上限逻辑 —— 没有刹车。
  // 且 COLLECT_MAX 只限**条数**、不限**单条长短**。
  // 块级路径送进来的是「超长块整段」（MAX_LEN=3000 只是切片阈值、上不封顶），
  // 一条几万字符的 changelog 会整段进表 —— 5000 条 × 几 KB = 几十 MB，而
  // collected.json 每 4 秒**全量重写**，文件一胖写盘开销持续失控、且只增不减。
  // 采集目的是给固定词表当素材：词表键是短固定 UI 文案（真机 collected.json
  // 2228 条平均 23 字符、最长 589），几千字整段对词表没有匹配价值，只会挤占
  // 短句的条数额度 —— 所以超长条目**跳过不采**（不截断：截断点落在任意字符
  // 上会造出查不中的半句假词条，还占 Set 去重位；节点级单文本节点同样可能
  // 整段，同一口径一起堵）。由此 collected.json 体积有可算上界：
  // 5000 条 × ≤600 字符 ≈ 3 MB（含 JSON 引号/转义开销约 3.2 MB）。
  const COLLECT_MAX = 5000;
  const COLLECT_MAX_LEN = 600;   // 单条采集长度上限（字符）；超长条目跳过不采
  let collectFull = false;
  let collectLenWarned = false;  // 超长跳过只报一次 warn（与 collectFull 同风格）
  // cjk 可疑块指纹表（跨会话去重）：cjkSuspectN 只在单进程内存里计数，进程一退就清零
  // —— 同一可疑块每次启动都重记一条（translator.log 332 条里 `HELLDIVERS™ 绝地潜兵2`
  // 这类样本反复出现，53 次启动 × 每会话几条）。指纹落盘到 suspect-seen.json，
  // 重启后同一样本不再重复记；每会话另留一条汇总，诊断能力不丢（见 okUnit 内注释）。
  const SUSPECT_SEEN_MAX = 200;
  const suspectSeen = new Set(
    Array.isArray(opts.suspectSeen) ? opts.suspectSeen.filter((x) => typeof x === 'string') : []
  );
  let suspectSeenDirty = false;
  let suspectSeenTimer = null;
  let suspectSuppressed = 0;
  let suspectSummaryLogged = false;
  // 名字候选记录（noteNameCandidate 写入，unfinishedName 诊断用；有上限，防内存涨）
  const nameCandidates = new Map();
  const LATIN_NAME_RE = /[A-Za-z]/;
  const failed = failCache || {};
  // 明确「保持英文」的名字（gamenames-keep.json）：不送模型、不记失败、不当成待翻。
  // 不能再靠「往 cache 里写值=原文」来表达 —— 下面就有一条自清洗专门删这种条目。
  const keepSet = keepEn instanceof Set ? keepEn : new Set();
  // 每条最后一次失败的时间：只有 failed 计数没有时间，idleRevive 每 10 秒把 failed<4 的全放回去，
  // 结果是「必失败的条目」10 秒重试一次、无限循环（实测 inZOI 那条烧了几十次调用）。用它做冷却。
  // 启动时用 index 传来的 lastFailInit（failCache.json 的最后写入时间）给已有失败条目播种：
  // lastFail 是内存 Map，重启后归零 → 重启后立即对同一批失败条目全速重试，配置错误时
  // 每次重启都白打一轮请求 + 刷一屏错误日志。文件 mtime 是「最晚一次失败」的保守近似。
  const lastFail = new Map();
  // retrySweep 的「放行票」：退避到点给key发一张，入队时核销（一次一焚）。
  // 计数不删——删了就永远是首轮，累加不到 MAX_TRY+1，永久放弃永不到位（P0-1）。
  const sweepPass = new Set();
  if (opts.lastFailInit) {
    for (const k of Object.keys(failed)) {
      if (k === '_ver') continue;
      lastFail.set(k, opts.lastFailInit);
    }
  }
  let collectTimer = null;
  if (typeof document === 'undefined' || !document.body) return;

  // ── 右键菜单：只用 Vortex 官方 registerAction（index.js: mods-action-icons 300/301/302）──
  // 0.16.3 曾在这里自建 DOM 浮层（contextmenu + preventDefault + 自画 div），
  // 结果 preventDefault 挡不住 Vortex 的 React 菜单 → 原生菜单和自画浮层同时弹出，
  // 且「重新翻译此名/保留此英文」与官方「翻译此模组/这个名字保留英文」功能重复。
  // 已整段移除：任何右键交互都不许在 DOM 层接管。

  // ── 实时状态（设置页的「实时队列」面板直接读这个对象）──
  const live = opts.statusRef || {};
  live.inflight = [];      // [{ text, start }]  本批正在翻的
  live.recent = [];        // [{ text, zh, ok, ms }]  最近完成的（新→旧）
  live.queued = 0;
  live.ok = 0;
  live.fail = 0;
  live.hits = 0;           // 词库/缓存直接命中（0 次模型调用）
  // 用户 2026-12-08 22:34：「哪些是没有进模型翻译的？哪些词，哪些缓存」
  // 光有数字回答不了「哪些」，这里留最近命中的原文给面板列出来。
  live.recentHits = [];
  live.skipped = 0;
  live.modelDown = false;
  live.lastBatchAt = 0;
  live.groups = 0;         // 当前真正在飞的组数
  live.lastDoneAt = 0;     // 上一批完成时间（面板空闲时显示「x 秒前完成」）
  live.per = 0;            // 上一批拆分出的组数
  live.lanes = 0;

  /** 只记原文不动 hits（noop 那条的 hits 由批次末尾按 noopN 统一累加，避免重复计）。 */
  const noteHitList = (t) => {
    const s = String(t == null ? '' : t).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!s) return;
    if (!Array.isArray(live.recentHits)) live.recentHits = [];
    if (live.recentHits.indexOf(s) === -1 && live.recentHits.length < 24) live.recentHits.push(s);
  };
  /** 命中（词库/缓存/判定无需翻译）：计一次 hits，并记下原文供面板显示「哪些词没进模型」。 */
  const noteHit = (t) => {
    live.hits++;
    noteHitList(t);
  };

  // 启动自检：清洗假翻译（译文=原文 / 译文不含中文），否则对应文本永久卡在英文
  {
    const cleaned = cleanStaleCache(cache, keepSet, CJK);
    if (cleaned > 0) { log('info', 'dom cache self-clean', { cleaned }); if (save) save(); }
  }

  // ── 标签分类 ──
  // 整棵跳过（内容不是可见文案，或者翻了会坏）
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'SVG', 'PATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED']);
  // 整块以占位符保留（不送翻，原样插回去）
  // PRE 也算原样保留：回填时 norm() 会把所有空白（包括换行）折叠成一个空格，
  // 多行 pre 会被粘成一行、排版塌掉。宁可整块不翻，也不要翻坏。
  const RAW_TAGS = new Set(['CODE', 'KBD', 'VAR', 'SAMP', 'TT', 'MATH', 'PRE']);
  // 行内元素：保留成 <iN>…</iN>，回填时 clone 原节点，链接与样式都保住
  const INLINE_TAGS = new Set(['A', 'B', 'STRONG', 'EM', 'I', 'U', 'S', 'SMALL', 'MARK', 'SUB', 'SUP',
    'SPAN', 'FONT', 'CITE', 'Q', 'ABBR', 'TIME', 'INS', 'DEL', 'BDI', 'BDO']);
  // 块级：段落单元的边界
  const BLOCK_TAGS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'DD', 'DT',
    'BLOCKQUOTE', 'FIGCAPTION', 'SUMMARY', 'CAPTION', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE',
    'HEADER', 'FOOTER', 'MAIN', 'NAV', 'FORM', 'FIELDSET', 'ADDRESS', 'LABEL', 'PRE']);
  // 这些块整块替换会把控件/图标干掉 → 退回节点级
  const UNSAFE_SEL = 'button,input,select,textarea,[role="button"],[contenteditable="true"],video,audio,canvas,iframe';
  // 菜单/工具栏里的块不整块替换（里面是图标 + 短标签，整块换会把图标清掉）
  const NO_BLOCK_SEL = 'button,[role="button"],nav,[class*="menu"],[class*="toolbar"],[class*="breadcrumb"],[class*="pagination"],[class*="sidebar"]';
  // 通知 / 弹窗是 React 控件区：这里的元素常常绑着点击回调（不只是跳转），整块重建会把
  // 它们换掉，React 回来更新时找不到节点就陷入重渲染循环（Vortex 2.9.0 更新通知的下载
  // 按钮就是这个情况）。所以在这片区域里，链接也一并当交互元素，只改文字、不重建 DOM。
  // 但 changelog / 简介这类内容区常常就显示在弹窗里，里面的链接是纯外链，而且整块翻
  // 译文才连贯 —— 命中内容区就维持原样，不加严，免得长文翻译质量倒退。
  // 只保留「确定是纯内容区」的四个。原来还挂着 note / summary / preview 三个，
  // 但它们是子串匹配，太宽：任何叫 xx-preview、xx-summary 的容器都会被当成内容区，
  // 于是里面的 <a href> 不再算交互元素 → 整块重建把链接节点换掉。
  // 后果取决于那个链接是不是 React 绑了 onClick 的（0.15.9 卡死就是按钮被换掉这一套）。
  // 取证：Vortex 2.9 前端包里搜不到任何 note-panel / summary-bar / preview-strip 这类
  // 容器类名（命中的全是 AWS/markdown 的无关字符串），即这三个在现实里基本不命中，
  // 去掉它们不会让任何真实页面少翻一个字 —— 纯粹是拆掉一个没用的定时炸弹。
  // F-022-04 实修（2026-12-08）：`[class*="prose"]` 也加进来 —— 简介容器
  // `nxm-prose nxm-prose-bbcode` 里的外链全是 Nexus 站内/站外 URL（比如
  // `Special thanks to … <a>https://www.nexusmods.com/...`），点开就是跳转，不是
  // React 绑了 onClick 的控件；从严判死只会把一段话拆成碎片、且留一堆英文
  // （诊断日志 `degrade:unsafe` where=li 实证）。`nxm-prose-compare` 那类对比滑块
  // 里的 `<input type=range>` 仍会被 UNSAFE_SEL 拦住，不受这条放宽影响。
  const CONTENT_TEXT_SEL = '[class*="changelog"],[class*="description"],[class*="markdown"],[class*="readme"],[class*="prose"]';

  const ATTRS = ['title', 'placeholder', 'aria-label'];
  const ownedText = new WeakMap();
  const ownedAttrs = new WeakMap();
  const ownedBlocks = new WeakMap();
  let ownershipObserver = null;
  let invalidatedWrites = 0;

  function invalidateRemovedWrites(root) {
    const pending = [root];
    while (pending.length > 0) {
      const node = pending.pop();
      if (ownedText.delete(node)) invalidatedWrites++;
      if (ownedAttrs.delete(node)) invalidatedWrites++;
      if (ownedBlocks.delete(node)) invalidatedWrites++;
      for (const child of node.childNodes) pending.push(child);
    }
  }

  function invalidateOwnedWrites(records) {
    for (const change of records) {
      const target = change.target;
      if (change.type === 'attributes') {
        if (ownedAttrs.get(target)?.delete(change.attributeName)) invalidatedWrites++;
      } else if (change.type === 'characterData') {
        if (ownedText.delete(target)) invalidatedWrites++;
      } else if (change.type === 'childList') {
        for (const node of change.removedNodes) invalidateRemovedWrites(node);
      }
      let el = target.nodeType === 1 ? target : target.parentElement;
      for (; el; el = el.parentElement) {
        if (ownedBlocks.delete(el)) invalidatedWrites++;
        // 行被复用时，宿主可能只改了可见内容，留下同值的提示属性。
        if (change.type !== 'attributes' && ownedAttrs.delete(el)) invalidatedWrites++;
      }
    }
  }

  function drainOwnedWrites() {
    if (ownershipObserver) invalidateOwnedWrites(ownershipObserver.takeRecords());
  }

  function finishOwnedWrites(isOwn) {
    if (ownershipObserver) {
      invalidateOwnedWrites(ownershipObserver.takeRecords().filter((change) => !isOwn(change)));
    }
  }

  function rememberTextWrite(node, before, block) {
    const after = node.nodeValue;
    if (before === after) return;
    const previous = ownedText.get(node);
    ownedText.set(node, {
      before: previous && previous.after === before ? previous.before : before,
      after, parent: node.parentNode, block,
    });
  }

  function writeOwnedAttribute(el, attr, before, after) {
    if (before === after) return;
    drainOwnedWrites();
    el.setAttribute(attr, after);
    finishOwnedWrites((change) => change.target === el && change.attributeName === attr);
    if (el.getAttribute(attr) !== after) return;
    let attrs = ownedAttrs.get(el);
    if (!attrs) ownedAttrs.set(el, attrs = new Map());
    const previous = attrs.get(attr);
    attrs.set(attr, {
      before: previous && previous.after === before ? previous.before : before,
      after, parent: el.parentNode,
    });
  }
  const MAX_LEN = 3000;   // 单个翻译单元上限；超过则切分成多片（见 splitUnit）
  const PART_LEN = 800;   // 超长块切片目标长度（本地 7B 一次 800 字符最稳，不会截断）

  // ── 重试预算 ──
  // failed[键] 的取值语义（持久化在 failCache.json，负数不要当成脏数据）：
  //   > 0       可重试失败次数，按 BACKOFF 退避；到 MAX_TRY+1 就是永久放弃
  //   -1        判定「不可译」：模型连续两次原样返回，或原文本身没有可译内容。
  //             永不自动重试 —— 之前没有这一档，模型稳定照抄的条目（inZOI Vortex Extension
  //             这类专名）会每 10 秒复活一次、无限烧调用。
  const MAX_TRY = RETRY_MAX;
  const BACKOFF = [45e3, 4 * 60e3, 15 * 60e3];   // 第 1/2/3 次重试前的等待
  const UNTRANSLATABLE = -1;
  // 同一段文字被「可见即复活」的上限：用户盯着看也只给 2 次补充机会，再多就是白烧
  const MAX_VISIBLE_REVIVE = 2;

  // 只有这些「内容容器」里的块才允许整块重建 DOM。
  // 其它地方（设置页、列表、卡片，都是 React 高频重渲染的区域）一律只改文本节点，
  // 绝不删节点 —— 否则 React 下次 insertBefore 找不到它记得的节点就整页崩
  //
  // F-022-04 实修（2026-12-08，证据来自常驻诊断 `dom skip reasons`）：
  // 模组详情的简介/说明容器是 `nxm-prose nxm-prose-bbcode`（2.12 asar 实证）——
  // 它原先不在这张表里，于是两道闸门同时把它挡在门外，用户看到「简介整段英文」：
  //   ① `!isContentBox(el) && el.children.length > 12 → 'nodelevel'`：BBCode 简介里
  //      `<br>`/`<img>`/`<a>` 一堆，子元素轻松过 12 → 整块拒翻（诊断日志 `degrade:many-children`
  //      where=div.nxm-prose.nxm-prose-bbcode）；
  //   ② 简介里的外链（`https://www.nexusmods.com/...`）让 `canBlockReplace` 从严判死
  //      （`degrade:unsafe` where=li）→ 只能退回节点级，于是一段话被拆成一堆碎片。
  // 列入内容区后：整块序列化送翻、回填一次完成，链接只是外链（点开就是浏览器跳转），
  // 不存在「重建 DOM 把 React 的 onClick 节点换掉」的风险 —— 与 changelog 同一类。
  const CONTENT_SEL = '[class*="changelog"],[class*="description"],[class*="markdown"],[class*="readme"],' +
    '[class*="prose"],[class*="install"],[class*="note"],[class*="summary"],[class*="tooltip"],[class*="preview"],' +
    '[class*="modal"],[class*="dialog"],[class*="notification"],[class*="toast"]';

  // ── 本地静态词典：整包词条 + 固定术语，命中即换，0 次模型调用、0 token ──
  const lex = lexicon || {};
  const lexLower = new Map();
  const lexNorm = new Map();       // 空白规范化后的索引（DOM 里的空白和词库里的换行对不上）
  for (const k of Object.keys(lex)) {
    if (typeof lex[k] !== 'string') continue;   // 嵌套对象（i18next 点路径结构）不是译文，跳过
    const lk = k.toLowerCase();
    if (!lexLower.has(lk)) lexLower.set(lk, lex[k]);
    const nk = normText(k);
    if (nk && !lexNorm.has(nk)) lexNorm.set(nk, lex[k]);
  }

  function normText(s) {
    // 先剥零宽再折叠空白，与 index.js 的 normKey 逐字节同口径（组 9 对拍）
    return String(s == null ? '' : s).replace(ZW_RE, '').replace(/\s+/g, ' ').trim();
  }

  /** 最小 HTML 实体解码。serialize 的 esc() 把 & < > 转义成实体送给模型，
   *  而 applyInPlace 是直接写 nodeValue（不像 restore 走 innerHTML 会被浏览器解码），
   *  不解的话页面上会显示「Q&amp;A」。只处理这 6 个，不做完整 HTML 解码。 */
  function unescapeMin(s) {
    return String(s == null ? '' : s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');          // & 放最后，避免把 &amp;lt; 二次解码
  }

  /** 「["LogicMods Load Order"]」这种被 JSON 包了一层的标题：
   *  Vortex 渲染扩展注册的页面标题时会把它变成 JSON 数组字符串，
   *  翻译只该换里面的字，外壳不该跟着显示在界面上。 */
  const JSON_SHELL = /^\s*\[\s*"([\s\S]*)"\s*\]\s*$/;
  function shellInner(s) {
    // 壳可能被伪标签包着（块级序列化后是 <i1>["X"]</i1>），先剥掉伪标签再判断
    const plain = String(s == null ? '' : s).replace(/<\/?i\d+>/g, '');
    const m = plain.match(JSON_SHELL);
    return m ? m[1] : null;
  }
  function stripShell(src, zh) {
    if (zh == null) return zh;
    if (shellInner(src) == null) return zh;
    // 译文可能是 ["…"]，也可能是 <i1>["…"]</i1>：只剥括号和引号，标签留着
    const m = String(zh).match(/^(<i\d+>)?\s*\[\s*"([\s\S]*)"\s*\]\s*(<\/i\d+>)?$/);
    if (m) return (m[1] || '') + m[2] + (m[3] || '');
    return zh;
  }

  // ── 队列 ──
  // 队列里同时放两种单位：段落单元（序列化后的 src，含伪标签）与节点级纯文本
  const queue = new Set();
  const queueMeta = new Map();          // src -> { ts, visible }
  const pendingBySrc = new Map();       // src -> Set<el>  等待回填的元素（块级）
  // 诊断（P-NAME-05）：闸门认得出是模组名、却查不到译文 → 这行会一直是英文。
  // 把「屏幕上真实显示的那串文本」原样记下来，才有据可查它是 fileInfo.name、
  // 压缩包整串、还是 `英文 - 中文` 拼装名。零副作用，只写日志，上限 40 条去重。
  const nameMissSeen = new Set();
  function logNameMiss(t, el) {
    if (nameMissSeen.size >= 40 || nameMissSeen.has(t)) return;
    nameMissSeen.add(t);
    try {
      const row = el && el.closest ? el.closest('.mod-table-row,[class*="table-row"],[class*="mod-row"]') : null;
      const rowTxt = row ? String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90) : '';
      log('info', 'name miss', { t: String(t).slice(0, 110), row: rowTxt });
    } catch (e) { /* 日志失败不影响翻译 */ }
  }

  // 同一条失败原因（模型连不上 / 返回不是 JSON 数组）会在每个批次各打一条 warn，
  // 8 天刷出 238 条同名记录 —— 而它偏偏是唯一记录「模型为什么翻不动」的通道，
  // 不能降成 debug，只能按 err 前缀聚合：同前缀 60 秒内只记首次，窗口过后再记一次
  // 并带上这段时间里被折叠掉的次数（repeat）。真信号一条不丢，刷屏砍掉。
  const BATCH_WARN_WINDOW = 60 * 1000;
  const batchWarnSeen = new Map();      // err前缀 -> { at, n }
  function logBatchWarn(meta) {
    const key = String((meta && meta.err) || 'no-err').slice(0, 40);
    const now = Date.now();
    const prev = batchWarnSeen.get(key);
    if (prev && now - prev.at <= BATCH_WARN_WINDOW) { prev.n++; return; }
    const folded = prev ? prev.n : 0;
    batchWarnSeen.set(key, { at: now, n: 1 });
    const out = Object.assign({}, meta);
    if (folded > 0) out.repeat = folded;
    log('warn', 'dom batch detail', out);
  }

  // ── 「为什么跳过」常驻诊断（2026-12-08 用户批准：可以一直留着）──────────────
  // 症状：界面上某段还是英文，日志里**什么都没有** —— 因为它压根没送翻，而是在某道
  // 闸门静默 return 了（长度/噪声/半句/名字闸门/不能整块重建/失败冷却…）。
  // 这个通道专门回答「是哪道闸门、样本长什么样」，一条日志就能定案，不用再靠猜。
  // 三条硬约束：
  //   1) 纯观测：不送入队、不送模型、不写缓存、不改任何判定结果（只读字符串/元素）；
  //   2) 限流：每 8 秒汇总一条，每条原因最多留 3 个样本 + 2 个元素形态，永不刷屏；
  //   3) 常驻：不是临时探针（用户明确要求留着），出问题随时看 translator.log；
  //      `cfg.skipDiag === false` 可关，默认开。
  const SKIP_WINDOW_MS = 8000;
  const SKIP_SAMPLES = 3;
  let skipStats = {};            // kind -> reason -> { n, samples:[], where:[] }
  let skipTimer = null;
  function skipDiagOn() { return !(cfg && cfg.skipDiag === false); }

  /** 元素形态（只取 tag + 前两个 class）：定位「是哪个容器」比文字更有用 */
  function descOf(el) {
    try {
      if (!el || el.nodeType !== 1) return '';
      const cls = String(el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      const tag = String(el.tagName || '').toLowerCase();
      return tag + (cls ? '.' + cls : '');
    } catch (e) { return ''; }
  }

  /** 记一次「跳过」。kind：text / block / node / attr / unit。绝不能抛。 */
  function noteSkip(kind, reason, sample, el) {
    if (!skipDiagOn()) return;
    try {
      let bucket = skipStats[kind];
      if (!bucket) { bucket = {}; skipStats[kind] = bucket; }
      const key = String(reason || 'unknown').slice(0, 40);
      let row = bucket[key];
      if (!row) { row = { n: 0, samples: [], where: [] }; bucket[key] = row; }
      row.n += 1;
      const s = String(sample == null ? '' : sample).replace(/\s+/g, ' ').trim().slice(0, 90);
      if (s && row.samples.length < SKIP_SAMPLES && row.samples.indexOf(s) < 0) row.samples.push(s);
      const w = descOf(el);
      if (w && row.where.length < 2 && row.where.indexOf(w) < 0) row.where.push(w);
      if (!skipTimer) {
        skipTimer = setTimeout(flushSkipStats, SKIP_WINDOW_MS);
        // Electron 里定时器会把进程钉住不退；诊断不该有这种副作用
        if (skipTimer && typeof skipTimer.unref === 'function') skipTimer.unref();
      }
    } catch (e) { /* 诊断失败绝不影响翻译 */ }
  }

  /** 哪些 reason 属于「正常现象」——不写日志（整窗全是这些时一个字都不写）。
   *  这条通道要**常驻**，就必须在页面空闲时闭嘴：未过滤时实测每 8 秒 n≈1900、
   *  一行 3~4KB，一小时能把 translator.log 轮转掉一遍，真信号反而被埋掉
   *  （2026-12-08 首次上线后的日志体量实证）。
   *  判据：文本已经是中文 / 是代码块 / 是点名保留英文 / 是纯数字或非拉丁文字 → 无害。 */
  function skipBenign(reason) {
    const r = String(reason);
    if (r.endsWith('has-cjk')) return true;          // 已经是中文（最多是「中英混排」，另有守卫）
    if (r.endsWith('no-letters')) return true;       // 纯数字 / 韩文日文（拉丁判据本来就不认）
    if (r.endsWith(':size')) return true;            // 太短："0"、"浏览"
    if (r === 'keep' || r === 'skiptag' || r === 'rawtag' || r === 'zhskip') return true;
    if (r === 'username' || r === 'name-known') return true;   // 作者名/已知名字：另有 name miss 通道
    if (r.startsWith('noise:')) return skipBenignNoise(r.slice(6));
    const m = r.match(/(?:^|:)noise:([^:]+)$/);      // unit:noise:xxx / trans:noise:xxx
    if (m) return skipBenignNoise(m[1]);
    return false;
  }

  /** noise 子标签里哪些算「设计上就该跳过」（见 skipBenign 注释） */
  function skipBenignNoise(tag) {
    return ['meta-value', 'hex-color', 'version', 'version-name', 'size', 'speed', 'digits',
      'symbols', 'kebab', 'css', 'url', 'path'].indexOf(String(tag)) >= 0;
  }

  /** 汇总一条：`dom skip reasons` —— 每个 kind/reason 带计数与样本，然后清零重新计。
   *  只报「非正常跳过」（`n`）；无害跳过的次数折进 `q`（用来确认通道还活着）。 */
  function flushSkipStats() {
    skipTimer = null;
    try {
      const kinds = Object.keys(skipStats);
      if (!kinds.length) return;
      const by = {};
      let n = 0, q = 0;
      for (const k of kinds) {
        const reasons = skipStats[k];
        const dump = {};
        for (const r of Object.keys(reasons)) {
          const row = reasons[r];
          if (skipBenign(r)) { q += row.n; continue; }
          dump[r] = row; n += row.n;
        }
        if (Object.keys(dump).length) by[k] = dump;
      }
      skipStats = {};
      if (n > 0) log('info', 'dom skip reasons', { sec: SKIP_WINDOW_MS / 1000, n, q, by });
    } catch (e) { /* ignore */ }
  }

  let flushTimer = null;
  let saveTimer = null;
  let flushing = false;
  const configEnabled = () => !cfg || (cfg.enabled !== false && cfg.domTranslate !== false);
  let domEnabled = configEnabled();
  let requestScope = new AbortController();
  let probing = false;
  let discardedWork = 0;
  let discardLogAt = 0;
  const isCurrent = (scope) => scope === requestScope && domEnabled && configEnabled();
  const canRequest = () => syncConfig() && (!opts.canSend || opts.canSend());
  const requestConfig = (scope) => ({ ...cfg, runtimeSignal: scope.signal });
  let writing = false;
  // 写入期间 MutationObserver 的回调直接被丢掉：如果 React 在我们写的时候同步重渲染
  // （redux dispatch 常常同步），那批 mutation 就永久丢失，元素停在英文等 2 秒后的重扫。
  // 改成「先记一笔，写完立刻补扫一次」。
  let pendingAfterWrite = false;
  // 页面自上次扫描后是否变化过。rescan 原来无条件每 2 秒 walk(document.body) 一遍，
  // 列表页挂机（200+ 模组、已经全中文）也照跑，白烧 CPU。没有变更就直接跳过。
  let docDirty = true;
  let modelDown = false;                // 连续 2 轮 0 成功 → 判定模型挂机，暂停重试

  // ── 抗卡死三件套（2026-10-21 修复 Vortex 更新下载时 renderer 吃满一个核）──
  // 1) 拉锯熔断：同一文本节点被改写超过 WRITE_PATIENCE 次就判定「写了被还原、还原了再写」
  const writeCount = new WeakMap();     // el -> Map<原文, 已改写次数>（不能按 textNode 记，会被重建）
  const WRITE_PATIENCE = 6;
  const PINGPONG_COOL_MS = 60000;       // 熔断后的**首轮**冷却时长，之后逐轮翻倍
  // 同一节点最多解冻几轮。以前每 60 秒无条件解冻一次，真机上出现过一个会话冻 1500 次的
  // 节点（日志 n max=1500 / 149 条，约 2980 次熔断 = 2 万多次被回滚的写入）：
  // 那是 React 每次重渲染都把文本还原、我们每次又写回去的死循环，解冻只是让它再来一遍。
  // 现在按轮次翻倍退避（60s→120s→240s），到第 4 轮就不再解冻（本会话放弃该节点）。
  // 节点被重建时 WeakMap 自然失效，换页/重渲染后新节点仍会正常翻译。
  const PINGPONG_MAX_ROUNDS = 4;
  let pingPong = 0;                     // 被熔断的节点总数（面板可看）
  const coolRounds = new WeakMap();     // el -> 已冻结轮次

  /** 第 round 轮冷却时长（毫秒）。baseMs 由调用方传入而不是直接读模块常量：
   *  tests/ 的沙箱按函数名切源码再 new Function，函数体碰模块级变量就是 ReferenceError。 */
  function pingPongCoolMs(round, baseMs) {
    const base = Number(baseMs) > 0 ? Number(baseMs) : 60000;
    const n = Math.max(1, Number(round) || 1);
    return base * Math.pow(2, n - 1);
  }

  /** 拉锯熔断唯一实现（node / name / attr / block / author / applyUnit 六个入口共用）。
   *  返回 true = 这次改写放行；false = 已熔断，调用方必须放弃本次写入。
   *  冷却而不是永久放弃：拉锯多半是「那阵子在高频重渲染」，冷却后摘标记、清计数，
   *  再给一次机会；还在拉锯就按轮次翻倍退避，冻满 PINGPONG_MAX_ROUNDS 轮就本会话放弃。
   *  kind 只进日志口径（'write ping-pong cooled (name)'），测试按它分辨是哪条路径。 */
  function coolIfPingPong(el, key, kind) {
    let bucket = writeCount.get(el);
    if (!bucket) { bucket = new Map(); writeCount.set(el, bucket); }
    const wc = (bucket.get(key) || 0) + 1;
    bucket.set(key, wc);
    if (wc <= WRITE_PATIENCE) return true;
    const round = (coolRounds.get(el) || 0) + 1;
    coolRounds.set(el, round);
    try { el.setAttribute('data-zh-skip', '1'); } catch (e) { /* ignore */ }
    if (round < PINGPONG_MAX_ROUNDS) {
      try {
        setTimeout(() => {
          try { el.removeAttribute('data-zh-skip'); } catch (e) { /* ignore */ }
          const b = writeCount.get(el);
          if (b) b.delete(key);
        }, pingPongCoolMs(round, PINGPONG_COOL_MS));
      } catch (e) { /* ignore */ }
    }
    pingPong += 1;
    if (pingPong === 1 || pingPong % 20 === 0) {
      log('warn', 'write ping-pong cooled (' + kind + ')', { n: pingPong, sec: pingPongCoolMs(round, PINGPONG_COOL_MS) / 1000, round, sample: String(key).slice(0, 60) });
    }
    return false;
  }
  // 2) 补扫退避：连续补扫次数越多，间隔越长，杜绝 120ms 一次的自持全树重扫
  let burst = 0;
  let lastBurstAt = 0;
  let afterWriteTimer = null;
  const BURST_GAPS = [120, 120, 300, 1000, 3000, 8000];
  const BURST_ALERT = 6;
  // 3) 扫描时间预算：单次 walk 超预算就收手，剩下的下一轮接着扫，不让长任务卡主线程
  const WALK_BUDGET_MS = 60;
  let walkTruncated = 0;
  let resumeNode = null;                // 被时间预算截断时的断点，下一轮从这里继续
  let downStreak = 0;

  // 可见性优先：用户正在看的弹窗/面板插队，不再被后台文本饿死
  const viewH = () => (typeof window !== 'undefined' && window.innerHeight) || 900;
  function inViewport(el) {
    try {
      const r = el.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return false;
      return r.bottom > 0 && r.top < viewH() && r.right > 0;
    } catch (e) { return false; }
  }

  /* ── 插队系统（F-023-40，2026-12-09 用户要求）──────────────────────────────
   * 症状（用户原话）：「随着用户已经滑动到另外的很长的地方去了，但是因为你排队还在翻译
   *   前面的，所以就他妈得等很久」。
   * 旧实现：`visible` 只在 enqueue 那一刻取一次，之后永不更新 → 越滚越不匹配。
   * 现在改为按需重算：**焦点块（正在输入/点击的）→ 视口内 → 离视口中心近的** 依次插队，
   * 其余仍按页面从上到下，保证不会饿死。
   * 成本控制：遍历 queueMeta（队列全集，只做 map 迭代，不打 rect），
   * 只有「元素还挂在 DOM 上」的条目才真的量 rect，且最多 PRIO_MAX 条；
   * 由 PRIO_MS 节流，扫描结束 / 滚动停下（debounce）/ 每批取样前各触发一次。
   */
  const PRIO_MS = 1000;
  const PRIO_MAX = 500;
  let prioAt = 0;
  let prioLogAt = 0;   // 「queue priority」日志节流（5 秒一条）

  function refreshQueuePriority(force) {
    const now = Date.now();
    if (!force && now - prioAt < PRIO_MS) return 0;
    prioAt = now;
    const mid = viewH() / 2;
    // 焦点块先定位：用户此刻真正在操作的地方，永远排第一
    let ae = null;
    try { ae = (typeof document !== 'undefined' && document.activeElement) || null; } catch (e) { ae = null; }
    if (ae && (ae === document.body || ae === document.documentElement)) ae = null;
    let measured = 0;                 // 真的量了 rect 的条数（成本上限管这个）
    let visN = 0, focusN = 0;
    // F-023-42（2026-12-09 04:5x 真机日志钉死）：以前遍历 pendingBySrc —— 那是**元素索引**，
    // 虚拟列表复用节点时 applyPending 会把元素删光，于是上千条队列只剩十几条能测，
    // 日志实测 `pending:29 / metas:137 / queued:137`（metas 与 queued 完全相等，说明 queueMeta 是好的）。
    // 现在遍历 queueMeta（= 队列全集）：
    //   · 没有元素 ⇒ 这一条此刻不在 DOM 上 ⇒ **不可能在视口里**，visible 直接判 false
    //     （这是定义上的推论，不是估计）；滚动回它时 enqueue 会重新挂元素，下一轮自然变可见。
    //   · 有元素才量 rect，仍受 PRIO_MAX 限。
    for (const [src, meta] of queueMeta) {
      if (!meta) continue;
      delete meta.focus;
      const els = pendingBySrc.get(src);
      if (!els || els.size === 0) {
        meta.visible = false;
        delete meta.dist;
        continue;
      }
      if (measured >= PRIO_MAX) continue;   // 预算用完：保留上一轮结论，不瞎改
      measured++;
      let bestD = Infinity;
      let hasV = false;
      for (const el of els) {
        if (!el || !el.isConnected) continue;
        if (ae && !meta.focus && (el === ae || (el.contains && el.contains(ae)))) meta.focus = true;
        let r;
        try { r = el.getBoundingClientRect(); } catch (e) { continue; }
        if (!r || (r.width === 0 && r.height === 0)) continue;
        if (r.bottom <= 0 || r.top >= viewH() || r.right <= 0) continue;
        hasV = true;
        const d = Math.abs((r.top + r.bottom) / 2 - mid);
        if (d < bestD) bestD = d;
      }
      meta.visible = hasV;
      if (hasV) meta.dist = bestD; else delete meta.dist;
      if (hasV) visN++;
      if (meta.focus) focusN++;
    }
    // 插队是否真的在工作，只能靠日志看（用户看不到内部优先级）。
    // 5 秒一条，只报「待翻总数 / 视口内 / 焦点块」，刷不出来也不刷屏。
    //
    // F-023-42（2026-12-09 04:4x 真机日志暴露）：`pending` 恒为 1、`queued` 上千
    // —— 说明优先级只在 1 条上生效，其余上千条的 visible/dist 永远是入队那一刻的值。
    // 已定案（04:5x 日志 `pending:29 / metas:137 / queued:137`：metas 与 queued 完全相等）
    // → queueMeta 是好的，是 pendingBySrc 塌了；改成遍历 queueMeta 之后，队列全集都被覆盖。
    const now2 = Date.now();
    if (measured > 0 && now2 - prioLogAt > 5000) {
      prioLogAt = now2;
      log('info', 'queue priority', {
        measured, visible: visN, focus: focusN,
        pend: pendingBySrc.size, metas: queueMeta.size, queued: queue.size,
      });
    }
    return measured;
  }

  /** 滚动/尺寸变化后重排（debounce 300ms，滚动过程中不跑，避免抢主线程） */
  let prioTimer = null;
  function schedulePriorityRefresh() {
    if (prioTimer || !configEnabled()) return;
    prioTimer = setTimeout(() => {
      prioTimer = null;
      try {
        const v = refreshQueuePriority(true);
        // 有可见待翻项 → 立刻催一批（不等 250ms 的常规排期），这才叫插队
        if (v > 0 && queue.size > 0) scheduleFlush(60);
      } catch (e) { /* 诊断失败不影响翻译 */ }
    }, 300);
    if (prioTimer && typeof prioTimer.unref === 'function') prioTimer.unref();
  }

  /** 不该翻的东西：颜色值、版本号、文件大小、CSS 类名、纯数字、下载文件名、本地路径… */
  /** 半句碎片（结构未稳）：悬挂 "(" 未配对、或裸虚词结尾。
   *  来源：React 并发渲染把一句话撕成两段的中间态（实测 "File permission errors (" 单独成节点）。
   *  单独送翻既翻不出东西又会让整批失败 → 宁可留一轮英文，等结构补齐再翻。
   *  问号/句号收尾的完整句（"What are you waiting for?"）不算——虚词表要剥标点后再判，
   *  且带终止标点的句子视为完整。 */
  function isHalfSentence(s) {
    const t = String(s == null ? '' : s).trim();
    if (!t) return false;
    // 括号未配对（悬挂）："(" 比 ")" 多 → 中间态
    let open = 0, close = 0;
    for (const ch of t) { if (ch === '(') open++; else if (ch === ')') close++; }
    if (open > close) return true;
    // 终止标点收尾视为完整句（"What are you waiting for?" / "Done."）
    if (/[?.!…:;,]$/.test(t)) return false;
    const words = t.split(/[^A-Za-z'-]+/).filter(Boolean);
    const last = words.length ? words[words.length - 1].replace(/[''-]+$/, '') : '';
    if (last && DANGLING_WORDS.test(last)) return true;
    return false;
  }

  /** 0.18 元数据列护栏（结构判定，不看文本内容）。
   *  Vortex 2.10.1 asar 实证：经典视图 `renderAttribute` 拼 `cell-<attribute.id>`，
   *  版本列 `{id:"version"}` → `td.cell-version`；测试版 `TableCell` 只有
   *  `nxm-table-cell` + `role=gridcell`，不带列 id → 必须靠表头行 + 列序号。
   *  护栏内全部常量自包含（沙箱可抽），表头解析按 grid 缓存 5 秒。 */
  function columnGuard(el) {
    if (!el || !el.closest) return false;
    const IDS = columnGuard.IDS || (columnGuard.IDS = new Set([
      'version', 'size', 'filesize', 'modsize', 'author', 'date', 'installed',
      'endorsements', 'endorsement', 'status', 'category', 'source', 'rating', 'id',
    ]));
    // 不能用 \b：中文不是 \w，「版本 」后面接空格不构成词边界（桩测试第一轮 4 红）
    const RE = columnGuard.RE || (columnGuard.RE = /^(安装时间|启用时间|下载时间|模组大小|已点赞|版本|版号|大小|作者|日期|时间|点赞|状态|分类|来源|评分|Endorsements?|Mod size|Version|Ver\.?|Category|Author|Rating|Source|Status|Size|Date|Time)(?![A-Za-z\u4e00-\u9fff])/i);
    const CACHE = columnGuard.CACHE || (columnGuard.CACHE = new WeakMap());
    // 0.19 B：隐藏列 / colSpan 会让「第几个单元格」和「第几列」不是一回事。
    // 表头侧与数据行侧必须用同一套「可见单元格 + colSpan 展开」逻辑对齐。
    // 判定只看显式标记（hidden / aria-hidden / display:none / 常见隐藏 class），
    // 不看 offsetParent —— 沙箱桩和未挂载的 React 节点没有布局，全判隐藏会把护栏全灭。
    const hiddenCell = (c) => {
      try {
        if (!c || !c.getAttribute) return false;
        if (c.getAttribute('aria-hidden') === 'true' || c.getAttribute('hidden') !== null) return true;
        if (/display\s*:\s*none/i.test(String(c.getAttribute('style') || ''))) return true;
        return /(?:^|\s)(?:hidden|is-hidden|d-none)(?:\s|$)/i.test(String(c.className || ''));
      } catch (e) { return false; }
    };
    const spanCell = (c) => {
      try {
        const raw = c && c.getAttribute ? c.getAttribute('colspan') : null;
        const v = raw != null ? parseInt(raw, 10) : (c && typeof c.colSpan === 'number' ? c.colSpan : 1);
        return (Number.isFinite(v) && v > 1 && v <= 16) ? v : 1;
      } catch (e) { return 1; }
    };
    const cellEl = el.closest('td, [role="gridcell"], [role="columnheader"]');
    if (!cellEl) return false;
    // 表头自己交给词库翻，不护栏
    if (cellEl.getAttribute && cellEl.getAttribute('role') === 'columnheader') return false;
    // A 路：经典视图 td.cell-<id>，与列顺序无关、不依赖表头
    try {
      const m = /(?:^|\s)cell-([A-Za-z0-9_-]+)(?:\s|$)/.exec(String(cellEl.className || ''));
      if (m && IDS.has(m[1].toLowerCase())) return true;
    } catch (e) { /* 退化到 B 路 */ }
    // B 路：表头文案 → 列序号（测试版视图 / class 变更后的兜底）
    const row = cellEl.closest('tr, [role="row"]');
    if (!row) return false;
    // 0.19 B：不再用 cellIndex 捷径（它不展开 colSpan），统一按逻辑列序号算
    let idx = -1;
    try {
      const cells = Array.prototype.filter.call(row.children || [], (c) =>
        (c.tagName === 'TD' || (c.getAttribute && (c.getAttribute('role') === 'gridcell'
          || c.getAttribute('role') === 'columnheader'))) && !hiddenCell(c));
      let logical = 0;
      for (const c of cells) {
        if (c === cellEl) { idx = logical; break; }
        logical += spanCell(c);
      }
    } catch (e) { return false; }
    if (idx < 0) return false;
    const grid = row.closest('table, [role="grid"], [role="table"]');
    if (!grid) return false;
    let hit = CACHE.get(grid);
    if (!hit || Date.now() - hit.at > 5000) {
      let labels = [];
      try {
        // 0.19 B：表头同样跳过隐藏列、按 colSpan 展开（与数据行 idx 同源）
        const expand = (headsList) => {
          const out = [];
          for (const h of Array.prototype.slice.call(headsList)) {
            if (hiddenCell(h)) continue;
            const lab = String(h.textContent || '').replace(/\s+/g, ' ').trim();
            const span = spanCell(h);
            for (let i = 0; i < span; i++) out.push(lab);
          }
          return out;
        };
        const heads = grid.querySelectorAll('th.table-header-cell, [role="columnheader"]');
        if (heads && heads.length) {
          labels = expand(heads);
        } else {
          const hrow = grid.querySelector('.nxm-table-header[role="row"], thead tr');
          if (hrow) {
            labels = expand(Array.prototype.slice.call(hrow.children || [])
              .filter((c) => c.tagName === 'TH' || (c.getAttribute && c.getAttribute('role') === 'columnheader')));
          }
        }
      } catch (e) { labels = []; }
      hit = { labels: labels, at: Date.now() };
      CACHE.set(grid, hit);
    }
    const label = hit.labels[idx] || '';
    if (!label) return false;
    return RE.test(label) || (label.length <= 12 && /(版本|Version|Ver\.)/i.test(label));
  }

  /** 噪声分类（**唯一实现**）：返回命中的分支标签，'' = 不是噪声。
   *  原先是 `isNoise(s)` 直接返 true/false。为了让「为什么跳过」诊断能报出「被哪条
   *  噪声规则吃掉」（版本号？驼峰专名？压缩包剥不出骨架？），改成返回标签，
   *  isNoise 退化成一层薄包装 —— 判据仍然只有这一份，不存在两处漂移。
   *  ★ 标签只进日志，不参与任何逻辑分支；判定一律走 isNoise。 */
  function noiseWhy(s) {
    // 0.18：状态层已判「这段值同时是版本字段」→ 一律不送模型、不写 domCache
    if (typeof isMetadataValue === 'function' && isMetadataValue(s)) return 'meta-value';
    if (/^#[0-9a-f]{3,8}$/i.test(s)) return 'hex-color';
    if (/^[vV]?\d+(\.\d+)+([-a-z0-9.]*)?$/i.test(s)) return 'version';
    // 版本名（`Alpha2` / `Beta 1` / `RC3` / `Build 42`）必须一起跳过。
    // 真机实证 2026-11-06：剑星模组列表的「版本」列显示 `Alpha2`，被当成界面文案送翻，
    // 而同一批里还有一条更新日志 `APIs now return native…`，模型把那条的译文串了过来，
    // 版本列显示成「Alpha2版本中，现在的API接口会返回原生格式的数据。」整句话。
    // 上面那条 `^[vV]?\d+` 只认数字开头，`Alpha2` 以字母开头所以漏了。
    // 版本列是每行都有的高频短文本，送翻价值为零、串味代价极高 → 直接跳过。
    if (/^(alpha|beta|rc|pre|preview|build|hotfix|patch|update|rev)[\s._-]*\d+([.\d]*)?$/i.test(s)) return 'version-name';
    if (/^\d+(\.\d+)?\s?(B|KB|MB|GB|TB|KiB|MiB|GiB)$/i.test(s)) return 'size';
    // 下载速度 / 进度百分比这类动态数值：每刷新一次就是一个新串（"384 KB/s"），
    // 而且常被拼成一坨（实测 "384 KB/s640 KB/s896 KB/s"）。翻不出任何东西，还会
    // 不停产生新词条、失败后反复重试，白烧调用。整体只由「数字+单位+%/s」构成才算噪声。
    if (/^(\s*\d[\d.,]*\s*(B|KB|MB|GB|TB|KiB|MiB|GiB)?\s*(\/s|%)?\s*)+$/i.test(s)) return 'speed';
    if (/^\d+$/.test(s)) return 'digits';
    if (/^[\d\s.,:%+\-–—/()]+$/.test(s)) return 'symbols';
    if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(s) && !/[A-Z]/.test(s)) return 'kebab';
    // F-023-19（2026-12-09 全量归因，真误 4 条 / 100%）：原判据 `^(--|var\()` 只要整串以
    //   `--` 起手就判 css，把**正文**当样式声明丢了，界面上那几条永远是英文。
    //   实测两条真实模组名全被吞：
    //     `--REQUEST-- Batgirl from Gotham Knights (Knightwatch Skin - CSM)`
    //     `---DL v1.55.0 Compatible--- This mod causes all blueprints…`
    //   收紧成「真像 CSS 自定义属性」：`--名字` 后面紧跟冒号（声明），或者整串就是个
    //   纯小写裸变量名（`--bs-primary`，界面上会把变量名原样显示出来），或 `var(` 起手。
    //   三者都不匹配才算正文 —— 大小写混排、带空格、带小数点的（——DL v1.55.0…）一律放行。
    if (/^--[a-z][a-z0-9-]*(?:\s*:|$)/.test(s) || /^var\(/.test(s)) return 'css';
    if (/^(https?:|www\.)/i.test(s)) return 'url';
    if (/^[A-Za-z]:[\\/]/.test(s)) return 'path';
    // 日期戳 / 压缩包后缀：以前一律当噪音丢掉。但下载页整行就是这个形态
    //   `Stellar Blade Vortex Extension 1.0.4 1.0.8-2025-10-19T15-42-60E1a5f8f9.zip`
    // → 整串被吞、一条都不翻（用户实测：下载列表全英文）。
    // 改成「能剥出名字骨架就放行」，由 handleFileNameNode 剥尾查短名译文（零模型）；
    // 剥不出骨架（`1.2.3.zip`、纯 hash）仍然当噪音。
    if (/\d\d\d\d-\d\d-\d\dT|\.(zip|7z|rar)$/i.test(s)) return fileStemOf(s) ? '' : 'archive';
    if (!/\s/.test(s) && /^[A-Z]{2,}[a-z]/.test(s)) return 'camel';       // REFramework 类驼峰专名
    if (!/\s/.test(s) && /^[a-z]{1,6}[A-Z]{2,}/.test(s)) return 'camel-lower';  // inZOI 这类小写开头的专名
    if (!/\s/.test(s) && s.length < 16 && /^(?=.*\d)[a-z0-9]+$/.test(s)) return 'id-short';
    // 全小写无空格长串 = 内部标识符（witcher3menumodroot 18 字符实测）。
    // configurations 只有 14 → 不拦；带空格的普通短语（mod skill slot pages）不拦。
    if (!/\s/.test(s) && s.length >= 16 && /^[a-z0-9]+$/.test(s)) return 'id-long';
    return '';
  }

  /** 是不是「不该翻的噪声」。唯一判据仍然只有 noiseWhy 一份，这里只做布尔化。 */
  function isNoise(s) {
    return noiseWhy(s) !== '';
  }

  /** 上一次 isTranslatable 判死的原因（**诊断专用侧信道**）：只被日志读，
   *  不参与任何分支判断。调用方约定：调用完立刻读，中间不得再调一次（单线程无 await，
   *  这条约定是成立的；processLongBlock 逐片循环时每片自己读）。 */
  let transWhy = '';
  const notTrans = (why) => { transWhy = why; return false; };

  /** 节点级（纯文本）是否值得送翻 */
  function isTranslatable(s, el) {
    transWhy = '';
    if (s.length < 3 || s.length > MAX_LEN) return notTrans('size');
    // F-022-53：旧写法 `CJK.test(s)` 会把「日文（汉字+假名）」当成已是中文直接判死。
    // F-023-39b：节点级同样要放行「英文为主、夹着已翻中文名」的文本节点
    // （弹窗里视图名是纯文本时，块级剥不掉，节点级也会被同一句挡住）。
    // F-023-39b：节点级同样要放行「英文为主、夹着已翻中文名」的文本节点
    // （弹窗里视图名是纯文本时，块级剥不掉，节点级也会被同一句挡住）。
    if (looksChinese(s) && !englishDominant(s)) return notTrans('has-cjk');
    const nz = noiseWhy(s);
    if (nz) return notTrans('noise:' + nz);
    // 句子碎片：富文本把一句话拆成 with / Added / Fixed 这种单词，单独送翻既翻不出东西
    // 又会让整批失败（模型对着没有上下文的单词只会照抄）→ 判断依据：它只是父块里的一小段
    if (!/\s/.test(s) && s.length <= 12 && /^[A-Za-z]+$/.test(s) && el) {
      // ⚠ 但**控件上的短词是标签，必须翻**：真机实证 2026-11-06 —— 剑星「UE4SS 加载顺序」
      // 页右侧按钮文字（Load / Image 这类）全程留英文，因为按钮里除了文字还有一个图标文本
      // 节点，`whole.length > s.length + 4` 成立，于是被当成「句子碎片」永久跳过。
      // 这条规则本来是为了防「更新日志被拆成 with / Added / Fixed」，不该管按钮。
      // 判据：自己或祖先命中交互控件 → 直接放行；否则才按原规则跳过。
      const ctl = (el.closest && el.closest('button,a,[role="button"],[role="tab"],[role="menuitem"],label,summary'))
        || (el.parentElement && el.parentElement.closest && el.parentElement.closest('button,a,[role="button"],[role="tab"],[role="menuitem"],label,summary'));
      if (!ctl) {
        const box = el.parentElement;
        const whole = box ? (box.textContent || '').trim() : '';
        if (whole.length > s.length + 4) {
          // F-022-61（2026-12-08 真机死锁）：块级被降级（`degrade:unsafe` /
          // `degrade:many-children` / 贴不进去）时，**节点级是最后一条路**。这里再把
          // 实词拦掉，这块就永久英文，而且每轮重扫都要重判一次。真机实证：
          // `<strong>Installation</strong>`、`<strong>Credits</strong>`、
          // `<strong>smoothly</strong>` 一直被这条拦住，日志每轮刷
          // `trans:word-fragment`，界面上一个都没翻出来。
          // 这条规则的本意只是防「更新日志被拆成 with / Added / Fixed 这种句子碎片」——
          // 那是**虚词**。所以只放行「单个实词」：不含空白、长度 ≥3、
          // 不在裸虚词表（DANGLING_WORDS）里。含空白的多词片段照旧拦。
          const single = !/\s/.test(s) && s.length >= 3 && !DANGLING_WORDS.test(s);
          if (!single) return notTrans('word-fragment');
        }
      }
    }
    // 首字符白名单：以前要求必须是 ASCII 字母或括号，结果 `· Added support…`、
    // `1. Fixed crash`、`- 新增难度` 这类 bullet 行整行被跳过，更新日志一片英文。
    // 现在「至少含 2 个连续英文字母，或含任意非拉丁文字（韩/日/俄/泰/阿…）」都放行，
    // 纯符号/纯数字/路径交给 isNoise 和下面的字符占比。
    if (!hasLetters(s)) return notTrans('no-letters');
    // F-022-63：蛇形标识符保留原文（节点级入口，与 okUnit 同一判据）
    if (looksLikeIdentifier(s)) return notTrans('identifier');
    let ok = 0, total = 0;
    for (const ch of s) {
      // F-022-53：任何文字系统的字母/数字/组合附标都算「可译内容」（泰文/印地文的元音符号是 \p{M}）。
      // 旧白名单只认 ASCII 字符，于是越南文的拉丁变音（`cơ thể`）、西里尔、假名、谚文
      // 全被判成「一片符号」，占比永远过不了 0.85。
      if (/[\p{L}\p{N}\p{M}]/u.test(ch)) { total++; ok++; continue; }
      const cp = ch.codePointAt(0);
      if (cp > 0x2fff || cp === 0xfe0f || cp === 0x200d) continue;   // emoji/符号区不计入
      total++;
      // ASCII 单/双引号写成 \u0027 \u0022：字符类里出现裸引号会让「按引号配对」的函数体
      // 抽取器（tests 里的 extractFn 与本文件的 grab）把它当字符串起点，一路吞到下一个引号。
      // 原来这行是 `''"` 三个裸引号 —— 恰好靠前面另一处裸引号把奇偶凑平才没炸，动一下就露馅。
      if (/[ ,.\-\u0027:&()%!?/\[\]{}\u0022»«#+_…—–“”‘’]/.test(ch)) ok++;
    }
    return (total > 0 && ok / total > 0.85) || notTrans('char-ratio');
  }

  /** 段落单元（可能带 <iN> / {{N}}）是否值得送翻 */
  let unitWhy = '';   // 同 isTranslatable 的 transWhy：诊断侧信道，只被日志读
  /** 是不是已知作品名（`gamenames.json` 763 条，经 termExact 精确表）。
   *  F-022-60：作品名整串就是完整语义，不存在「半句」。 */
  function isKnownGameName(s) {
    if (!termExact || !termExact.size) return false;
    const k = normText(s).toLowerCase();
    if (!k) return false;
    return termExact.has(k);
  }

  /** F-022-70（2026-12-08 真机）：`pack.json` 里 13 条词条用 `{{game}}` 占位，
   *  填进去的是 Vortex 的游戏显示名（英文），**不会再走 gamenames.json**。
   *  于是整串变成「发现并安装 Stellar Blade 的模组。」—— 含中文 → okUnit 判死
   *  （unitWhy='has-cjk'）→ 永远不送模型、也不在词库里 → 永久停在半中半英。
   *  这里就地换成中文游戏名，**不送模型**；换成功即收工。 */
  let RE_GAME_RESIDUAL = null;
  function gameResidualRe() {
    if (RE_GAME_RESIDUAL !== null) return RE_GAME_RESIDUAL;
    const cands = [];
    if (termExact && termExact.size) {
      for (const [k, v] of termExact) {
        if (!k || !v || v === k) continue;
        // 只收长名字：`blood` / `rage` 这类短词会把普通英文吃掉（实测 RE_Kenshi → RE_剑士）
        if (k.length < 6) continue;
        cands.push(k);
      }
    }
    cands.sort((a, b) => b.length - a.length);
    RE_GAME_RESIDUAL = cands.length
      ? new RegExp('(^|[^A-Za-z0-9_-])(' +
          cands.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
          ')($|[^A-Za-z0-9_-])', 'gi')
      : false;
    return RE_GAME_RESIDUAL;
  }

  /** 把块内文本节点里残留的英文游戏名换成中文，返回改动节点数。逐节点写，不整块覆盖。 */
  function fixGameNameResidual(el) {
    const re = gameResidualRe();
    if (!re || !el || !termExact) return 0;
    const nodes = [];
    try {
      if (el.nodeType === 3) nodes.push(el);
      else if (el.nodeType === 1) {
        const w = document.createTreeWalker(el, 4 /* SHOW_TEXT */, null, false);
        let t;
        while ((t = w.nextNode())) nodes.push(t);
      }
    } catch (e) { return 0; }
    // F-022-70b（2026-12-08 真机）：**整块级幂等守卫**。
    //   病根：本函数只保证「单个文本节点内不重复」，不保证「整块不重复」。这块每 8 秒
    //   被重扫一遍，只要还有残留英文名就会再换一次 → 真机抓到 `边缘世界 边缘世界 …×17`
    //   （degrade:unsafe-long）与 `边缘世界 RimWorld`、`边缘世界 边缘世界 RimWorld` 这种
    //   中间态，屏幕上是同一段名字重复一大片。
    //   判据：整块（所有文本节点拼起来）里已经出现过某个中文译名 → 该游戏名视为已本地化，
    //   一律不碰。副作用是幂等：第一轮替换后块里就有了译名，之后每轮都返回 0。
    //   代价（可接受）：块里本来就中英并列的（`剑星 Stellar Blade`）保持原样 ——
    //   改它会变成「剑星 剑星」，比留着英文更糟。
    let wholeText = '';
    try { for (const t of nodes) wholeText += (t.nodeValue || ''); } catch (e) { wholeText = ''; }
    let n = 0;
    for (const t of nodes) {
      const v = t.nodeValue || '';
      if (!v || !CJK.test(v)) continue;     // 纯英文块交给正常翻译通道
      re.lastIndex = 0;
      const nv = v.replace(re, (m, pre, hit, post, offset, whole) => {
        const zh = termExact.get(String(hit).toLowerCase());
        if (!zh || zh === hit) return m;
        // 整块已含该译名 → 已本地化过，不再插（幂等的唯一来源）
        if (wholeText.indexOf(zh) >= 0) return m;
        // 后面紧跟着同一个中文译名 → 跳过（否则「Stellaris 群星攻略」会变成「群星 群星攻略」）
        const after = String(whole).slice(offset + m.length).replace(/^\s+/, '');
        if (after.indexOf(zh) === 0) return m;
        return pre + zh + post;
      });
      if (nv !== v) {
        const wasWriting = writing;
        writing = true;
        try { t.nodeValue = nv; } finally { writing = wasWriting; }
        n++;
      }
    }
    return n;
  }

  // F-023-39b 诊断：`has-cjk` 属 skipBenign，正常情况一个字都不写日志 ——
  // 「整段英文被当成已是中文」这种真缺陷因此线上完全隐形（这轮就是靠用户截图才发现）。
  // 只对「拉丁字母 ≥8 却仍被判中文」的可疑块留样本，够定位、不刷屏。
  // 跨会话去重（2026-12-10）：以前 cjkSuspectN 每会话清零，同一样本每次启动
  // 都重记一条（translator.log 332 条里同一句反复出现）。现在指纹落
  // suspect-seen.json，同一样本整个生命周期只记一次，每会话另留一条汇总。
  let cjkSuspectN = 0;

  // FNV-1a 32bit 指纹：无依赖、短、跨进程稳定（样本 ≤70 字符，表上限 200 条，
  // 落盘体积可忽略）。碰撞只会让两条不同样本共用一条记录 —— 最坏结果是少记一条
  // 样本，诊断方向不变，不影响主链路。
  function suspectFingerprint(sample) {
    let h = 0x811c9dc5;
    const s = String(sample == null ? '' : sample);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return 'c' + h.toString(16);
  }

  // 指纹落盘（防抖 5 秒，与 saveCollect 的 4 秒节拍同风格）：写失败一律吞掉 ——
  // 这是纯诊断状态，绝不许影响翻译主链路（同 saveCollect 的 catch 口径）。
  function noteSuspectSeen(fp) {
    if (suspectSeen.has(fp)) return false;
    if (suspectSeen.size >= SUSPECT_SEEN_MAX) {
      const oldest = suspectSeen.values().next().value;   // FIFO 让位：保最近的可疑块新鲜
      if (oldest !== undefined) suspectSeen.delete(oldest);
    }
    suspectSeen.add(fp);
    suspectSeenDirty = true;
    if (saveSuspectSeen && !suspectSeenTimer) {
      suspectSeenTimer = setTimeout(() => {
        suspectSeenTimer = null;
        if (!suspectSeenDirty) return;
        suspectSeenDirty = false;
        try { saveSuspectSeen(Array.from(suspectSeen)); } catch (e) { /* ignore */ }
      }, 5000);
      if (suspectSeenTimer && suspectSeenTimer.unref) suspectSeenTimer.unref();
    }
    return true;
  }

  function okUnit(s) {
    if (!s || s.length < 2 || s.length > MAX_LEN) { unitWhy = 'size'; return false; }
    // F-022-53：同 isTranslatable —— 含假名/谚文的日文、韩文不算「已是中文」。
    // F-023-39（2026-12-09 真机）：判「已是中文」只能看**块自己的文字**，
    // 不能把槽里已经翻好的内容算进来。实测「删除视图」确认框：
    //   `Are you sure you want to delete "<i1>下载最高</i1>" ? This won't change any mods, …`
    // 视图名先被名字通道翻成中文 → 整块 looksChinese 成立 → has-cjk 直接跳过
    // → 两句真正该翻的英文永远英文，而且 has-cjk 属「正常现象」连日志都不写，
    // 线上完全看不见。剥掉 `<iN>…</iN>` 与 `{{N}}` 之后再看。
    const own = s.replace(/<i\d+>[\s\S]*?<\/i\d+>/g, ' ').replace(/\{\{\d+\}\}/g, ' ');
    // F-023-39b（2026-12-09 真机第二轮）：剥掉槽还不够 —— 弹窗里那个视图名是**纯文本节点**
    // （不是 <i1> 子元素），所以 `delete "入口" ? This won't change any mods…` 整串仍含中文，
    // 照样判 has-cjk。用户重启后弹窗依然是英文就是这个原因。
    // 判据改成「以英文为主」：拉丁字母 ≥20 个且是中文字数的 3 倍以上 → 送翻。
    // 反向保护：真正的中文块夹几个英文词（`下载最高 <i1>Delete</i1>`）拉丁量小，仍然跳过。
    if (looksChinese(own) && !englishDominant(own)) {
      const latinN = (own.match(/[A-Za-z]/g) || []).length;
      const cjkN = (own.match(CJK_G) || []).length;
      if (latinN >= 8 && cjkSuspectN < 5) {
        const sample = own.replace(/\s+/g, ' ').slice(0, 70);
        const fp = suspectFingerprint(sample);
        if (suspectSeen.has(fp)) {
          // 跨会话已记过（指纹在 suspect-seen.json 里）：不再重复刷屏，
          // 但每会话留一条汇总 —— 「整段英文被判成已是中文」这个现象本身
          // 仍每会话可见，诊断能力不丢（用户 2026-12-10 要求：同一个只记一次）。
          suspectSuppressed++;
          if (!suspectSummaryLogged) {
            suspectSummaryLogged = true;
            log('info', 'cjk suspect block: seen before (cross-session dedup)', { suppressed: suspectSuppressed, seen: suspectSeen.size });
          }
        } else {
          cjkSuspectN++;
          log('info', 'cjk suspect block', { latin: latinN, cjk: cjkN, sample });
          noteSuspectSeen(fp);
        }
      }
      unitWhy = 'has-cjk'; return false;
    }
    const plain = s.replace(/<\/?i\d+>/g, ' ').replace(/\{\{\d+\}\}/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain || !hasLetters(plain)) { unitWhy = 'no-letters'; return false; }
    const nz = noiseWhy(plain);
    if (nz) { unitWhy = 'noise:' + nz; return false; }
    // P1-1：悬挂括号 / 裸虚词结尾的半句不入队（React 撕裂中间态）
    // F-022-63：蛇形标识符同样不入队（块级入口，与 isTranslatable 同一判据）
    if (looksLikeIdentifier(s)) { unitWhy = 'identifier'; return false; }
    // F-022-60（2026-12-08 真机实证）：裸虚词判据会误伤**以虚词结尾的作品名** ——
    // `Ready or Not`（严阵以待）末词 `Not` 命中 DANGLING_WORDS，于是永久
    // `unit:half-sentence`，每轮重扫还白记一次日志，界面上永远是英文。
    // 已知作品名先放行：整串是完整语义，不可能是半句。
    if (isHalfSentence(plain) && !isKnownGameName(plain)) { unitWhy = 'half-sentence'; return false; }
    unitWhy = '';
    return true;
  }

  // ── 动态文案模板：Vortex 的通知是运行时拼出来的，词库穷举不了 ──
  // 例："8 mod updates available"（用户实测漏翻的就是这条）
  const PATTERNS = [
    [/^What'?s\s+new\s+in\s+(.+?)\s*\??$/i, (m) => `${m[1]} 新内容`],
    [/^What'?s\s+new\s*\??$/i, () => '新内容'],
    [/^Version\s+([\d][\d.]*\S*)$/i, (m) => `版本 ${m[1]}`],
    [/^v(ersion)?\s*([\d][\d.]*\S*)\s*\((.+)\)$/i, (m) => `版本 ${m[2]}（${m[3]}）`],
    [/^(\d[\d,]*)\s+mods?\s+updates?\s+available\.?$/i, (m) => `${m[1]} 个模组可更新`],
    [/^(\d[\d,]*)\s+(?:new\s+)?updates?\s+available\.?$/i, (m) => `${m[1]} 个更新可用`],
    [/^(\d[\d,]*)\s+mods?\s+installed\.?$/i, (m) => `已安装 ${m[1]} 个模组`],
    // 2.9.0 健康检查改版新增的两条动态文案（{{count}}/{{modName}} 渲染后是实际值）
    [/^Install\s+selected\s*\((\d+)\)$/i, (m) => `安装所选（${m[1]}）`],
    [/^Missing\s+mod\s+may\s+be\s+required\s+for:\s*(.+)$/i, (m) => `可能缺少 ${m[1]} 所需的模组`],
    // 健康检查的兄弟句式（2026-10-26 用户截图 + 自查发现）：同名句在可点击行
    // （祖先命中 NO_BLOCK_SEL）永远贴不进，真正翻它的是 handlePrefixSentence
    // （节点级前缀替换）。这里的存在价值：拦住整块送模型（不可控且烧 token），
    // 并把流程引到节点级。输出格式与 handlePrefixSentence 统一（同一句无论哪种
    // DOM 形态显示同一译文）。
    [/^Missing\s+required\s+mods?\s+for:\s*(.+)$/i, (m) => (/^missing required mods\s+for:/i.test(m[0]) ? '缺少多个必需模组：' : '缺少必需模组：') + m[1]],
    // P0-2 作者行：前缀照翻，作者名（用户可控内容）原样保留
    [/^Created by (.+)$/i, (m) => `创建者：${m[1]}`],
    [/^(\d[\d,]*)\s+mods?\s+enabled\.?$/i, (m) => `已启用 ${m[1]} 个模组`],
    [/^(\d[\d,]*)\s+mods?\s+disabled\.?$/i, (m) => `已停用 ${m[1]} 个模组`],
    [/^(\d[\d,]*)\s+mods?\s+deployed\.?$/i, (m) => `已部署 ${m[1]} 个模组`],
    [/^(\d[\d,]*)\s+files?\s+downloaded\.?$/i, (m) => `已下载 ${m[1]} 个文件`],
    [/^(\d[\d,]*)\s+mods?\s+need\s+updating\.?$/i, (m) => `${m[1]} 个模组需要更新`],
    [/^Downloading\s+(.+)$/i, (m) => `正在下载 ${m[1]}`],
    [/^Installing\s+(.+)$/i, (m) => `正在安装 ${m[1]}`],
    [/^Deploying\s+(.+)$/i, (m) => `正在部署 ${m[1]}`],
    [/^Deleting\s+(.+)$/i, (m) => `正在删除 ${m[1]}`],
    [/^Extracting\s+(.+)$/i, (m) => `正在解压 ${m[1]}`],
    [/^Update\s+available\s+for\s+(.+)$/i, (m) => `${m[1]} 有可用更新`],
    [/^(.+?)\s+update\s+available\.?$/i, (m) => `${m[1]} 有可用更新`],
    // 必须输出中文：写成 "2 / 10" 这种没有汉字的译文，applyInPlace 会判「没翻出来」回滚，
    // 而回滚本身又产生一条 mutation → 观察者再扫 → 再写 → 再回滚，界面当场冻死。
    [/^(\d[\d,]*)\s+of\s+(\d[\d,]*)$/, (m) => `第 ${m[1]} / 共 ${m[2]}`],
    [/^(\d[\d,]*)\s+selected\.?$/i, (m) => `已选中 ${m[1]} 项`],
    [/^(\d[\d,]*)\s+items?\s+selected\.?$/i, (m) => `已选中 ${m[1]} 项`],
    // ── Browse 页动态文案（2.12 browse_nexus 真机抓取，2026-12-08 flag 放量后首轮）──
    // 计数类：`21 results` / `1 result`；Vortex 用 numeral 格式化，会出现千位逗号 `1,024 results`
    [/^([\d,]+)\s+results?\.?$/i, (m) => `${m[1]} 个结果`],
    // 分页 aria-label：`Go to page 16`（`Jump to page` 是纯文本标签，走词库）
    [/^Go to page\s+(\d+)$/i, (m) => `前往第 ${m[1]} 页`],
    // 图库前后对比图：`Image 4 of 4, a before and after comparison`
    [/^Image\s+(\d+)\s+of\s+(\d+),?\s*a before and after comparison\.?$/i,
      (m) => `第 ${m[1]} 张，共 ${m[2]} 张：前后对比`],
    // 版本提示：`Vortex 2.12.0 is up to date`（真机 failCache 里挂过 3 次，永久失败名单）
    [/^Vortex\s+([\d][\d.]*\S*)\s+is up to date\.?$/i, (m) => `Vortex ${m[1]} 已是最新版本`],
    // 对比滑块的 aria-valuetext：`40% before, 60% after`
    [/^(\d+)%\s*before,\s*(\d+)%\s*after$/i, (m) => `前 ${m[1]}%，后 ${m[2]}%`],
    // 界面缩放选项：`100% (Default)`
    [/^(\d+)%\s*\(Default\)$/i, (m) => `${m[1]}%（默认值）`],
  ];
  function patternHit(s) {
    const t = normText(String(s).replace(/<\/?i\d+>/g, '').replace(/\{\{\d+\}\}/g, ''));
    if (!t) return null;
    for (const [re, fn] of PATTERNS) {
      const m = t.match(re);
      if (!m) continue;
      let out = null;
      try { out = fn(m); } catch (e) { /* ignore */ }
      // 输出不含汉字的规则一律作废：写上去也会被 applyInPlace 判「没翻出来」回滚，
      // 而回滚本身又产生一条 mutation → 观察者再扫 → 再写 → 再回滚，
      // 整套循环跑在微任务里，定时器永远排不上队，界面直接冻死（"1 of 5" 就是这么卡的）。
      // 这里是总闸门：以后再加 pattern，输出没中文也不会把页面搞死。
      if (out && CJK.test(out)) return out;
    }
    return null;
  }

  /** F-022-39（0.22）：整串只是一段名字的纯伪标签片段（`<i1>Majordomo</i1>`），
   *  译文一律走名字链（`dlNameCacheOf`：先 `dlname:` 命名空间，未中再单向借模组裸键），
   *  不再用 DOM 链自己那份 domCache 值。
   *  病根：同一条英文被两条链各翻一遍 —— 下载行写 `cache.json` 的 `dlname:` 键、
   *  详情的行内链接片段写 `domCache.json` 的 `<i1>` 键，屏幕上就是两个名字
   *  （`Majordomo`：下载行「大管家」/ 详情「总管」，另有 4 组空格与词序不同）。
   *  只认「整串 = 一个伪标签 + 一段不含标签/占位符的内文」；句子型、多标签型的片段
   *  一律不碰（`{{2}}`、嵌套 `<i2>` 都在排除集里）。快照 58 条纯包裹键实测只有 5 条
   *  能拿到名字链译文、且正是这 5 组串味，其余 53 条原样落回 `cache[t]`。 */
  function nameChainOfWrapper(t) {
    // 正则写在函数体内：测试沙箱按函数名整段切源码，引用闭包级常量会 ReferenceError
    const m = /^<i\d+>\s*([^<>{}]{2,120}?)\s*<\/i\d+>$/.exec(String(t == null ? '' : t));
    if (!m) return null;
    if (!dlNameCacheOf) return null;
    const inner = m[1].trim();
    if (!inner) return null;
    let zh = null;
    try { zh = dlNameCacheOf(inner); } catch (e) { zh = null; }
    if (!zh || zh === inner || !CJK.test(zh)) return null;
    // 伪标签原样保留：开头取到第一个 '>'、结尾从最后一个 '<' 起，中间的标签 id 不动
    const gt = t.indexOf('>') + 1;
    const lt = t.lastIndexOf('<');
    if (gt <= 0 || lt <= gt) return null;
    return t.slice(0, gt) + zh + t.slice(lt);
  }

  /* ── 名字回填（F-023-35，2026-12-09 用户四张截图驱动）────────────────────
   * 症状：译文里夹着英文模组名 —— `Luminous Blood Edge 为 EVE 默认剑刃增添鲜艳光效`、
   *   `Stellar Closet 是内置于剑星暂停菜单的服装管理器`、`Eve Flight Rework 是一个面向剑星的…`。
   *   标题明明已经是「发光血刃 / 星耀衣橱 / Eve 飞行重制」，正文里那个名字却还是英文。
   * 成因：模型对专名一律保留原文（提示词要求保留专名），而名字闸门只管「独立的名字元素」，
   *   正文里的名字走的是普通文本路，没人管。
   * 修法：**用 domCache 里已有的名字对做输出回填** —— 既然这条名字链已经产出过中文名，
   *   正文里再遇到同一个英文名就用那个中文名替掉。自证一致，不需要新词库。
   *   表只从「本身是名字」的条目建：无句读标点、2~6 个词、6~60 字符；
   *   另外 `A - B` 形态两边段数相同（`Stellar Closet - Outfit Manager` ↔ `星耀衣橱 - 服装管理器`）
   *   时再拆出裸名 `Stellar Closet → 星耀衣橱`，正文里通常就写这么长。
   * 不做的：一个词的短名（`Blue` / `SBO` / `CNS`）不建表 —— 满屏误替换的代价远大于收益。
   */
  let nameFillRe = null;
  let nameFillMap = null;
  let nameFillKey = -1;
  const cacheSize = () => Object.keys(cache).length;

  function rebuildNameFill() {
    const pairs = new Map();
    for (const k of Object.keys(cache)) {
      if (!k || k.charAt(0) === '_') continue;
      const v = cache[k];
      if (!v || v === k || typeof v !== 'string') continue;
      if (!CJK.test(v)) continue;
      const en = k.trim();
      if (en.length < 6 || en.length > 60) continue;
      if (/[,.!?;:，。！？；：]/.test(en)) continue;
      if (!/^[A-Za-z0-9]/.test(en)) continue;
      const toks = en.split(/\s+/).filter(Boolean);
      if (toks.length < 2 || toks.length > 6) continue;
      if (!pairs.has(en)) pairs.set(en, v.trim());
      const ei = en.split(/\s+-\s+/);
      const zi = v.split(/\s+-\s+/);
      if (ei.length === 2 && zi.length === 2) {
        const bare = ei[0].trim();
        const bareZh = zi[0].trim();
        if (bare.length >= 6 && bare.split(/\s+/).filter(Boolean).length >= 2
          && CJK.test(bareZh) && bareZh !== bare && !pairs.has(bare)) pairs.set(bare, bareZh);
      }
    }
    if (pairs.size === 0) { nameFillRe = null; nameFillMap = null; return 0; }
    const keys = Array.from(pairs.keys()).sort((a, b) => b.length - a.length);
    const alt = keys.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    try {
      // 左右都用「非字母数字」判边界：用 \b 会在 `Blood Edge2` / `Blood Edge_x` 上骗人。
      // 名字后面紧跟的「（另一种译名）」一并吃掉：`Eve Flight Rework（伊芙飞行重做）`
      // → `Eve 飞行重制`，不然换完会变成「新译名（旧译名）」这种双份。
      nameFillRe = new RegExp('(^|[^A-Za-z0-9])(' + alt + ')(\\s*（[^）]{1,24}）)?(?![A-Za-z0-9])', 'g');
      nameFillMap = pairs;
    } catch (e) {
      log('warn', 'name fill regex build fail', String(e));
      nameFillRe = null; nameFillMap = null; return 0;
    }
    return pairs.size;
  }

  /* ── 专名自学习（F-023-37，2026-12-09）────────────────────────────────
   * 症状：`保留原版 Blood Edge 设计` —— 标题已经叫「发光血刃」，正文里这个专名还是英文。
   * 成因：回填表（F-023-35）只收「本身是名字」的**整名**（`Luminous Blood Edge`），
   *   `Blood Edge` 这种**短名**从来没被单独立过条，表里没有它 → 回填不上。
   * 为什么不能靠「长名→短名」推导：中文词边界不可知。`Luminous Blood Edge → 发光血刃`
   *   尾 2 词对 2 字能推出 `Blood Edge → 血刃`；但 `Flight Rework → 飞行重制` 是 2 词对 4 字，
   *   硬套同一条规则会推成 `Flight Rework → 重制`（错）。推导出来的错译比不译更糟。
   * 正确解：**让短名自己获得一次独立翻译**。判据极强 —— 模型在译文里原样保留了这段英文，
   *   等于模型自己认定它是专名。把它单独送翻一次，写进 domCache，回填表下一轮自动收录，
   *   同一专名从此全站一致。全局通用：任何游戏、任何专名都走这一条，不靠词库、不靠人工。
   * 风控：每会话 ≤40 条、每短语只试一次、只收「2~5 词 / 6~40 字符 / 首词大写或数字」形态、
   *   文件名与路径一律不碰、「译文/译名」类元话一律丢弃（0.17.1 实测 17/166 是这类污染）。
   */
  const NAME_HARVEST_MAX = 40;
  const HARVEST_STOP = /[\/\\]|\.(?:dll|exe|ini|pak|utoc|ucas|zip|log|txt|json|js|lua)$/i;
  // F-023-43 ②（2026-12-09 05:2x，B3 语料标定）：末词是**文件名族通用缩写**的不是专名。
  // 实例：`VCRUNTIME DLL`（原文 `...missing MSVCP or VCRUNTIME DLL.`）被学成「专名」，
  // 回灌后正文里的通用词 DLL 会被替换掉。姓名的末词不会是这几个。
  // 05:27 真机补：初次部署后的日志里立刻又学到 `Expansion Virus ZIP → 扩展病毒 ZIP`
  // —— 末词是压缩包格式，同一判据族漏项。凡「格式/后缀名」都不该当名字：
  // 压缩包（ZIP/RAR/7Z/PAK）、资源包（UTOC/UCAS/BSA/ESP/ESL）、可执行与配置（DLL/EXE/INI/LOG/CFG/PKG/DAT/SAV）。
  const HARVEST_FILEEXT = /^(?:ZIP|RAR|7Z|PAK|UTOC|UCAS|BSA|ESP|ESL|DLL|EXE|INI|LOG|CFG|PKG|DAT|SAV)$/;
  let harvestN = 0;
  let harvestTimer = null;
  const harvestTried = new Set();
  const harvestPool = new Set();

  /** 从「中英混排」的译文里挑出被模型原样保留的英文短语（= 模型认定的专名）。 */
  function harvestOf(zh) {
    if (harvestN >= NAME_HARVEST_MAX) return;
    const s = String(zh == null ? '' : zh).replace(/<\/?i\d+>/g, ' ').replace(/<[^>]+>/g, ' ');
    if (!CJK.test(s) || !/[A-Za-z]/.test(s)) return;
    // 单引号/弯引号写成 \u0027 \u2019：测试的 extractFn 按「引号配对」切函数体，
    // 字符类里出现裸 ' 会被它当成字符串起点，把后面整个函数体吞掉（本机老坑，MEMORY 有记）。
    const re = /[A-Za-z0-9][A-Za-z0-9&\u0027\u2019._-]*(?:\s+[A-Za-z0-9][A-Za-z0-9&\u0027\u2019._-]*){1,4}/g;
    let m;
    while ((m = re.exec(s))) {
      const p = m[0].trim().replace(/[.,;:]+$/, '');
      if (p.length < 6 || p.length > 40) continue;
      if (HARVEST_STOP.test(p)) continue;
      // F-023-43 ①（2026-12-09 05:2x，B3 语料标定）：**半截 token** 不许当名字学。
      // 实例：原文 `Microsoft Visual C++ x64 Runtime`，字符类里没有 `+`，正则只能在 `C`
      // 处收手 → 得到 `Microsoft Visual C`；而下一行的「截断守卫」只查「后面还接词」，
      // `+` 不是词 → 放行。学走之后 backfillNames 会把正文里的 `Microsoft Visual C`
      // 换成中文，`C++` 前面就多出一截中文（`微软 Visual C++ x64 Runtime`）。
      // 判据：紧跟技术记号 → 说明原 token 还没写完。
      if (/^[+#@%$]/.test(s.slice(m.index + m[0].length))) continue;
      // F-023-43 ②：末词是文件名族缩写（DLL/EXE/INI…）的不是专名。
      if (HARVEST_FILEEXT.test(p.split(/\s+/).pop() || '')) continue;
      // 后面还接着词 → 这是被 5 词上限截断的长短语，学进来只有半截名字
      if (/^\s+[A-Za-z0-9]/.test(s.slice(m.index + m[0].length))) continue;
      const toks = p.split(/\s+/).filter(Boolean);
      if (toks.length < 2 || toks.length > 5) continue;
      // 全小写短语多半是普通英文（`a new outfit`），不当名字学
      if (!/^[A-Z0-9]/.test(toks[0])) continue;
      if (nameFillMap && nameFillMap.has(p)) continue;
      if (typeof isRestoredName === 'function' && isRestoredName(p)) continue;
      if (Object.prototype.hasOwnProperty.call(cache, p)) continue;
      if (harvestTried.has(p)) continue;
      harvestTried.add(p);
      harvestPool.add(p);
      if (harvestPool.size >= 8) break;
    }
    scheduleHarvest();
  }

  function scheduleHarvest() {
    if (harvestTimer || harvestPool.size === 0) return;
    if (!configEnabled()) return;
    harvestTimer = setTimeout(runHarvest, 1500);
    if (harvestTimer && typeof harvestTimer.unref === 'function') harvestTimer.unref();
  }

  async function runHarvest() {
    harvestTimer = null;
    if (harvestPool.size === 0 || !canRequest()) return;
    if (typeof translateBatch !== 'function') { harvestPool.clear(); return; }
    if (harvestN >= NAME_HARVEST_MAX) { harvestPool.clear(); return; }
    const list = Array.from(harvestPool)
      .filter((name) => typeof isRestoredName !== 'function' || !isRestoredName(name))
      .slice(0, 10);
    harvestPool.clear();
    if (list.length === 0) return;
    harvestN += list.length;
    const scope = requestScope;
    try {
      const res = await translateBatch(requestConfig(scope), cache, list, 'html');
      if (!isCurrent(scope)) return;
      let learned = 0;
      const got = [];
      list.forEach((p, i) => {
        const zh = res && res[i];
        if (!zh || zh === p || typeof zh !== 'string' || (res._rejects && res._rejects.has(p))) return;
        const v = zh.replace(/<[^>]+>/g, '').replace(/\{\{\d+\}\}/g, ' ').trim();
        if (!CJK.test(v)) return;
        if (/译文|译名|中文名|翻译/.test(v)) return;
        if (v.length > 40) return;
        // 学进来的必须是「名字」，不是一整句：句读标点出现就不收
        if (/[，。！？；：]/.test(v)) return;
        cache[p] = v;
        got.push({ en: p, zh: v });
        learned++;
      });
      if (learned) {
        log('info', 'name harvest learned', { n: learned, budget: NAME_HARVEST_MAX - harvestN, sample: got.slice(0, 3) });
        rebuildNameFill();
        nameFillKey = cacheSize();
        scheduleSave();
        // 学到了新名字 → 已经渲染出来的文本要用新表再回填一遍，不用等用户动页面
        try { kick('name-harvest'); } catch (e) { /* ignore */ }
      }
    } catch (e) { if (isCurrent(scope)) log('warn', 'name harvest fail', String(e)); }
  }

  /** 把译文里出现的已知英文名换成中文名。table 为空时原样返回（零成本）。 */
  function backfillNames(zh) {
    const s = String(zh == null ? '' : zh);
    if (!nameFillRe || !nameFillMap) {
      // 表还没建好：这次漏掉的名字，等 walk 建表后照样能补；但自学习照跑，
      // 否则「表空 → 学不到 → 表永远空」会互相卡死。
      if (/[A-Za-z]/.test(s)) harvestOf(s);
      return zh;
    }
    if (!/[A-Za-z]/.test(s)) return zh;
    nameFillRe.lastIndex = 0;
    const out = s.replace(nameFillRe, (m, pre, hit, paren) => {
      const zhName = nameFillMap.get(hit);
      if (!zhName) return m;
      if (typeof isRestoredName === 'function' && isRestoredName(hit)) return m;
      // 括注是纯中文的另一种译名 → 丢掉，避免「新名（旧名）」
      const dropParen = !!paren && /^[\s（]*[\u4e00-\u9fff]/.test(paren);
      return pre + zhName + (dropParen ? '' : (paren || ''));
    });
    // 回填之后还剩英文专名 → 交给自学习，下次全站统一
    harvestOf(out);
    return out;
  }

  function onlyBracketWidth(t, c) {
    if (typeof c !== 'string' || t === c || !CJK.test(t) || !/[()（）]/.test(t)) return false;
    const fold = s => s.replace(/（/g, '(').replace(/）/g, ')');
    return fold(t) === fold(c);
  }
  function lookup(t, provenance) {
    const r = lookupRaw(t, provenance);
    return (r == null) ? r : backfillNames(stripShell(t, r));
  }

  function lookupRaw(t, provenance) {
    if (!t) return null;
    if (termExact) {
      // 建表时用 normKey 归一过（Vortex 的 known 游戏名有 13 个带制表符），
      // 这里必须同样归一，否则「Fallout://tNew Vegas」永远查不到。
      const hit = termExact.get(normText(t).toLowerCase());
      if (hit && hit !== t) return hit;
    }
    let lx = lex[t] || lexLower.get(String(t).toLowerCase());
    if (lx && typeof lx === 'object') lx = null;
    if (lx && lx !== t) return lx;
    // 无条件查一次归一化索引。以前这里有个 `if (nk !== t)` 短路，等于假设
    // 「文本自身已经规范化的就不用查了」—— 但词库里同一条内容可能有两个形态
    // （源码里的多行版 / DOM 里的单行版），合并成一条后，单行文本只有这条索引能命中，
    // 一短路就整条查不到、退回英文。
    const nth = lexNorm.get(normText(t));
    if (nth && nth !== t) return nth;
    // F-022-39（0.22）：纯包裹的名字片段以名字链为准，压住 domCache 里那份另翻的译文
    const nzWrap = nameChainOfWrapper(t);
    if (nzWrap) return nzWrap;
    const c = cache[t];
    if (c && c !== t) {
      // F-025-42：中文原文仅括号宽度不同，保留宿主显示，已有缓存也会阻止重新入队。
      // 不动词库、用户术语或真正改变了文字的译文。
      if (onlyBracketWidth(t, c)) return null;
      if (provenance) provenance.fromCache = true;
      return c;
    }
    // 出厂固定词/短语（F-019-36）—— **排在 cache（domCache.json）之后，当最后的兜底**。
    // 0.19 审计修正（F-019-39）：原先排在词库与 cache 之前。当时理由是「压住 domCache
    // 里已经写脏的值」，但代价更大：
    //   ① domCache 是 DOM 层自己写的活缓存（值来自模型），seed 是打包时的**历史快照**；
    //      让快照永久压住活缓存 = 模型后来翻好的译文永远显示不出来（那次调用白烧）；
    //   ② 更要命的是 seed 里本来就混着模组名/合集名（`Ultimate Mod List` `Goon`
    //      `PsychoDraugrResurrected` …，72 条里约 44 条是名字不是 UI 词），
    //      这些名字一旦在 domCache 里有了新译文，静态表会把旧译盖回去。
    // 脏值不再靠这条顺序兜：pruneDomCacheNames、purgeBrandTranslations、
    // 写侧 cacheLooksDone 验收三条通道各管一段，比「用快照盖住」可控。
    // 挪到最后不丢 F-019-36 的原意：清空缓存后 cache 查不到，这里照样兜住，固定 UI 词
    // 不会退回英文；命中即用、不送模型的语义也没变。
    if (seedUiTerms) {
      const st = seedUiTerms[t];
      if (st && st !== t) return st;
    }
    return null;
  }

  // ── 段落单元：找最内层块级元素 ──
  function hasBlockChild(el) {
    for (const c of el.children) {
      if (BLOCK_TAGS.has(c.tagName) && (c.textContent || '').trim()) return true;
    }
    return false;
  }

  /** 自产通知文案（F-023-58）：「这段文字是我们自己发的通知」。
   *  判据来自 index.js 注入的指纹表（发通知前登记的原文），**不是**宿主的容器/class ——
   *  aria-live、notifications-popover 两条都试过且都没命中（详见 isZhSkip 注释），
   *  宿主换个版本结构就变，唯有「我们自己说过什么」这件事是确定的。
   *  认出来后给这张卡片打 data-zh-self，之后每轮只剩一次 O(1) 的 closest。 */
  function markSelfCard(el) {
    let cur = el;
    let guard = 0;
    // 只往上爬 3 层：真机结构是 `<div 卡片><span>正文</span></div>`（2026-12-10 日志
    // `where:["span"]`），3 层足够盖住同一张卡里的标题/动作按钮。
    while (cur && cur.nodeType === 1 && guard < 3) {
      try { cur.setAttribute('data-zh-self', '1'); } catch (e) { /* ignore */ }
      const p = cur.parentElement;
      if (!p) break;
      // 上界 600 字：一张通知卡不会超过这个量（我们最长的通知约 300 字）。
      // 以前写 2000 字，那样一旦父容器是「含正常正文的区域」（比如侧栏、面板整块，
      // 一千字上下很常见），会把整片正常内容一起永久跳过 —— 这是本机制唯一可能造成
      // 「该翻的不翻」的口子，必须收窄。
      let big = false;
      try { big = (p.textContent || '').length > 600 || p === document.body; } catch (e) { big = true; }
      if (big) break;
      cur = p;
      guard++;
    }
  }

  /** 段落/节点是不是自产通知文案。返回 true = 就地丢弃，绝不入队。 */
  function selfNoticeOf(t, el) {
    if (el && el.closest) {
      try { if (el.closest('[data-zh-self]')) return true; } catch (e) { /* ignore */ }
    }
    if (!t || !isSelfText) return false;
    let hit = false;
    try { hit = !!isSelfText(t); } catch (e) { return false; }
    if (hit && el && el.nodeType === 1) markSelfCard(el);
    return hit;
  }

  /** 序列化后的整块里有没有我们自己的通知文案：先剥掉伪标签 / 占位符再判。
   *  块级路径拿到的 src 形如 `<i1>连接正常（模型：deepseek-flash），1 条已放回…</i1>`，
   *  直接比对会断在标签上。 */
  function selfNoticeInSrc(src, el) {
    if (!isSelfText) return false;
    const plain = String(src || '').replace(/<\/?i\d+>/g, '').replace(/\{\{\d+\}\}/g, '');
    if (!plain) return false;
    let hit = false;
    try { hit = !!isSelfText(plain); } catch (e) { return false; }
    if (hit && el && el.nodeType === 1) markSelfCard(el);
    return hit;
  }

  /** 扩展自己的设置页整页跳过（防止 React 重渲染冲突把设置页搞崩），
   *  但更新日志这类内容块例外：Vortex 的 changelog 可能嵌在设置容器里，
   *  整页跳过会把更新日志一起变回英文（用户实测「更新日志又变英文了」）。 */
  function isZhSkip(el) {
    if (!el || !el.closest) return false;
    // ① 我们自己注入的一切（class 一律 vmz- 前缀）。比逐个元素打 data-zh-skip 可靠：
    //    实时队列会不断长出新的条目，逐个补标记永远漏下一个。
    if (el.closest('[class*="vmz-"]')) return true;
    // ①b 我们自己认领过的自产通知卡片（F-023-58，selfNoticeOf 打的标记）
    if (el.closest('[data-zh-self]')) return true;
    // ② 宿主的铃铛通知层 —— 只用它自己唯一的 testid/id，**不用** aria-live / class*=toast。
    //    为什么收窄（2026-12-10 直接搜宿主包 app.asar 得到的数字）：
    //      · `aria-live` 出现 72 处：滑块 thumb、状态区、还有第三方可读性提取库
    //        正是用 `querySelectorAll('[aria-live],[role="status"],output')` 找"可读内容" ——
    //        拿它当排除条件会整片跳过本该翻译的正文。
    //      · class 含 `toast` 出现 2352 处，含 `notification` 671 处，都是宽匹配。
    //      · 而这个通知层只有一处：`data-testid="notifications-popover" id="notifications-popover"`。
    //    ⚠ F-023-58 取证更正：这条**不是**我们文案的来源。宿主 `notification-pip` 只是个
    //      size-3 圆点、不含文字，铃铛列表 `{popoverOpen && …}` 只在点开时才渲染 ——
    //      没点开就不在 DOM 里，而日志证明我们的文案确实被采集过。所以它解释不了那条。
    //      真正的拦截靠 ①b 的 `data-zh-self`。这条留着只是不让「点开铃铛时」把整列通知送翻，
    //      与本轮问题无关、不承担举证责任。
    if (el.closest('[data-testid="notifications-popover"],[id="notifications-popover"]')) return true;
    if (!el.closest('[data-zh-skip]')) return false;
    return !el.closest('[class*="changelog"]');
  }

  function leafBlockOf(node) {
    let el = node.parentElement;
    let guard = 0;
    while (el && el !== document.body && el !== document.documentElement) {
      if (++guard > 14) return null;
      if (SKIP_TAGS.has(el.tagName)) return null;
      if (isZhSkip(el)) return null;
      const tag = el.tagName;
      // 交互控件：它的文本单独走节点级（整块替换会把图标/边框干掉）
      if (tag === 'BUTTON' || tag === 'SUMMARY' || (el.getAttribute && el.getAttribute('role') === 'button')) return null;
      if (BLOCK_TAGS.has(tag)) return hasBlockChild(el) ? null : el;
      el = el.parentElement;
    }
    return null;
  }

  function canBlockReplace(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest(NO_BLOCK_SEL)) return false;
    // 默认从严：只要块里含交互元素（含链接）就不整块重建，与容器叫什么名字无关。
    // 通知有更新 / 模组更新 / 错误 / 扩展更新好几种，类名各不相同，靠
    // [class*="notification"] 这种前缀匹配早晚漏一种 —— 与其猜名字，不如一律从严。
    // 只有 changelog / 简介这类「内容区」才放宽链接（那里的链接是纯外链，且整块翻才连贯）。
    let sel = UNSAFE_SEL + ',a[href]';
    try {
      if (el.closest && el.closest(CONTENT_TEXT_SEL)) sel = UNSAFE_SEL;
    } catch (e) { /* ignore */ }
    let bad;
    try { bad = el.querySelector(sel); } catch (e) { return false; }
    return !bad;
  }

  // ── 序列化：段落 → 带伪标签的串 ──
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function serialize(el) {
    const map = new Map();
    const slots = [];        // 原文的槽位序列，用于「原地回填」：{k:'t',node} / {k:'i',id,node}
    let n = 0;
    let out = '';
    const addRaw = (node) => {
      n++;
      map.set(String(n), node.cloneNode(true));
      slots.push({ k: 'p', id: String(n), node });
      out += '{{' + n + '}}';
    };
    const walk = (node) => {
      if (node.nodeType === 3) {
        out += esc(node.nodeValue);
        slots.push({ k: 't', node });
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (RAW_TAGS.has(tag) || tag === 'IMG' || tag === 'BR' || tag === 'HR') { addRaw(node); return; }
      if (SKIP_TAGS.has(tag)) {
        // svg/input 之类：整块原样保留成占位符（不会破坏布局）
        if (tag === 'SVG' || tag === 'CANVAS' || tag === 'VIDEO' || tag === 'AUDIO') addRaw(node);
        return;
      }
      if (INLINE_TAGS.has(tag)) {
        const id = ++n;
        // 必须登记原节点：回填时用它 clone 出真实的 <a>/<b>，链接与样式才保得住
        map.set(String(id), node.cloneNode(false));
        out += '<i' + id + '>';
        slots.push({ k: 'i', id: String(id), node });
        for (const c of Array.from(node.childNodes)) walk(c);
        out += '</i' + id + '>';
        return;
      }
      // 其它（块级/未知）：只取内容，不包标签
      for (const c of Array.from(node.childNodes)) walk(c);
    };
    for (const c of Array.from(el.childNodes)) walk(c);
    return { src: normText(out), map, slots };
  }

  // ── 还原：把带伪标签的译文换回真 DOM（链接、加粗、图标全部回来）──
  const SAFE_OUT = new Set(['B', 'STRONG', 'EM', 'I', 'U', 'S', 'SMALL', 'MARK', 'SUB', 'SUP', 'SPAN',
    'A', 'CITE', 'Q', 'ABBR', 'TIME', 'BR', 'P', 'DIV', 'LI', 'UL', 'OL']);

  function restore(zh, map) {
    let html = String(zh)
      .replace(/<i(\d+)>/g, '<span data-tag="$1">')
      .replace(/<\/i(\d+)>/g, '</span>')
      .replace(/\{\{(\d+)\}\}/g, '<span data-ph="$1"></span>');
    const tmp = document.createElement('div');
    try { tmp.innerHTML = html; } catch (e) { return null; }

    const fix = (node) => {
      if (node.nodeType === 3) return document.createTextNode(node.nodeValue);
      if (node.nodeType !== 1) return document.createTextNode('');
      if (node.hasAttribute('data-tag')) {
        const orig = map.get(node.getAttribute('data-tag'));
        if (!orig) return document.createTextNode(node.textContent || '');
        const clone = orig.cloneNode(false);          // 保留原标签与属性，只换内容
        for (const c of Array.from(node.childNodes)) clone.appendChild(fix(c));
        return clone;
      }
      if (node.hasAttribute('data-ph')) {
        const raw = map.get(node.getAttribute('data-ph'));
        return raw ? raw.cloneNode(true) : document.createTextNode('');
      }
      const tag = String(node.tagName || '').toLowerCase();
      if (!SAFE_OUT.has(node.tagName)) {
        const f = document.createDocumentFragment();
        for (const c of Array.from(node.childNodes)) f.appendChild(fix(c));
        return f;
      }
      const nel = document.createElement(tag);
      for (const a of Array.from(node.attributes)) {
        if (/^on/i.test(a.name) || /^data-/i.test(a.name)) continue;
        // 协议白名单（P2-d）：on*/data-* 之外再拦一道 scheme。译文是模型输出、
        // 原属性是页面内容，两边都不是我们控制的，javascript: / data: 一旦
        // 被 setAttribute 回去就是可执行属性（Vortex 界面点一下就中招）。
        const val = String(a.value == null ? '' : a.value);
        if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(val) && !/^(?:https?|mailto):/i.test(val)) continue;
        try { nel.setAttribute(a.name, a.value); } catch (e) { /* ignore */ }
      }
      for (const c of Array.from(node.childNodes)) nel.appendChild(fix(c));
      return nel;
    };

    const frag = document.createDocumentFragment();
    for (const c of Array.from(tmp.childNodes)) frag.appendChild(fix(c));
    return frag;
  }

  /** 把带伪标签的串解析成 token 树：{k:'t',v} / {k:'i',id,children} / {k:'p',id}
   *  支持嵌套（<span><b></b></span> 这种在列表和标题里很常见），
   *  结构不合法（标签不配对）返回 null */
  function parseTokens(s) {
    const src = String(s == null ? '' : s);
    let pos = 0;
    const NEXT = /<i\d+>|<\/i\d+>|\{\{\d+\}\}/;
    function level(stopId) {
      const out = [];
      while (pos < src.length) {
        let m = /^<i(\d+)>/.exec(src.slice(pos));
        if (m) {
          const id = m[1];
          pos += m[0].length;
          const kids = level(id);
          const close = '</i' + id + '>';
          if (!src.startsWith(close, pos)) throw new Error('unbalanced');
          pos += close.length;
          out.push({ k: 'i', id, children: kids });
          continue;
        }
        m = /^\{\{(\d+)\}\}/.exec(src.slice(pos));
        if (m) { pos += m[0].length; out.push({ k: 'p', id: m[1] }); continue; }
        m = /^<\/i(\d+)>/.exec(src.slice(pos));
        if (m) {
          if (stopId && m[1] === stopId) return out;
          throw new Error('unexpected close');
        }
        const rest = src.slice(pos);
        const nx = rest.search(NEXT);
        if (nx < 0) { out.push({ k: 't', v: rest }); pos = src.length; break; }
        if (nx > 0) { out.push({ k: 't', v: rest.slice(0, nx) }); pos += nx; continue; }
        throw new Error('stuck');
      }
      if (stopId) throw new Error('unclosed');
      return out;
    }
    try { return level(null); } catch (e) { return null; }
  }

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  /** 原地回填：只改文本节点的 nodeValue，**不增删任何元素节点**。
   *  这是避免「React 找不到节点 → insertBefore 崩溃」的关键：结构不动，React 完全无感。
   *  递归处理嵌套行内元素；任何一层对不齐就整体放弃（交给重建或保持英文）*/
  function applyInPlace(el, zh, slots, fromCache) {
    const toks = parseTokens(zh);
    if (!toks) return false;
    // 译文里一个汉字都没有就别动 DOM。写了也会在末尾被 CJK 校验判回滚，而回滚本身
    // 产生一条 mutation，观察者会立刻再扫一次 —— 「写→回滚→再写」全在微任务里转，
    // 定时器排不上队，界面就是卡死。预先判掉，一次 DOM 都不碰。
    if (!CJK.test(String(zh).replace(/<\/?i\d+>/g, '').replace(/\{\{\d+\}\}/g, ''))) return false;
    // id → 真实节点（serialize 的 slots 里存的是原节点引用）
    const idOfNode = new Map();
    for (const sl of slots) {
      if (sl.k === 'i' || sl.k === 'p') idOfNode.set(sl.node, { tag: sl.k, id: String(sl.id) });
    }
    // 文本节点全集，用于备份与整体 CJK 校验
    const allText = [];
    const collectAll = (nd) => {
      for (const c of Array.from(nd.childNodes)) {
        if (c.nodeType === 3) allText.push(c); else if (c.nodeType === 1) collectAll(c);
      }
    };
    collectAll(el);
    const backup = allText.map((nd) => [nd, nd.nodeValue]);
    // 回滚也必须挡在 writing 里，并且值没变就不赋值：
    // ① 赋值即产生 MutationRecord，不挡住就会被观察者当成「页面变了」再扫一轮；
    // ② 写回同一个值同样算一次 mutation，白白多一轮。
    const rollback = () => {
      writing = true;
      for (const [nd, v] of backup) { try { if (nd.nodeValue !== v) nd.nodeValue = v; } catch (e) { /* ignore */ } }
      endWrite();
    };

    function writeInto(node, toksList) {
      const W = [];
      for (const c of Array.from(node.childNodes)) {
        if (c.nodeType === 3) {
          const p = W[W.length - 1];
          if (p && p.k === 't') { p.nodes.push(c); p.raw += c.nodeValue || ''; }
          else W.push({ k: 't', nodes: [c], raw: c.nodeValue || '' });
        } else if (c.nodeType === 1) {
          const meta = idOfNode.get(c);
          if (meta) W.push({ k: meta.tag, id: meta.id, node: c });
        }
      }
      const G = [];
      for (const g of toksList) {
        if (g.k === 't') {
          const p = G[G.length - 1];
          if (p && p.k === 't') { p.v += g.v; continue; }
          G.push({ k: 't', v: g.v });
        } else G.push(g);
      }
      const wt = W.filter((w) => w.k !== 't' || norm(w.raw) !== '');
      const gt = G.filter((g) => g.k !== 't' || norm(g.v) !== '');
      if (wt.length !== gt.length) return false;
      for (let i = 0; i < wt.length; i++) {
        if (wt[i].k !== gt[i].k) return false;
        if (wt[i].k !== 't' && String(wt[i].id) !== String(gt[i].id)) return false;
      }
      for (let i = 0; i < wt.length; i++) {
        const w = wt[i];
        const g = gt[i];
        if (w.k === 'p') continue;                 // 图片/代码块：位置不变，原节点留着
        if (w.k === 't') {
          const first = w.nodes[0];
          const lead = String(first.nodeValue || '').match(/^\s*/)[0];
          const tail = String(w.nodes[w.nodes.length - 1].nodeValue || '').match(/\s*$/)[0];
          first.nodeValue = lead + norm(unescapeMin(g.v)) + tail;
          for (let k = 1; k < w.nodes.length; k++) w.nodes[k].nodeValue = '';
        } else {
          const kids = g.children || [];
          if (kids.length === 0) continue;         // 译文把这层标签吃了：保持原内容不动
          if (!writeInto(w.node, kids)) return false;
        }
      }
      return true;
    }

    if (fromCache) drainOwnedWrites();
    writing = true;
    let ok = false;
    try { ok = writeInto(el, toks); } finally {
      endWrite();
      if (!ok) rollback();
    }
    // 失败必须整体回滚：writeInto 是逐层写的，返回 false 时前面的兄弟节点已经是中文了。
    // 不回滚就会留下「使用 this mod now」这种夹生文本，而且译文已进缓存，2 秒重扫也不会再修。
    if (!ok) return false;
    // 写完必须真的有中文，否则回滚：宁可整块留英文，也不要留一坨半英半中被反复重翻
    if (!CJK.test(el.textContent || '')) { rollback(); return false; }
    if (fromCache) {
      const textNodes = new Set(allText);
      finishOwnedWrites((change) => change.type === 'characterData' && textNodes.has(change.target));
      for (const [nd, before] of backup) rememberTextWrite(nd, before, el);
    }
    return true;
  }

  /** 是否属于允许整块重建的内容容器 */
  function isContentBox(el) {
    try { return !!(el.closest && el.closest(CONTENT_SEL)); } catch (e) { return false; }
  }

  /** F-022-68（0.22）：原地回填失败时**允许整块重建**的容器 —— 比 isContentBox 窄。
   *  只认 changelog / description / markdown / readme / prose 这五类**纯展示文本**；
   *  CONTENT_SEL 里的 modal / toast / tooltip 一律不许 —— 那里面有按钮和输入框，
   *  整棵 removeChild 重建会把它们一起带走（审计 P0-2 的实测形态）。
   *  判据刻意与 CONTENT_TEXT_SEL 同源：那个常量本来就是「这里放宽链接」的口径。 */
  function isRebuildSafeBox(el) {
    try { return !!(el.closest && el.closest(CONTENT_TEXT_SEL)); } catch (e) { return false; }
  }

  /** 超长块切分：按句子切（不切断伪标签与占位符），保证每片的 <iN> 配对完整
   *  关键点：一个块往往只有一个超长文本节点，光按「标签之间」切切不开，
   *  必须在文本内部按句末标点继续切，否则整段还是原封不动送出去（必被截断）
   *  0.24 终审 A：原此处有 `const SENT_SPLIT = /(?<=[.!?;:])\s+/;`，G5-a 改成带捕获组
   *  的 split 后就没人引用了，留着是死常量（读代码的人会以为切分还走它）。 */
  function splitUnit(src, limit) {
    const toks = parseTokens(src);
    if (!toks) return [src];
    // ① 把长文本 token 在内部按句子再拆，其余（标签/占位符）原样作为一个 token
    const fine = [];
    for (const tk of toks) {
      if (tk.k !== 't' || tk.v.length <= limit) { fine.push(tk); continue; }
      // G5-a（0.24）：split 的分隔符是 \s+，空白会被直接丢掉；回填侧 join('')
      // 拼回时句子之间的空格就没了（"A. B" → "A.B"，3882 字 changelog 30 段全粘成一坨）。
      // 改成带捕获组的切法，把分隔空白合并回前一片，保住原文空白。
      const sents = [];
      for (const part of String(tk.v).split(/(?<=[.!?;:])(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part) && sents.length) sents[sents.length - 1] += part;
        else sents.push(part);
      }
      for (const s of sents) {
        if (s.length <= limit) { fine.push({ k: 't', v: s }); continue; }
        // 一句话本身还超长（没有标点）：按空格硬切
        let rest = s;
        while (rest.length > limit) {
          let cut = rest.lastIndexOf(' ', limit);
          if (cut < limit * 0.5) cut = limit;
          fine.push({ k: 't', v: rest.slice(0, cut) });
          rest = rest.slice(cut);
        }
        if (rest) fine.push({ k: 't', v: rest });
      }
    }
    // 注意：parseTokens 产出的行内 token 是 { k:'i', id, children }，**没有 v 字段**。
    // 这里曾经写成 tk.v，超长块一切片就变成字面量 <i1>undefined</i1>：
    // 行内元素的原文丢了，模型再顺手翻一下就成了「未定义」，而这段还会进缓存，清缓存照旧复现。
    const seg = (tk) => (tk.k === 't' ? tk.v
      : (tk.k === 'i' ? '<i' + tk.id + '>' + (tk.children || []).map(seg).join('') + '</i' + tk.id + '>'
        : '{{' + tk.id + '}}'));
    // ② 累积到 limit 就收一片，尽量在句子边界断开
    const parts = [];
    let cur = [], curLen = 0;
    for (let i = 0; i < fine.length; i++) {
      const tk = fine[i];
      const s = seg(tk);
      cur.push(tk); curLen += s.length;
      if (curLen < limit) continue;
      // 到量了还没到句末 → 再多吃几段，别切半句（上限 1.6 倍）
      const atEnd = (t) => t.k === 't' && /[.!?;:。！？；][)"'\]]*\s*$/.test(String(t.v).trim());
      while (!atEnd(fine[i]) && i + 1 < fine.length && curLen < limit * 1.6) {
        i++;
        cur.push(fine[i]); curLen += seg(fine[i]).length;
      }
      parts.push(cur); cur = []; curLen = 0;
    }
    if (cur.length) parts.push(cur);
    const out = parts.map((p) => p.map(seg).join('')).filter((s) => s.trim());
    return out.length > 1 ? out : [src];
  }

  /** 伪标签序列结构是否未稳（`<i1>a</i2>` 这种 id 不配对的）。
   *  只比「开闭数量相等」的旧版会放行它，而回填时 restore() 按 id 取槽位 ——
   *  id 一错，整块内容就串到另一段上（P3-d）。 */
  function unstableSentence(s, slots) {
    const re = /<(\/?)(i\d+)>/g;
    const stack = [];
    let m;
    while ((m = re.exec(String(s == null ? '' : s)))) {
      const id = m[2];
      if (m[1] === '/') {
        if (stack.length === 0 || stack[stack.length - 1] !== id) return true;
        stack.pop();
      } else {
        stack.push(id);
      }
    }
    if (stack.length > 0) return true;
    // G5-b（0.24）：配对顺序对了还不够 —— 译文用的 id 必须都在原文槽位里，
    // 且每个 id 的开放次数不得超过原文可用次数（原文一个 <i1>，译文写两个
    // <i1> 也能过旧检查，回填时槽位错位、两块内容缝在一起）。slots 不传时
    // 保持旧行为（向后兼容）。
    if (Array.isArray(slots) && slots.length) {
      const avail = new Map();
      for (const sl of slots) {
        if (sl && sl.id != null) avail.set(sl.id, (avail.get(sl.id) || 0) + 1);
      }
      const used = new Map();
      re.lastIndex = 0;
      while ((m = re.exec(String(s == null ? '' : s)))) {
        if (m[1] === '') used.set(m[2], (used.get(m[2]) || 0) + 1);
      }
      for (const [id, n] of used) {
        if (!avail.has(id) || n > avail.get(id)) return true;
      }
    }
    return false;
  }

  function applyUnit(el, zh, map, slots, gate, fromCache) {
    if (!zh || zh === (el.textContent || '')) return false;
    // 译文里的伪标签 id 必须配对：<i1>a</i2> 回填会把槽位错到另一段，
    // 宁可不贴（保持英文），也不能把两块内容缝在一起
    // G5 复核 B 补：拒绝时以前不记 noteSkip，用户在界面上看到一块英文，
    // 日志里查不到任何原因（只看到后续的降级记录）。补一条，reason 用 'unstable'。
    if (/<i\d+>|<\/i\d+>/.test(zh) && unstableSentence(zh, slots)) {
      noteSkip('block', 'unstable', zh, el);
      return false;
    }
    // 熔断收口到 applyUnit 入口（审计 P0-1）：pattern / longblock / pending 三个
    // 「直通」调用点以前各自绕开熔断，React 高频重渲染下照样能自持循环。
    if (gate && !coolIfPingPong(el, gate.key, gate.kind)) return false;
    // ① 优先原地回填：结构一个节点都不动（React 安全），链接与样式也天然保住
    if (slots && slots.length > 0) {
      if (applyInPlace(el, zh, slots, fromCache)) {
        el.setAttribute('data-zh-block', '1');
        el.removeAttribute('data-zh-key');
        scheduleSave();
        return true;
      }
      // 有槽位却贴不进去（模型没按伪标签格式回 / 结构与序列化时对不齐）→ 默认宁可不贴。
      // restore() 是整棵 removeChild + innerHTML 重建，模型往返期间 React 插进来的
      // 按钮/输入框会连棵消失，节点引用也全被换掉 —— 审计 P0-2 实测形态。
      //
      // F-022-68（0.22 真机实证 2026-12-08）：**纯展示容器要例外**。
      // 实证块：简介正文 2716 字符 = 134 token / 70 个文本槽位 / 64 个占位符，
      // 模型把 70 段压成一整段 → applyInPlace 逐槽位比 k 必然对不上。
      // 旧代码在这里直接 return false，整块于是降级成「一个文本节点一条」——
      // 这才是用户看到的「碎片化」。**切片救不了**：实测 splitUnit 800/500/300
      // 分别只切 3/5/8 片，每片仍剩约 20~30 个槽位；真要逐槽对齐得切 35~70 片，
      // 额度不可接受。故对 changelog/description/markdown/readme/prose 放宽：
      // 允许落下去走整块重建，一次请求把整段翻完（`Blood Edge` 那类一致性也跟着好）。
      // 安全边界比 isContentBox 窄（不含 modal/toast/tooltip），且仍要过 canBlockReplace。
      if (!isRebuildSafeBox(el) || !canBlockReplace(el)) return false;
      noteSkip('block', 'rebuild:slot-mismatch', el.textContent || '', el);
    }
    // ② 结构对不上才重建 —— 但只在内容容器里做，且这块不能是我们不认识的 React 区域
    if (!isContentBox(el)) return false;
    const frag = restore(zh, map);
    if (!frag) return false;
    const txt = frag.textContent || '';
    if (!CJK.test(txt)) return false;         // 模型返回原文/空白 → 不动 DOM
    const before = fromCache ? Array.from(el.childNodes) : null;
    if (fromCache) drainOwnedWrites();
    writing = true;
    try {
      el.setAttribute('data-zh-block', '1');
      el.removeAttribute('data-zh-key');
      while (el.firstChild) el.removeChild(el.firstChild);
      el.appendChild(frag);
    } catch (e) {
      endWrite();
      return false;
    }
    if (fromCache) {
      finishOwnedWrites((change) => change.type === 'childList' && change.target === el);
      ownedBlocks.set(el, { before, after: el.innerHTML, parent: el.parentNode });
    }
    endWrite();
    scheduleSave();
    return true;
  }

  // ── 入队 / 出队 ──
  /** 失败/已放弃的条目：只要这块正被用户看着，冷却 90 秒后给它一次机会。
   *  之前是「失败过就永久跳过」，结果是更新日志这类长条目一旦被判失败，
   *  重新打开页面也永远是英文，只能清缓存重来。 */
  function reviveIfVisible(src, el) {
    const n = failed[src];
    if (n === undefined || n === 0) return true;
    // 还在可重试区间：退避由 retrySweep 掌控（到点发 pass 票据才放行）。
    // 计数保留 —— 删了计数就永远停在首轮，累加不到 MAX_TRY+1，必失败条目变永动机（P0-1）。
    if (n > 0 && n <= MAX_TRY) {
      if (sweepPass.has(src)) { sweepPass.delete(src); return true; }
      return false;
    }
    // n === -1（不可译）或 > MAX_TRY（已放弃）：只有用户真的盯着这段英文看，才值得再给一次
    if (!el || !inViewport(el)) return false;
    const rv = reviveCount.get(src) || 0;
    if (rv >= MAX_VISIBLE_REVIVE) return false;
    if (Date.now() - (reviveAt.get(src) || 0) < 300000) return false;
    // 全局节流：20 秒内最多复活 4 条。不然模型一出错，几十条同时复活、
    // 又一起失败，日志里刷一屏 revive visible，队列和显存全被打满。
    const now = Date.now();
    if (now - reviveBudgetAt > 20000) { reviveBudgetAt = now; reviveBudget = 4; }
    if (reviveBudget <= 0) return false;
    reviveBudget -= 1;
    reviveAt.set(src, now);
    reviveCount.set(src, rv + 1);
    delete failed[src];
    if (saveFail) saveFail(failed);
    log('info', 'revive visible', { n, rv: rv + 1, sample: String(src).slice(0, 40) });
    return true;
  }

  function enqueue(src, el) {
    if (keepSet.has(src)) return;          // 明确保持英文
    if (cache[src] !== undefined) return;
    if (!reviveIfVisible(src, el)) return;
    if (queueMeta.has(src)) {
      // 已在队列：只把元素挂上（同一个 src 可能对应多个元素）
      let set = pendingBySrc.get(src);
      if (!set) { set = new Set(); pendingBySrc.set(src, set); }
      set.add(el);
      return;
    }
    queue.add(src);
    queueMeta.set(src, { ts: Date.now(), visible: inViewport(el) });
    let set = pendingBySrc.get(src);
    if (!set) { set = new Set(); pendingBySrc.set(src, set); }
    set.add(el);
    try { el.setAttribute('data-zh-key', '1'); } catch (e) { /* ignore */ }
    live.queued = queue.size;
  }

  /** 块级素材采集（采集模式）：块级整块送翻的原文也要进 collected.json。
   *  节点级只采得到单文本节点的碎句，整句/整段这类最重要的素材以前一条都进不了表。
   *  采**剥掉伪标签/占位符后的纯文本**而不是 src：固定词库存的是纯文本原文
   *  （lookup 查词库前就是这么剥的），带 <i1>/{{2}} 的串没法直接当词表键；
   *  归一化与 normText 同口径（去零宽 + 空白折叠 + trim），单文本节点的块
   *  plain 后 ≈ 节点级的 t，两边素材在 Set 里天然归一，不重复占 COLLECT_MAX 额度。
   *  与节点级同开关（cfg.collectMode）、同上限（COLLECT_MAX / COLLECT_MAX_LEN）、
   *  同一张表，只加不改。长度口径与节点级一致：单条超 COLLECT_MAX_LEN 跳过
   *  不采（超长整段对词表没有价值，见 collectBlockPlain 内的闸门注释）。
   *  只在「确定要整块送翻」的路径上调用 —— 噪声/保留英文/文件名/自产通知等
   *  noteSkip 早退分支一律不采（那些不是待翻素材）。 */
  function collectBlockPlain(src) {
    if (!cfg.collectMode) return;
    const plain = normText(src.replace(/<\/?i\d+>/g, ' ').replace(/\{\{\d+\}\}/g, ' '));
    if (!plain) return;
    // 单条长度闸门（审计 E5 补漏）：整段素材超长就跳过 —— 词表要的是短固定
    // 文案，几千字整段对词表没有匹配价值，只会挤占短句的条数额度、把
    // collected.json 撑大（每 4 秒全量重写）。不截断：截断点落在任意字符上
    // 会造出查不中的半句假词条。
    if (plain.length > COLLECT_MAX_LEN) {
      if (!collectLenWarned) { collectLenWarned = true; log('warn', 'collect entry too long, skipped', { len: plain.length, max: COLLECT_MAX_LEN }); }
      return;
    }
    if (collected.size >= COLLECT_MAX) {
      if (!collectFull) { collectFull = true; log('warn', 'collect limit reached', { max: COLLECT_MAX }); }
      return;
    }
    collected.add(plain);
  }

  /** 段落单元处理（同步命中即换；否则入队）
   *  返回 true=已替换 / false=已入队或无需处理 / 'nodelevel'=这块不适合整块翻，请按文本节点处理 */
  const seenText = new WeakMap();   // el -> 上次处理时的 textContent 全文，用来跳过没变化的块
  const reviveAt = new Map();      // src -> 上次「可见复活」时间，防止反复重试烧 token
  const reviveCount = new Map();   // src -> 被可见复活过几次（封顶 MAX_VISIBLE_REVIVE）
  let reviveBudget = 8;            // 当前 20 秒窗口内还能复活几条
  let reviveBudgetAt = 0;

  /* F-023-38：stale 补偿重扫的计数与上限（见 processBlock 的 stale 分支 + walk 收尾） */
  const STALE_RETRY_MAX = 3;
  const STALE_RETRY_MS = 800;
  let staleHits = 0;
  let staleRound = 0;
  let staleTimer = null;

  function containsRestoredName(slots) {
    return isRestoredName && slots.some((slot) => slot.k === 't' && isRestoredName(slot.node.nodeValue.trim()));
  }

  function processBlock(el) {
    if (!el || !el.isConnected) {
      // F-023-38（2026-12-09）：这里以前只记一笔就放弃 —— 而 `stale` 恰恰是
      // 「内容确实在、但处理时元素已被 React 换掉」的竞态，新元素承载着同样的英文。
      // 弹窗/模态是重渲染最猛的地方，实测「删除视图」确认框整段英文永久不翻
      // （translator.log 03:49:49 `block:stale {"samples":["Are you sure you want to delete…"]}`，
      // 之后该子树再无任何 DOM 变化 → 再没有扫描来救它）。
      // 现在记一次 stale，由 walk 收尾时排一次延迟重扫（有上限，见 STALE_RETRY_*）。
      if (el) { staleHits++; noteSkip('block', 'stale', el.textContent, el); }
      return false;
    }
    // 多行 PRE/CODE（review4-M3）：整块折叠会把换行全吃掉，代码块直接变一行天书，
    // 根本不送翻 —— 走到这的 PRE 只可能是 walk 层没拦住的边角（如被 span 包住的 PRE）
    if (RAW_TAGS.has(el.tagName)) { noteSkip('block', 'rawtag', el.textContent, el); return false; }
    // F-023-58：已认领的块（自产通知的 data-zh-self、我们自己的 vmz-、host 打的 data-zh-skip）
    // 整块不进模型。要挡的是「同块里的兄弟文本触发块级翻译，把我们的通知文案一起串进 unit」
    // —— 只在文本节点上拦是不够的，块级序列化会绕过去。
    if (isZhSkip(el)) { noteSkip('block', 'zhskip', el.textContent, el); return false; }
    if (el.getAttribute('data-zh-block') === '1') {
      // React 重渲染会把内容还原成英文，但标记还留着 → 会永久卡英文，这里摘掉重来
      const cur = el.textContent || '';
      if (cur && !CJK.test(cur)) el.removeAttribute('data-zh-block');
      else return false;
    }
    // 内容容器以外的地方（列表行、卡片、设置页…）：只要块里挂的子元素不多，
    // 照样整块翻 —— 回填走「原地改文本」的路子，不增删节点，React 不会跟着崩。
    // 子元素特别多的容器（整片区域）才退回节点级，避免一句话把十几个控件粘在一起
    if (!isContentBox(el) && el.children.length > 12) { noteSkip('block', 'degrade:many-children', el.textContent, el); return 'nodelevel'; }

    // 已处理过且内容一字不差 → 跳过。以前只比长度：React 虚拟列表回收复用节点时，
    // 新旧文本字符数恰好相同就会被当成「同一段已处理的文本」永久跳过
    // （data-zh-key 是常量 '1'，不携带内容信息，serialize 又在短路之后才调用，
 // 连「内容是否真的相同」都不会被比较）。改为存全文比对，同长不同文照样翻。
    const txt = el.textContent || '';
    if (el.getAttribute('data-zh-key') === '1' && txt && seenText.get(el) === txt) return false;
    seenText.set(el, txt);

    const { src, map, slots } = serialize(el);
    if (!src) { noteSkip('block', 'empty', '', el); return false; }
    if (typeof containsRestoredName === 'function' && containsRestoredName(slots)) {
      noteSkip('block', 'restored-name', src, el);
      return 'nodelevel';
    }
    // F-023-58：整块就是我们的通知文案 —— 真机序列化形态是 `<i1>连接正常（模型：…</i1>`
    // （translator.log 20:46:04 dom half candidates 里就是这一条）。必须在**切片/入队之前**挡：
    // 同一块里排在前面的兄弟文本（勾号、动作按钮）会先触发块级翻译，把我们的文案
    // 串进 unit 一起送模型 —— 只在文本节点上拦，块级这一步绕得过去。
    if (selfNoticeInSrc(src, el)) { noteSkip('block', 'self-notice', src, el); return false; }

    // 压缩包文件名整块（下载页行）：退回节点级，由 handleFileNameNode 剥尾贴名（零模型）。
    // 整块送模型既烧调用，还会让模型去「翻译」时间戳和 hash。
    if (fileStemOf(src)) { noteSkip('block', 'degrade:filestem', src, el); return 'nodelevel'; }

    // 显式要求保持英文的名字（gamenames-keep.json）：打标记后直接走，不送翻、不记失败
    if (keepSet.has(src) || keepSet.has(normText(src))) {
      try { el.setAttribute('data-zh-key', '1'); } catch (e) { /* ignore */ }
      noteSkip('block', 'keep', src, el);
      return false;
    }

    // 超长块（整段更新日志动辄几千字符，单次送模型必截断）→ 切片翻译再拼
    if (src.length > MAX_LEN) return processLongBlock(el, src, map, slots);

    // pattern 白名单必须先于 okUnit（2026-10-26 真机实录）：健康检查
    // 「Missing required mod for: <i1>重制版可错过任务增强功能</i1>」的模组名
    // 来自 Vortex 状态树，React 首渲染即中文 → 整块含 CJK → okUnit 早退判死，
    // pattern 在后面永远轮不到，前缀节点也被 handleTextNode 的 false 短路
    // 永久困在英文。pattern 是人工维护的句式白名单，命中即可翻，无需 okUnit 把关；
    // keepSet（保留英文）与 fileStemOf（文件名通道）优先级仍在其前面。
    // 贴不上（slots 配平失败/非内容容器）时降节点级 —— 让前缀节点去查词典
    // 前缀键（pack.json "Missing required mod for:"），模组名节点是中文无需处理。
    const pat = patternHit(src);
    if (pat) {
      if (!canBlockReplace(el)) return 'nodelevel';
      return applyUnit(el, pat, map, slots, { key: src, kind: 'pattern' }) ? true : 'nodelevel';
    }

    if (looksChinese(src) && fixGameNameResidual(el)) {
      noteSkip('block', 'gamename-fixed', src, el);
      return false;
    }

    if (!okUnit(src)) { noteSkip('block', 'unit:' + (unitWhy || 'unknown'), src, el); return false; }

    // 身份行守卫（review4-H2）：`<i1>{{2}}</i1>BigBizkit` 这种「伪标签+占位符+裸产品名」
    // 窄形态是下载页拼出来的身份行，不是可翻文本 —— 送翻必产垃圾，直接跳过
    if (/^<i\d+>\s*\{\{\d+\}\}\s*<\/i\d+>\s*[A-Za-z0-9._-]{1,32}\s*$/.test(src)) {
      noteSkip('block', 'identity-row', src, el);
      return false;
    }

    // Browse Collections 作者名守卫（F-022-11，2026-11-21 真机取证；同日复审收紧）：
    // Author 组件是 `<span className="truncate">{name}</span>`（头像 Image alt=""），
    // 没有 author/uploader class → handleAuthor 的前缀+祖先两道都命不中，纯用户名被当正文
    // 送翻。真机证据：domCache 5 条被误翻（MarkMedia→标记媒体、EroContent→成人内容）、
    // failCache 69 条作者名白烧请求。序列化形态固定为
    //   <i1><i2>{{3}}<i4>…</i4></i2><iN>NAME</iN></i1>
    // （{{3}}=头像 img，中间只允许空 <iN>=图标/边框，不允许任何正文），命中即整节点跳过。
    // 复审收紧原因：旧写法少一个占位符右大括号，且 [\s\S]*? 可吞掉合法正文，
    // 6/6 合法正文被误 BLOCKED。新写法固定三层骨架，并只放行中间的空伪标签层。
    // 离线验证：真机 domCache 378/failCache 96 全量跑，命中 5/69 全是作者，正文误伤 0；
    // 正样本 4/4 拦，合法正文 6/6 放行（脚本在 D:\测试临时文件夹\vortex-browse-extract\）。
    const browseAuthorMatch = src.match(/^<(i\d+)><(i\d+)>\{\{\d+\}\}([\s\S]*?)<\/\2><(i\d+)>[A-Za-z0-9._-]{1,40}<\/\4><\/\1>$/);
    if (browseAuthorMatch) {
      let authorMid = browseAuthorMatch[3].replace(/\s+/g, '');
      let authorPrev;
      do { authorPrev = authorMid; authorMid = authorMid.replace(/<i\d+><\/i\d+>/g, ''); } while (authorMid !== authorPrev);
      if (authorMid === '') { noteSkip('block', 'author-row', src, el); return false; }
    }

    // 词库优先（0 token）。块级串带伪标签时，词库里存的往往是纯文本原文
    // （更新日志/简介都是这样）→ 去掉标签再查一次，命中就直接换，不调模型
    const provenance = {};
    let hit = lookup(src, provenance);
    if (!hit) {
      // 被 JSON 包了一层的标题（["LogicMods Load Order"]）：去掉壳再查词库，省一次模型调用
      const bare = shellInner(src);
      if (bare && bare !== src) hit = lookup(bare, provenance);
    }
    if (!hit && /<i\d+>/.test(src)) {
      const plain = normText(src.replace(/<\/?i\d+>/g, '').replace(/\{\{\d+\}\}/g, ''));
      if (plain && plain !== src) hit = lookup(plain, provenance);
    }
    // 命中词库/缓存就立刻换。换不上（例如整块被一个 span 包住、译文只是纯文本）
    // 时若有内联子元素，就退回节点级逐段写 —— 否则这类块会永远停在英文
    // F-022-64（2026-12-08 真机实证 `Miscellaneous` 反复 `degrade:apply-failed`）：
    // 旧写法 `slots.length > 1 ? 'nodelevel' : false`，**单槽位的块压根不试节点级**。
    // 而「单行内包裹 + 纯文本译文」恰恰是必然失败的那一类：
    //   DOM 是 `<div class="nxm-pill"><span>Miscellaneous</span></div>` → 序列化成
    //   `<i1>Miscellaneous</i1>`（1 个行内槽位），译文来自种子词库是纯文本「杂项内容」
    //   （1 段 t），applyInPlace 逐项比 k 时会 `'i' !== 't'` 直接失败 —— 于是永久英文，
    //   每轮重扫还重记一次日志。日志 `samples:["<i1>Miscellaneous</i1>"]` 即此形态。
    // 现在：单槽位且是行内元素、译文不带伪标签 → 降节点级，由 handleTextNode
    // 把译文写进那个 span 的文本节点（不增删元素，React 无感）。
    const fallback = (zh) => {
      if (slots.length > 1) return 'nodelevel';
      if (slots.length === 1 && slots[0].k === 'i' && !/<i\d+>/.test(String(zh))) return 'nodelevel';
      return false;
    };
    if (hit) {
      // 顺序不能反（审计 P3-a）：先判这块能不能整块重建，**再**记拉锯账。
      // 反过来写的话，每次「不能重建」的块也记一次数，普通虚拟列表复用几次节点
      // 就把计数顶爆、白挨一次熔断（60 秒不贴译文）。
      if (!canBlockReplace(el)) { noteSkip('block', 'degrade:unsafe', src, el); return 'nodelevel'; }
      // 拉锯熔断（块级路径）：命中缓存/词库就立刻回填，而 React 重渲染可能把译文还原成英文，
      // 于是「回填→还原→再回填」自持 —— 每轮还要全树重扫，在下载/进度这类高频重渲染界面
      // 上能把 renderer 一个核吃满（Vortex 2.9.0 更新下载实测卡死）。同一元素+同一原文
      // 反复回填超过上限就判定拉锯，打跳过标记彻底退出。
      if (!coolIfPingPong(el, src, 'block')) { noteSkip('block', 'pingpong', src, el); return false; }
      const done = applyUnit(el, hit, map, slots, null, provenance.fromCache);
      if (done) noteHit(src);
      else noteSkip('block', 'degrade:apply-failed', src, el);
      return done ? true : fallback(hit);
    }

    // （pattern 检查已前移至 okUnit 之前 —— 见上方注释，2026-10-26）

    if (!canBlockReplace(el)) { noteSkip('block', 'degrade:unsafe', src, el); return 'nodelevel'; }    // 危险块交给节点级
    // 块级素材采集：到这里所有闸门都过了，确定要整块送翻 —— 原文进素材表（与节点级同表同上限）
    collectBlockPlain(src);
    enqueue(src, el);
    return false;
  }

  /** 超长块：按句子切成 ≤PART_LEN 的片，分别走缓存/队列，全部到齐后一次拼回 */
  function processLongBlock(el, src, map, slots) {
    // 控件保护优先于「内容容器」：以前写成 &&，等于在 changelog/description 里
    // 绕过 canBlockReplace，含按钮的长块一旦走 restore() 就会 removeChild 掉整棵子树，
    // React 记着的节点没了 —— 正是注释里写的「整页崩」。
    if (!canBlockReplace(el)) { noteSkip('block', 'degrade:unsafe-long', src, el); return 'nodelevel'; }
    const plain = src.replace(/<\/?i\d+>/g, ' ').replace(/\{\{\d+\}\}/g, ' ');
    if (!/[A-Za-z]{2,}/.test(plain)) { noteSkip('block', 'long:no-letters', src, el); return false; }
    const parts = splitUnit(src, PART_LEN);
    if (parts.length < 2) { noteSkip('block', 'long:no-split', src, el); return false; }
    // 长块素材采集：切片是碎句，整段才是词表要的 —— 采整块原文，不采切片
    collectBlockPlain(src);
    let all = true;
    let fromCache = false;
    const got = [];
    for (const p of parts) {
      // 纯标签/纯符号片：不需要翻译，原样留在结果里
      if (!okUnit(p)) { got.push(p); continue; }
      const provenance = {};
      const h = lookup(p, provenance);
      if (h) {
        fromCache = fromCache || !!provenance.fromCache;
        got.push(h); noteHit(p); continue;
      }
      if (cache[p] === p) { got.push(p); continue; }
      // 某片已经判「不可译」或重试耗尽 → 永远等不到「全部到齐」，整段会一直英文。
      // 这时候降级成逐节点翻译，碎一点但至少有中文。
      const st = failed[p];
      if (st === UNTRANSLATABLE || (typeof st === 'number' && st > MAX_TRY)) {
        noteSkip('block', 'degrade:part-gaveup', p, el);
        return 'nodelevel';
      }
      all = false;
      if (cache[p] === undefined && !queueMeta.has(p) && reviveIfVisible(p, el)) {
        queue.add(p);
        queueMeta.set(p, { ts: Date.now(), visible: inViewport(el) });
      }
    }
    live.queued = queue.size;
    if (!all) { noteSkip('block', 'long:pending', src, el); return false; }
    const joined = got.join('');
    if (applyUnit(el, joined, map, slots, { key: src, kind: 'longblock' }, fromCache)) return true;
    // F-023-33（2026-12-09 真机实证）：这里以前是 `return applyUnit(...)` —— 成功 true、
    // 失败 false。而 handleTextNode 尾部是 `if (r !== 'nodelevel') return r;`，
    // 返回 false 等于把这个文本节点直接丢掉；同块后面的兄弟因为 visited 已命中，
    // 反倒落到 processNode 被逐段翻掉。**结果：每个块级失败的块恰好残留 1 段英文，
    // 且必然是整块的第一段。** 实证：《发光血刃》详情首段
    //   `Luminous Blood Edge adds a vibrant glow to the blade of EVE's default sword…`
    // 永久英文、其后每段全中文；该串 slot-mismatch 4 次，domCache 47 条里没有它的键
    // （它从来没被单独送翻过）。槽位对不上 + 整块重建又没成 = 终态失败，必须降节点级
    // 让首段自己去翻。单槽位保持 false（与词库命中路径的 fallback 同口径，省一次请求）。
    // 拉锯熔断（coolIfPingPong 已打 data-zh-skip）时保持 false，不许降级绕过保护。
    if (isZhSkip(el)) return false;
    return slots && slots.length > 1 ? 'nodelevel' : false;
  }

  // ── F-019-31 / F-019-32 已整档移除（2026-11-13 用户裁决）──
  // 原实现给名字元素 + 所在单元格打 data-zh-fit → 注入 <style> 放宽换行规则。
  // 用户实测后判定不需要，且要求「不影响 Vortex 本身的功能表现」，故 CSS、
  // 打标属性、观察器跳过分支、启动注入一并删除，配置项 fitNameLayout 不再被读。
  // 复现老行为请回滚到 0.18 的 dom-translator.js，不要在这里加回半截。
  //
  // ── 名字闸门（D1/D2/D3）──────────────────────────────────────────
  // 模组名的译文只来自状态层 cache.json（nameTranslationOf，已过验收），
  // DOM 层只读不写 domCache；查不到就按 step2 老行为——不贴、也不送模型
  // （送模型正是 domCache 里那些带引号缝合怪译文的来源）。

  /** 记录「这段文本长得像模组名」（供 unfinishedName 事后补翻诊断） */
  function noteNameCandidate(t, el) {
    if (!t || t.length < 3 || t.length > 160) return false;
    if (!LATIN_NAME_RE.test(t)) return false;
    if (nameCandidates.size < 500) nameCandidates.set(t, el);
    return true;
  }

  /** 闸门：是模组名就不许走普通文本路（不进模型、不写 domCache）。
   *  F1：`<游戏名> Vortex Extension` 是扩展显示名不是模组名（同名不同物），
   *  拦下来反而一个写者都没有（cache.json 无此键 → 不贴；prune 又删 domCache →
   *  永久英文），必须放行去送模型。 */
  /** 「扩展显示名」豁免（F-022-28，0.22）：`<游戏名> Vortex Extension` 是扩展自己的显示名，
   *  不是模组名 —— 它常与已装 mod 同名（签名表命中），但翻掉它等于把扩展名改成中文，
   *  用户按名字找扩展就找不到了。原来只有 `blockedByName` 有这个豁免、`nameKnown` 没有，
   *  于是文本路径放行、属性路径（title / aria-label 只判 nameKnown）判成「已知名字」不送模型
   *  → 同一显示名两条口径，悬停提示与无障碍标签永远英文。
   *  单点定义，两处共用。 */
  function isExtDisplayName(t) {
    return /\bvortex\s+extension$/i.test(String(t == null ? '' : t).trim());
  }

  function blockedByName(t) {
    if (isExtDisplayName(t)) return false;
    if (!nameGate) return false;
    try { return !!nameCheck(t); } catch (e) { return false; }
  }

  /** 闸门查询（带 try/catch：状态树异常时不能炸掉整条翻译）。
   *  nameGate 恒返 {hit, epoch} —— `!!nameGate(t)` 在 hit 为 null 时也恒真，
   *  必须解包 .hit（fix-1025-dom 的 mock 就是这个形状）。 */
  function nameCheck(t) {
    try { const g = nameGate(t); return g && g.hit ? g.hit : null; } catch (e) { return null; }
  }

  /** 贴名的译文（kill switch 内检，D3） */
  function namePasteOf(t) {
    if (cfg && cfg.domWriteNames === false) return null;
    if (typeof isRestoredName === 'function' && isRestoredName(t)) return null;
    if (!nameTranslationOf) return null;
    try { return nameTranslationOf(t); } catch (e) { return null; }
  }

  /** 这段文本是不是已知模组名（processNode 的兜底：贴不上也不送模型）。
   *  同样解包 .hit：nameGate 返 {hit:null} 时 `!!` 会把整页文本都判成名字。 */
  function nameKnown(t) {
    // F-022-28（0.22）：与 blockedByName 同口径 —— 扩展显示名不算「已知模组名」，
    // 属性路径（title/aria-label）才会把它送翻，不再永远留英文。
    if (isExtDisplayName(t)) return false;
    if (!nameGate) return false;
    try { const g = nameGate(t); return !!(g && g.hit); } catch (e) { return false; }
  }

  /** 贴名主路径：只写 nodeValue，不碰状态库、不写 domCache（D1），
   *  与词库/缓存命中共用 coolIfPingPong（拉锯熔断单一实现）。 */
  function handleNameNode(node, raw, t, el) {
    if (typeof isRestoredName === 'function' && isRestoredName(t)) return false;
    const zn = namePasteOf(t);
    // 名字闸门认得出这是模组名、cache.json 里却没有合格译文 → 这行会一直是英文，
    // 而且不进模型（D1/D2 的既定行为）。以前到这里就结束，是「想修也无处可修」的一类；
    // F-023-36 起请求状态层补翻一次（不写 domCache，译文仍走 cache.json 验收），
    // 翻成后下一轮扫描自动贴上。
    if (!zn) {
      if (requestNameRetranslate && canRequest()) {
        const scope = requestScope;
        try { requestNameRetranslate(t, () => isCurrent(scope) && canRequest(), scope.signal); } catch (e) { /* ignore */ }
      }
      noteSkip('text', 'name-nopaste', t, el); return false;
    }
    if (!coolIfPingPong(el, t, 'name')) { noteSkip('text', 'pingpong-name', t, el); return false; }
    const next = raw.replace(t, () => zn);
    if (next === raw) { noteSkip('text', 'name-nochange', t, el); return false; }
    writing = true; node.nodeValue = next; endWrite(); noteHit(t);
    return true;
  }

  /** 压缩包文件名贴名（0.16.3 续16）：剥骨架 → 查短名译文 → 尾巴原样拼回。
   *  `Stellar Blade Vortex Extension 1.0.4 1.0.8-2025-10-19T15-42-60E1a5f8f9.zip`
   *    → `剑星 Vortex 扩展 1.0.4 1.0.8-2025-10-19T15-42-60E1a5f8f9.zip`
   *  只读 cache.json（D1 单一缓存源），零模型调用；查不到返回 false，交回原逻辑。 */
  function handleFileNameNode(node, raw, t, el) {
    const stem = fileStemOf(t);
    if (!stem) return false;
    // 缓存里只存「干净骨架」的键，而真机文件名尾部常粘着 fileId / 括号年份：
    //   `Resident Evil 4 (2023) Vortex Extension 913 1.0.1 …zip`
    // 拿整段骨架直接查必然落空 → 落空就交给模型 → 模型把版本尾巴揉进中文
    // （实测 `扩展包913` / `扩展包241` / `扩展包1.0.4`）。逐级退化再查一次。
    const cands = [stem];
    const push = (x) => { const v = String(x || '').trim(); if (v && cands.indexOf(v) < 0) cands.push(v); };
    const noNum = stem.replace(/[\s_\-.]+(\d{1,8})$/i, '');
    const noParen = stem.replace(/\s*\([^)]*\)\s*$/, '');
    push(noNum); push(noParen); push(noNum.replace(/\s*\([^)]*\)\s*$/, ''));
    if (typeof isRestoredName === 'function' && cands.some(isRestoredName)) return false;
    let zn = '';
    let hit = '';
    // F-022-31（0.22）：文件名通道优先走下载链查缓存（`dlname:` 命名空间，落空才单向借裸键），
    // 落空再退回通用名贴名。kill switch 与 namePasteOf 同口径。
    const filePasteOf = (x) => {
      if (cfg && cfg.domWriteNames === false) return null;
      if (dlNameCacheOf) {
        try { const v0 = dlNameCacheOf(x); if (v0) return v0; } catch (e) { /* 退回通用路 */ }
      }
      return namePasteOf(x);
    };
    for (const c of cands) { const v = filePasteOf(c); if (v) { zn = v; hit = c; break; } }
    if (!zn) return false;
    const at = t.indexOf(hit);
    if (at < 0) return false;
    // 骨架后紧跟的 fileId 不是名字的一部分。Nexus 文件名格式是
    //   `<名字> <fileId> <版本> <日期T时-分Z> <hash>.zip`
    // 留着它就是 `剑星 Vortex 扩展包1324 1.0.9 …` 这种数字粘连
    // （fileStemOf 只在算骨架时剥掉 fileId，尾巴是从原串切下来的，不剥就还在）。
    // 只吃「3 位以上连续数字、且前后还是分隔符」—— `1.0.9` 的 1 后面是点，不会误伤；
    // `Cyberpunk 2077` 的 2077 在骨架里、不在 tail 开头，也不会误伤。
    // 替换成空串（不是空格）：fileId 前后各有一个分隔符，吃掉 fileId 后剩下的那个
    // 正好顶位，替成空格会拼出 `扩展包  1.0.9` 双空格。
    const tail = t.slice(at + hit.length).replace(/^([\s_\-.]*)(\d{3,})(?=[\s_\-.])/, '');
    // 译文与尾巴之间必须留一个空格：中文紧贴数字就是 `扩展包1.0.4` 这种连体。
    const next = raw.replace(t, () => zn + (tail && !/^\s/.test(tail) ? ' ' + tail : tail));
    if (next === raw) return false;
    if (!coolIfPingPong(el, t, 'file')) return false;
    writing = true; node.nodeValue = next; endWrite(); noteHit(t);
    return true;
  }

  /** 节点级：按钮文本、容器直挂文本、超长块 */
  function processNode(node, raw, t, el) {
    // 名字译文优先（D1：来自状态层 cache.json，经验收；查不到就按老行为走）。
    // kill switch：cfg.domWriteNames === false 时整档回退，一律不贴。
    // 命中后与词库/缓存命中共用同一套拉锯熔断（coolIfPingPong 单一实现）。
    const zn = namePasteOf(t);
    const provenance = {};
    const hit = zn || lookup(t, provenance) || (() => { const b = shellInner(t); return b ? lookup(b, provenance) : null; })();
    if (hit) {
      // 拉锯熔断：命中缓存/词库就会立刻改写，而 React 重渲染又可能把译文还原成英文，
      // 于是「写完→还原→再写」自持循环 —— 每循环一次还要全树重扫，在下载/进度这类
      // 高频重渲染界面上会把 renderer 一个核吃满、界面卡死。同一节点改写超过上限
      // 就判定拉锯，给它打跳过标记彻底退出（不再扫描、不再改写）。
      // 计数键必须是「元素 + 原文」而不是文本节点：React 重渲染（以及设置 textContent）
      // 会重建 text node，按节点记数的话每轮都是新节点、计数永远归 1，熔断永远不触发。
      if (!coolIfPingPong(el, t, 'node')) return false;
      // 第二参数用回调：直接传字符串的话，译文里的 $& / $` / $1 会被当成替换模式展开，
      // 该段文字会被吞掉半截，而且结果还会进缓存，重扫也修不回来。
      const next = raw.replace(t, () => hit);
      if (next !== raw) {
        if (provenance.fromCache) drainOwnedWrites();
        writing = true;
        try { node.nodeValue = next; } finally { endWrite(); }
        if (provenance.fromCache) {
          finishOwnedWrites((change) => change.type === 'characterData' && change.target === node);
          rememberTextWrite(node, raw);
        }
        noteHit(t); scheduleSave(); return true;
      }
      return false;
    }
    // 采集是 Set，天然去重，但**没有上限**：开着采集模式长期挂机，
    // collected 会一直涨到几 MB（审计 E5）。到了上限就停采，只报一次，
    // 不静默也不报错——素材够用了，再攒下去只是把 collected.json 撑爆。
    // 单条长度闸门（审计 E5 补漏，与块级 collectBlockPlain 同口径）：一个文本
    // 节点也可能是一整段 changelog（超长原文），同样跳过不采 —— 词表要的是
    // 短固定文案，超长整段没有匹配价值，还把 collected.json 撑大（每 4 秒
    // 全量重写）。不截断：半句假词条查不中、还占 Set 去重位。
    if (cfg.collectMode) {
      if (t.length > COLLECT_MAX_LEN) {
        if (!collectLenWarned) { collectLenWarned = true; log('warn', 'collect entry too long, skipped', { len: t.length, max: COLLECT_MAX_LEN }); }
      } else if (collected.size >= COLLECT_MAX) {
        if (!collectFull) { collectFull = true; log('warn', 'collect limit reached', { max: COLLECT_MAX }); }
      } else {
        collected.add(t);
      }
    }
    if (cache[t] !== undefined) { noteSkip('node', 'cache-same', t, el); return false; }
    // 闸门说是模组名但贴不上（没有合格译文）→ 不送模型：名字由状态层队列翻译，
    // 这里送模型只会产出 domCache 垃圾（0.16.2 实录：带引号的缝合怪译文）。
    if (nameKnown(t)) { logNameMiss(t, el); noteSkip('node', 'name-known', t, el); return false; }
    if (!reviveIfVisible(t, el)) { noteSkip('node', 'retry-cool', t, el); return false; }
    if (!isTranslatable(t, el)) { noteSkip('node', 'trans:' + (transWhy || 'unknown'), t, el); return false; }
    if (queueMeta.has(t)) return false;
    queue.add(t);
    queueMeta.set(t, { ts: Date.now(), visible: inViewport(el) });
    live.queued = queue.size;
    return false;
  }

  /** 作者行：只翻前缀（By / Created by / Uploaded by），作者名原样保留 */
  /** 裸用户名判据（F-022-27，0.22）。
   *  调用前提：该节点已确认处在 author/uploader 容器里（调用方用 closest 判过），
   *  且 `handleAuthor` 的 `created by / uploaded by / by` 前缀没命中。
   *  这种情况下剩下的内容**就是作者名本身**，不许翻 —— 用户名是标识符不是词：
   *  `MarkMedia` 会被译成「标记媒体」、`Beeeeeyoself` 会被译成「做你自己」，
   *  用户点作者主页对不上（真机 domCache 5 条实证）。
   *  只认「单 token、无空白、无汉字、2~40 字符」——有空格就可能是句子，交给通用路；
   *  含汉字说明已经是中文（或中英混排正文），也不碰。 */
  function looksLikeBareUsername(t) {
    const s = String(t == null ? '' : t).trim();
    if (!s || s.length > 40) return false;
    if (/\s/.test(s)) return false;
    if (/[\u4e00-\u9fff]/.test(s)) return false;
    return /^[A-Za-z0-9_.\-]{2,40}$/.test(s);
  }

  function handleAuthor(node, raw, t, el) {
    const m = t.match(/^(created by|uploaded by|by)\s+([\s\S]+)$/i);
    if (!m) return false;   // 纯作者名不翻
    const prefixZh = /^created by$/i.test(m[1]) ? '创建者：' : (/^uploaded by$/i.test(m[1]) ? '上传者：' : '作者：');
    // 必须用 replacer 函数：作者名是用户可控内容（Nexus 用户名），字符串 replace 的
    // replacement 里 $& / $` / $' / $$ 会被展开成匹配串，作者名含 $& 就输出
    // 「创建者：Created by Foo$&Bar」这种重复粘连文本并写进 DOM + 缓存。
    const next = raw.replace(t, () => prefixZh + m[2]);
    if (next === raw) return false;
    if (el && !coolIfPingPong(el, t, 'author')) return false;
    writing = true; node.nodeValue = next; endWrite(); scheduleSave();
    return true;
  }

  // 词典前缀句（2026-10-26 健康检查实录，探针定案）：「Missing required mod(s) for: <模组名>」
  // 的模组名由 React 从状态树渲染（中文），且整行是可点击项（祖先命中 NO_BLOCK_SEL，
  // 探针同区域的 Download 句也被 canBlockReplace 降级为旁证）→ 块级永远降节点级；
  // 而节点文本 = 前缀+模组名整串，词典全等查不中 → 永久英文。这里按「固定前缀+余串」
  // 节点级替换（handleAuthor 同款写回路径，那条已被 Download 句真机验证）：
  // 前缀用固定译文，余串（模组名，已是中文）原样保留，零误伤。
  // 自查补（同日）：2.9.0 兄弟句「Missing mod may be required for:」同病同修，
  // 译文格式与 pattern 输出保持一字不差。
  function handlePrefixSentence(node, raw, t, el) {
    let prefixZh = null;
    let rest = null;
    let m = /^(missing required mods? for:)\s*([\s\S]+)$/i.exec(t);
    if (m) {
      prefixZh = /^missing required mods for:/i.test(m[1]) ? '缺少多个必需模组：' : '缺少必需模组：';
      rest = m[2];
    } else {
      m = /^missing mod may be required for:\s*([\s\S]+)$/i.exec(t);
      if (m) { prefixZh = '可能缺少'; rest = m[1] + ' 所需的模组'; }
    }
    if (!prefixZh) return false;
    // replacer 函数防 $& 展开：余串是模组名（用户可控内容），同 handleAuthor 的教训
    const next = raw.replace(t, () => prefixZh + rest);
    if (next === raw) return false;
    if (el && !coolIfPingPong(el, t, 'prefix')) return false;
    writing = true; node.nodeValue = next; endWrite(); scheduleSave();
    return true;
  }

  function handleTextNode(node, visited) {
    // 0.18：元数据列（版本/大小/作者/日期…）既不送翻也不贴名。
    // 必须排在所有分支之前：文件名剥骨架、名字闸门贴名、块级送翻都在这之后。
    if (typeof columnGuard === 'function' && node.parentElement && columnGuard(node.parentElement)) return false;
    const raw = node.nodeValue;
    if (!raw) return false;
    const t = raw.trim();
    if (!t) return false;
    const el0 = node.parentElement;
    if (!el0) return false;
    if (typeof isRestoredName === 'function' && isRestoredName(t)) {
      noteSkip('text', 'restored-name', t, el0);
      return false;
    }
    if (SKIP_TAGS.has(el0.tagName)) { noteSkip('text', 'skiptag', t, el0); return false; }
    // 文本的直爹就是 PRE/CODE（review4-M3）：折叠即丢换行，根本不送翻
    if (RAW_TAGS.has(el0.tagName)) { noteSkip('text', 'rawtag', t, el0); return false; }
    if (isZhSkip(el0)) { noteSkip('text', 'zhskip', t, el0); return false; }
    // F-023-58：我们自己发的通知文案。必须排在**所有**入队分支之前（块级 queue.add /
    // 节点级 processNode 都在后面），否则它会被当正文送翻 —— 就是 20:26:52 那条
    // noop sample="连接正常（模型：deepseek-flash）…" 的来源。
    if (selfNoticeOf(t, el0)) { noteSkip('text', 'self-notice', t, el0); return false; }
    // B2：归一口径三条路径要一致 —— 块级（processBlock）与属性（handleAttrs）都查
    // keepSet.has(x) || keepSet.has(normText(x))，只有这里只查字面值 t（仅 trim，
    // 不去零宽/不折叠空白）。词表里带零宽或多空白的条目在块级被跳过、文本节点却被送翻。
    // 复用同文件同一份 normText()，不另写归一化。
    if (keepSet.has(t) || keepSet.has(normText(t))) {
      try { el0.setAttribute('data-zh-key', '1'); } catch (e) { /* ignore */ }
      noteSkip('text', 'keep', t, el0);
      return false;
    }

    // 作者行优先：永远走节点级前缀替换，绝不整块替换（作者名不许翻）
    // F-022-27（0.22）：原来只 `return handleAuthor(...)` —— 它只认 `created by / uploaded by / by`
    // 三种前缀，**裸用户名直接返回 false**，于是继续走通用文本路径被当正文送翻
    // （`JohnDoe` → 「约翰·多伊」，点作者主页对不上；本地化过的前缀如「作者：」同样命不中）。
    // 现在：前缀形态照旧替换；明确处在 author/uploader 容器里但不像句式时，按「裸用户名」处理
    // —— 不翻、不送模型、不记失败，直接当作已处理。
    if (el0.closest && el0.closest('[class*="author"],[class*="uploader"]')) {
      if (handleAuthor(node, raw, t, el0)) return true;
      if (looksLikeBareUsername(t)) { noteSkip('text', 'username', t, el0); return true; }
    }
    // 词典前缀句其次（2026-10-26）：健康检查「Missing required mod(s) for: X」整串在
    // 一个文本节点里且整行可点击（祖先 NO_BLOCK_SEL）→ 块级降级、词典全等 MISS，
    // 只有这里能救。放在名字闸门之前：整句不是模组名，零冲突。
    if (/^missing (?:required mods?|mod may be required) for:/i.test(t)) {
      if (handlePrefixSentence(node, raw, t, el0)) return true;
    }

    // 下载页压缩包文件名：剥骨架查短名（零模型）。必须排在名字闸门之前 ——
    // 闸门命中后是 `return handleNameNode(...)`，贴不上就整条放弃，这里永远轮不到。
    if (handleFileNameNode(node, raw, t, el0)) return true;
    // 是压缩包整串但查不到干净骨架的译文 → 到此为止，绝不交给通用通道。
    // 整串送模型必然把 fileId / 版本尾巴揉进中文：实测 `剑星 Vortex 扩展包1324 1.0.9 …`
    // `生化危机4 (2023) Vortex 扩展包913 1.0.1 …`（2026-10-25 用户截图）。
    // 那比保持英文更糟 —— 中文里夹着数字，看着像「翻好了」，实际是垃圾，
    // 而且会被写进 domCache 永久固化（缓存优先于剥尾通道，新算法再没机会跑）。
    if (fileStemOf(t)) { noteSkip('text', 'filename-nohit', t, el0); return true; }

    // 名字闸门优先于块级/节点级：是模组名就走贴名路（只读 cache.json，D1），
    // 既不进模型也不写 domCache；贴不上就保持英文（与 step2 老行为一致）。
    if (noteNameCandidate(t, el0) && blockedByName(t)) return handleNameNode(node, raw, t, el0);

    const blk = leafBlockOf(node);
    if (blk) {
      // ★ 块级降级（'nodelevel'）时**绝不能**把同块后面的兄弟文本节点一并丢掉。
      // 以前写的是 `if (visited.has(blk)) return false;`：块降级的典型场景（子元素过多 /
      // 含外链 / 压缩包整块）恰恰意味着「这块只能靠节点级逐段处理」，可每次扫描里
      // 只有块内**第一个**文本节点能走到 processNode，其余兄弟在每一轮都被这句丢掉 ——
      // 于是同一段话里「列表项翻好了、段落一直是英文」（2026-12-08 真机诊断
      // `degrade:many-children` + 用户截图「半翻」实证）。
      // 现在 visited 只负责「同一个块别重复序列化」，节点级该走还得走。
      if (!(visited && visited.has(blk))) {
        if (visited) visited.add(blk);
        const r = processBlock(blk);
        if (r !== 'nodelevel') return r;
      }
    }
    return processNode(node, raw, t, el0);
  }

  function walk(root) {
    if (!root) return 0;
    // 实时翻译总开关：关掉后不再扫描、不再发请求（已翻内容保留）。
    // 以前 domTranslate 只在启动时判断一次，设置页取消了也不生效。
    if (!configEnabled()) return 0;
    // 名字回填表：按 domCache 键数懒重建（译文一写就会变，8 秒一轮重建代价可忽略）
    if (nameFillKey !== cacheSize()) { nameFillKey = cacheSize(); rebuildNameFill(); }
    let walker;
    try { walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null); } catch (e) { return 0; }
    // 从上次被截断的位置接着扫：否则每轮都从头开始、又在同一处超时，
    // 页面靠后的文本永远扫不到（实测 3000 节点的页面里，末尾的条目一次都没被翻）。
    if (resumeNode && resumeNode.isConnected && root.contains(resumeNode)) {
      try { walker.currentNode = resumeNode; } catch (e) { /* ignore */ }
    }
    let n, replaced = 0, seen = 0, truncated = false;
    const visited = new Set();
    const clock = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    const t0 = clock();
    while ((n = walker.nextNode())) {
      if (handleTextNode(n, visited)) replaced++;
      if (++seen >= 8000) {
        // 8000 节点硬上限：和时间预算出口同一套收尾——置断点、置脏、记统计。
        // 以前这里是裸 break：不置 truncated/docDirty，循环末尾的
        // `if (!truncated) resumeNode = null` 还会把已有断点清掉 → 补扫被
        // docDirty 门控挡在门外，第 8000 条之后的文本一直留英文，
        // 直到用户切页/滚动等外部 DOM 变化才可能被处理。
        walkTruncated += 1;
        docDirty = true;
        truncated = true;
        try { resumeNode = walker.currentNode; } catch (e) { resumeNode = null; }
        break;
      }
      // 时间预算：大页面整树扫一遍可能上百毫秒，每 256 个节点查一次表，超预算就收手；
      // 记下断点并置脏，下一轮从这里接着扫，避免一次长任务把主线程（界面）卡住。
      if ((seen & 255) === 0 && clock() - t0 > WALK_BUDGET_MS) {
        walkTruncated += 1;
        docDirty = true;
        truncated = true;
        try { resumeNode = walker.currentNode; } catch (e) { resumeNode = null; }
        break;
      }
    }
    if (!truncated) resumeNode = null;
    // F-023-38：本轮撞到过「元素已被换掉」→ 等一拍再扫，接住新挂上的那一个。
    // 上限 3 轮：防止某个每帧重挂的组件把我们拖成永动机；一轮扫下来没再撞到 stale
    // 就把计数清零，让下一次弹窗仍享有完整配额。
    if (staleHits > 0) {
      if (staleRound < STALE_RETRY_MAX) {
        if (!staleTimer) {
          staleRound++;
          staleHits = 0;
          staleTimer = setTimeout(() => {
            staleTimer = null;
            try { walk(document.body); } catch (e) { /* ignore */ }
          }, STALE_RETRY_MS);
          if (staleTimer && typeof staleTimer.unref === 'function') staleTimer.unref();
          log('info', 'stale retry walk', { round: staleRound });
        }
      } else {
        staleHits = 0;
        log('info', 'stale retry giveup', { rounds: staleRound });
      }
    } else {
      staleRound = 0;
    }
    // F-023-40：扫描结束后重排一次（debounce），新入队的元素此刻才知道自己在不在屏幕里
    if (queue.size > 0) { try { schedulePriorityRefresh(); } catch (e) { /* ignore */ } }
    return replaced;
  }

  /** 属性（悬停提示 / 占位符 / 无障碍标签）*/
  function handleAttrs(root) {
    if (cfg && (cfg.translateAttrs === false || cfg.enabled === false || cfg.domTranslate === false)) return 0;
    let els;
    try { els = root.querySelectorAll(ATTRS.map((a) => `[${a}]`).join(',')); } catch (e) { return 0; }
    // querySelectorAll 只查子孙，root 自己的属性（列表行直接把 title 挂在根节点上）会漏
    const all = [];
    if (root.getAttribute && ATTRS.some((a) => root.getAttribute(a))) all.push(root);
    for (let i = 0; i < els.length && all.length < 1500; i++) all.push(els[i]);
    let count = 0;
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.closest && el.closest('[class*="author"],[class*="uploader"],[data-zh-skip]')) continue;
      if (isZhSkip(el)) continue;
      for (const attr of ATTRS) {
        const raw = el.getAttribute(attr);
        if (!raw) continue;
        const t = raw.trim();
        if (!t) continue;
        if (typeof isRestoredName === 'function' && (isRestoredName(t) || isRestoredName(fileStemOf(t)))) {
          noteSkip('attr', 'restored-name', t, el);
          continue;
        }
        // F-023-58：自产通知文案（标题/正文）同样会出现在 title / aria-label 上
        if (selfNoticeOf(t, el)) { noteSkip('attr', 'self-notice', t, el); continue; }
        if (t.length > MAX_LEN) { noteSkip('attr', 'toolong', t, el); continue; }
        // 名字分支：模组名只贴 cache.json 译文（D1），没有就不动、不送模型
        const zn = namePasteOf(t);
        if (zn) {
          if (coolIfPingPong(el, t, 'attr')) { el.setAttribute(attr, raw.replace(t, () => zn)); count++; }
          else noteSkip('attr', 'pingpong', t, el);
          continue;
        }
        // G5-c（0.24）：用户「保留英文」词表在属性路径上漏查 —— title / aria-label
        // 上挂着 keepSet 里的词照样被送翻。照抄块级 :2163 的归一口径（normText）。
        // typeof 守卫：audit-fix-test 的沙箱只注入部分依赖，未注入时跳过这道检查，
        // 真实模块里 keepSet 恒在，行为不受影响。
        if (typeof keepSet !== 'undefined' && (keepSet.has(t) || keepSet.has(normText(t)))) { noteSkip('attr', 'keep-en', t, el); continue; }
        const provenance = {};
        const hit = lookup(t, provenance);
        if (hit) {
          // 词库命中但被熔断：就地停手，绝不掉进下面的入队分支（审计 ④）——
          // 熔断语义是「这块别再动了」，再送模型白烧调用还破坏熔断账。
          if (coolIfPingPong(el, t, 'attr')) {
            const next = raw.replace(t, () => hit);
            if (provenance.fromCache) writeOwnedAttribute(el, attr, raw, next);
            else el.setAttribute(attr, next);
            count++;
          }
          else noteSkip('attr', 'pingpong', t, el);
        } else if (isTranslatable(t) && cache[t] === undefined && !queueMeta.has(t) && reviveIfVisible(t, el) && !nameKnown(t)) {
          queue.add(t);
          queueMeta.set(t, { ts: Date.now(), visible: inViewport(el) });
          live.queued = queue.size;
        }
        else if (isTranslatable(t) && cache[t] === undefined && nameKnown(t)) logNameMiss(t, el);
        // 下面是纯诊断分支（不改任何行为）：把「属性没翻成」的原因也留个痕，
        // 悬停提示/无障碍标签永远英文时才查得到是被哪道闸门挡的。
        else if (cache[t] !== undefined) noteSkip('attr', 'cache-same', t, el);
        else if (!isTranslatable(t, el)) noteSkip('attr', 'trans:' + (transWhy || 'unknown'), t, el);
        else noteSkip('attr', 'queued-or-cool', t, el);
      }
    }
    return count;
  }

  /** 回填：把所有「已翻好但还没贴到页面」的段落贴上去 */
  function applyPending() {
    if (pendingBySrc.size === 0) return 0;
    let n = 0;
    for (const [src, els] of Array.from(pendingBySrc)) {
      // F-023-35：这里的 cache[src] 是直读（不走 lookup），旧缓存里的英文名也要回填，
      // 否则「块级重建」这条路上贴出来的还是 `Luminous Blood Edge 为 EVE 默认剑刃…`。
      const zh = backfillNames(cache[src]);
      if (onlyBracketWidth(src, zh)) {
        pendingBySrc.delete(src);
        continue;
      }
      if (!zh) {
        if (failed[src]) {
          // 明确失败：清掉入队标记，下一轮重新判定（等 idleRevive 清掉失败计数后会再试）
          for (const el of Array.from(els)) {
            try { el.removeAttribute('data-zh-key'); } catch (e) { /* ignore */ }
            seenText.delete(el);
          }
          pendingBySrc.delete(src);
        }
        continue;
      }
      for (const el of Array.from(els)) {
        if (!el || !el.isConnected) { els.delete(el); continue; }
        if (el.getAttribute('data-zh-block') === '1') { els.delete(el); continue; }
        const cur = serialize(el);
        if (cur.src !== src || containsRestoredName(cur.slots)) {
          els.delete(el);
          try { el.removeAttribute('data-zh-key'); } catch (e) { /* ignore */ }
          continue;
        }
        if (applyUnit(el, stripShell(src, zh), cur.map, cur.slots, { key: src, kind: 'pending' }, true)) {
          n++;
        } else {
          // 回填失败（结构对不齐 / 不在 CONTENT_SEL 不允许重建）：
          // 必须撤掉「已处理」标记，否则 processBlock 开头那句
          // `data-zh-key==='1' && seenText===当前文本` 会永久短路，译文明明在缓存里也贴不上去。
          try { el.removeAttribute('data-zh-key'); } catch (e) { /* ignore */ }
          try { seenText.delete(el); } catch (e) { /* ignore */ }
        }
        els.delete(el);
      }
      if (els.size === 0) pendingBySrc.delete(src);
    }
    return n;
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; try { save && save(); } catch (e) { /* ignore */ } }, 1200);
  }

  function scheduleFlush(delay) {
    if (flushTimer || flushing || queue.size === 0) return;
    if (!configEnabled() || modelDown) return;
    flushTimer = setTimeout(flush, delay === undefined ? 250 : delay);
  }

  const labelOf = (s) => String(s).replace(/<[^>]+>/g, '').replace(/\{\{\d+\}\}/g, '…').replace(/\s+/g, ' ').trim();

  async function flush() {
    flushTimer = null;
    if (!canRequest() || flushing || queue.size === 0) return;
    if (modelDown) return;
    const scope = requestScope;

    const lanes = Math.max(1, Math.min(10, cfg.concurrency || 5));
    // 取样基准：决定「一次从队列取多少条待翻」（cap 在下面算），**不是实际送翻的每组条数**。
    // 实际每组上限由 translate-core.js 的 endpointProfileOf 唯一判据决定（F-019-22：
    // 本地 12 / 云端 24）；这里保持 12 只影响取样量，不覆盖档位、不另写第二份判据。
    // 本地 7B 一次输出十几条 JSON 很容易跑偏/被截断，故取样也不放大。
    const per = Math.max(1, Math.min(12, cfg.batchMaxItems || cfg.batchSize || 8));
    // 一次取多少条：够喂满并发车道就行。之前是 per*lanes*4（20×2×4=160 条），
    // 一页合集 200+ 条文本会整批塞进上下文，直接撞模型窗口
    const cap = Math.max(Math.min(per * lanes * 2, 48), 8);
    // 取样顺序 = 页面从上到下（F-022-58）。旧写法按源文长度升序取，
    // 长简介永远排在每批最后 —— 详见 compareQueueOrder 的注释与真机数据。
    // F-023-01（2026-12-09 审计）：取样前再挡一次「已经在缓存里」的条目。
    // 第一道闸（enqueue 查 cache）在请求在飞期间是失效的：这条还没写进 cache，
    // 重渲染照样把它塞进队列。noop 分支现在会清，但那是「本批」的；别的批次、
    // 或写 cache 后又被塞进来的残留，靠这里兜。顺手从队列删掉，别留僵尸 ——
    // 否则 queue 只增不减，面板的排队数会一路涨。
    const stale = [];
    // F-023-40：每批取样前重算一次可见性/焦点（1 秒节流），保证本批先喂当前屏幕
    try { refreshQueuePriority(false); } catch (e) { /* ignore */ }
    const sorted = Array.from(queue)
      .filter((t) => {
        if (cache[t] === undefined && !(isRestoredName && isRestoredName(t))) return true;
        stale.push(t);
        return false;
      })
      .sort((a, b) => compareQueueOrder(a, b, queueMeta));
    stale.forEach((t) => { queue.delete(t); queueMeta.delete(t); });
    const items = sorted.slice(0, Math.min(sorted.length, cap));
    items.forEach((t) => { queue.delete(t); queueMeta.delete(t); });
    live.queued = queue.size;
    live.lanes = lanes;

    const t0 = Date.now();
    // 真正的「正在翻译」由 core 在每组发出时回调，不再是整批 54 条一起挂 30 秒
    const inflightMap = new Map();
    const startedAt = new Map();
    const onGroup = (ev) => {
      if (!isCurrent(scope) || !ev || !Array.isArray(ev.idxs)) return;
      if (ev.type === 'start') {
        for (const i of ev.idxs) {
          const start = Date.now();
          startedAt.set(i, start);
          inflightMap.set(i, { text: labelOf(items[i]), start });
        }
      } else {
        for (const i of ev.idxs) inflightMap.delete(i);
      }
      live.inflight = Array.from(inflightMap.values());
      live.groups = inflightMap.size > 0 ? Math.ceil(inflightMap.size / Math.max(1, per)) : 0;
    };
    live.inflight = [];
    live.groups = 0;
    live.per = Math.ceil(items.length / per);

    let ok = 0, refused = 0, failedN = 0, noopN = 0;
    const failSamples = [];
    const recentAt = (i, res) => {
      if (!isCurrent(scope)) return;
      const okk = res && res !== items[i];
      // 单条耗时用这一组真正发出去的时间算，不再拿整批开始时间（面板上会显示成 30 秒）
      const ms = Date.now() - (startedAt.get(i) || t0);
      live.recent.unshift({ text: labelOf(items[i]), zh: okk ? labelOf(res) : '', ok: !!okk, ms });
      if (live.recent.length > 40) live.recent.length = 40;
    };

    flushing = true;
    try {
      if (items.length === 0) {
        applyPending();
        return;
      }
      const res = typeof translateConcurrently === 'function'
        ? await translateConcurrently(requestConfig(scope), cache, items, lanes, null, 'html', null, onGroup)
        : await translateBatch(requestConfig(scope), cache, items, 'html');
      if (!isCurrent(scope)) return;

      const now = Date.now();
      const echoSamples = [];
      const responseError = (res && res.__err) || '';
      items.forEach((t, i) => {
        if (isRestoredName && isRestoredName(t)) return;
        const rejected = !!(res && res._rejects && res._rejects.has(t));
        const result = rejected ? null : res && res[i];
        if (result && result !== t) {
          const zh = backfillNames(stripShell(t, result));
          // 译文里一个中文都没有 = 模型只改了大小写/标点，不是翻译。
          // 这种值进缓存后 enqueue 会认为「已翻」永不重送，界面就永久停在英文。
          if (!CJK.test(zh)) {
            const pv = failed[t];
            failed[t] = Math.min((pv && pv > 0 ? pv : 0) + 1, MAX_TRY + 1);
            lastFail.set(t, Date.now()); failedN++; failSamples.push(String(t).slice(0, 50));
            recentAt(i, null);
            return;
          }
          cache[t] = zh;
          delete failed[t]; lastFail.delete(t); reviveCount.delete(t); ok++;
          recentAt(i, zh);
          return;
        }
        recentAt(i, null);
        const isNoop = result === t && !!(res._noop && res._noop.has(t));
        if (result === t && (!responseError || isNoop)) {
          // 模型原样返回有两种：①真「这条没得翻」（专名、品牌名）②我们的格式校验拒收
          // （占位符丢了 / 伪标签不配对 / BBcode 坏了 / 长文漏译）。后者是输出不合规，
          // 值得重试；以前两类都按「照抄」处理，第二次就判 -1 永久封杀，用户看到「这段永远不翻」。
          // 用户 2026-12-08 22:34：「一直看到一个一个把 Steam 这个单词送去翻译」。
          // `<i1>Steam</i1>` 这类**模型已判定无需翻译**的串，以前既不算成功也不进缓存，
          // 只记成 refused 累加失败计数 —— 页面一重渲染就重新入队再送一次，日志里
          // 每 2 秒一条 `untranslatable` 就是这么刷出来的，白烧调用还不算完。
          // 正确做法：把「原文」写进缓存。enqueue 见 cache 命中直接 return，从此不再送。
          if (isNoop) {
            cache[t] = t;
            if (/^[A-Z]+$/.test(t) || (/^[A-Z][a-zA-Z]*$/.test(t) && opts.upperBrands?.has(t.toLowerCase()))) {
              const known = cache._noopTerms || (cache._noopTerms = []);
              if (!known.includes(t)) known.push(t);
            }
            // F-023-01（2026-12-09 审计）：写缓存之后必须把队列里的副本清掉。
            // 真机证据（v0.22.0 部署后）：
            //   15:49:33.312 noop learned {"n":1,"sample":["<i1>Steam</i1>"]}
            //   15:49:33.313 dom batch {"pending":1}
            //   15:49:35.007 noop learned {"n":1,"sample":["<i1>Steam</i1>"]}   ← 1.7 秒后同一条又来
            // 成因：enqueue 只查 cache；这条请求在飞（~1.7s）期间 React 重渲染，
            // 那时 cache 还没值，同一个 src 又被 queue.add 了一份。等 noop 返回写了
            // cache，队列里那份残留已经取不掉了 —— 下一轮 flush 照样取到它再送一次。
            queue.delete(t);
            queueMeta.delete(t);
            delete failed[t]; lastFail.delete(t); reviveCount.delete(t);
            noteHitList(t);   // 面板要能列出「哪些词被判无需翻译」（hits 由末尾按 noopN 统一加）
            noopN++;
            return;
          }
          const prev = failed[t];
          failed[t] = (reviveCount.get(t) > 0 || (prev && prev > 0)) ? UNTRANSLATABLE : 1;
          lastFail.set(t, Date.now()); refused++;
          if (echoSamples.length < 3) echoSamples.push(String(t).slice(0, 40));
          return;
        }
        // 请求/解析失败：是模型或网络的问题，不是内容的问题 → 退避重试，有上界
        const prev = failed[t];
        failed[t] = Math.min((prev && prev > 0 ? prev : 0) + 1, MAX_TRY + 1);
        lastFail.set(t, Date.now()); failedN++; failSamples.push(String(t).slice(0, 50));
      });
      live.queued = queue.size;
      live.ok += ok;
      live.fail += failedN;
      // noop（判定无需翻译）计入「命中」而不是「模型翻译」：结果就是原文，没有任何译文产出。
      // 用户在面板上要看的正是「哪些没进模型翻译」，这一类必须单独可见。
      live.hits += noopN;
      live.inflight = [];
      live.lastBatchAt = now;
      live.lastDoneAt = now;

      // 连续两轮 0 成功且失败 ≥10 → 模型大概关了/挂了：暂停重试，探活通过后全量复活
      if (ok === 0 && failedN >= 10) {
        downStreak++;
        if (downStreak >= 2 && !modelDown) {
          modelDown = true;
          live.modelDown = true;
          log('warn', 'model unreachable, retries paused until probe passes');
        }
      } else if (ok > 0) {
        downStreak = 0;
        if (modelDown) { modelDown = false; live.modelDown = false; log('info', 'model recovered'); }
      }
      if (saveFail && (refused > 0 || ok > 0 || failedN > 0)) saveFail(failed);
      if (failedN > 0 || refused > 0) {
        // 带上原因：refused=模型照抄原文；null=请求/解析失败（err 里是真实异常）
        logBatchWarn({
          ok, refused, echo: echoSamples, nullN: failedN, nullSample: failSamples.slice(0, 3),
          err: responseError,
        });
      }

      const perm = items.filter((t) => failed[t] > MAX_TRY);
      if (perm.length > 0) log('warn', 'permanent give-up', { n: perm.length, sample: perm.slice(0, 2).map((s) => String(s).slice(0, 40)) });
      const untr = items.filter((t) => failed[t] === UNTRANSLATABLE);
      if (untr.length > 0) log('info', 'untranslatable (kept as-is)', { n: untr.length, sample: untr.slice(0, 3).map((s) => String(s).slice(0, 40)) });

      // 用户 2026-12-08 23:11：「还是看到 Steam 在送翻，虽然好像是翻译失败」。
      // 真相：noop（无需翻译）那条在 recentAt 里被算成 `res !== items[i]` 不成立 → ok:false
      // → 面板画成红色 ✗，看起来跟失败一模一样。它不是失败，是"模型说这条不用翻"。
      // 这里按 noop 集合把对应记录改成灰字「无需翻译」，别再冒充失败。
      if (res && res._noop && res._noop.size) {
        for (const n of res._noop) {
          if (!items.includes(n) || cache[n] !== n) continue;
          const lab = labelOf(n);
          for (const it of live.recent) {
            if (it && it.text === lab && !it.noop) {
              it.noop = true; it.ok = true;
              // 把「为什么没翻」一起记下来，面板照实说（F-023-57）。
              it.why = noopWhyOf(n, keepSet && keepSet.has ? keepSet.has(n) : false);
              break;
            }
          }
        }
      }

      // 回填（块级）+ 节点级命中
      writing = true;
      let ap;
      try {
        ap = applyPending();
        if (ok > 0) { walk(document.body); handleAttrs(document.body); }
      } finally {
        endWrite();
      }
      if (ok > 0 || noopN > 0) scheduleSave();
      // noop 必须留痕且带样本：只报个 n 等于没报（用户问"哪几条被送去翻了"时查不出来）
      if (noopN > 0) {
        const noopSamples = (res && res._noop) ? Array.from(res._noop).slice(0, 5).map((s) => String(s).slice(0, 40)) : [];
        log('info', 'noop learned (no retry)', { n: noopN, sample: noopSamples });
      }
      if (ap > 0) log('info', 'unit applied', { n: ap });
      // 用户 2026-12-08 21:41：失败列表只有红叉，看不出是内容问题还是服务端打嗝。
      // 把本批真因挂到 live.lastErr（只存一句人话，由面板渲染时显示在失败区上方）。
      // B1：DOM 批量链以前截 160 字，而 401 的错误体上限 460、[A=kind] 五分类标记拼在末尾 ——
      // 标记必被截掉，面板 apiErrHint 读不到 → 五分类退化成通用「密钥没通过验证」。
      // 480 仍不够：满长 channel 的整串是 481 字、permission 是 484 字，右括号会被切掉。
      // 与 translateBatch 的 batchErr、translateConcurrently 的 lastErr 统一为 600：
      // 同一条链只留一个存储口径，标记必须完整送到诊断层。
      // 显示层已有 apiErrHint(...).slice(0,120)，这里不必再压短（存储层要留全标记）。
      live.lastErr = (failedN > 0 && responseError) ? String(responseError).slice(0, 600) : '';
      log('info', 'dom batch', { ok, refused, pending: queue.size, groups: live.per });
    } catch (e) {
      if (!isCurrent(scope)) return;
      log('warn', 'dom flush failed', String(e).slice(0, 140));
      live.lastErr = String((e && e.message) || e).slice(0, 600);
      live.inflight = [];
      // 整批抛错（模型挂了 / 网络断 / 参数错）时不能把条目丢掉，
      // 否则这批内容永远停在英文 —— 之前就是这里把条目吞了
      let lost = 0;
      for (const t of items) {
        if (cache[t] !== undefined) continue;
        const prev = failed[t];
        failed[t] = Math.min((prev && prev > 0 ? prev : 0) + 1, MAX_TRY + 1);
        lastFail.set(t, Date.now());
        lost++;
        // 这里绝不立刻重新入队。整批抛错是模型/网络的问题，立刻重发会变成
        // 150ms 一轮的忙循环（以前就是这样把调用打满的）。清掉处理标记，
        // 让 retrySweep 退避到点后由 2 秒重扫自然捡回来。
        const els = pendingBySrc.get(t);
        if (els) {
          for (const el of Array.from(els)) {
            try { el.removeAttribute('data-zh-key'); } catch (err) { /* ignore */ }
            seenText.delete(el);
          }
          if (failed[t] > MAX_TRY) pendingBySrc.delete(t);
        }
      }
      live.fail += lost;
      if (saveFail) saveFail(failed);
      downStreak++;
      if (downStreak >= 2 && !modelDown) {
        modelDown = true;
        live.modelDown = true;
        log('warn', 'model unreachable (batch threw), retries paused until probe passes');
      }
    } finally {
      if (scope === requestScope) {
        flushing = false;
        live.inflight = [];
        live.groups = 0;
        if (queue.size > 0) scheduleFlush(150);
      }
    }
  }

  function syncConfig(force) {
    const enabled = configEnabled();
    if (!force && enabled === domEnabled) return enabled;
    const oldScope = requestScope;
    domEnabled = enabled;
    requestScope = new AbortController();
    oldScope.abort();
    discardedWork += queue.size + live.inflight.length + harvestPool.size + (probing ? 1 : 0);
    clearTimeout(flushTimer); flushTimer = null;
    clearTimeout(harvestTimer); harvestTimer = null;
    clearTimeout(prioTimer); prioTimer = null;
    clearTimeout(staleTimer); staleTimer = null;
    clearTimeout(afterWriteTimer); afterWriteTimer = null;
    for (const key of harvestPool) harvestTried.delete(key);
    harvestPool.clear();
    queue.clear();
    queueMeta.clear();
    for (const els of pendingBySrc.values()) {
      for (const el of els) {
        try { el.removeAttribute('data-zh-key'); } catch (e) { /* ignore */ }
        seenText.delete(el);
      }
    }
    pendingBySrc.clear();
    sweepPass.clear();
    flushing = false;
    probing = false;
    modelDown = false;
    downStreak = 0;
    live.modelDown = false;
    live.queued = 0;
    live.inflight = [];
    live.groups = 0;
    live.lastErr = '';
    resumeNode = null;
    staleHits = 0;
    staleRound = 0;
    docDirty = true;
    const now = Date.now();
    if (now - discardLogAt >= 5000) {
      log('info', 'dom request scope reset', { enabled, discarded: discardedWork });
      discardLogAt = now;
      discardedWork = 0;
    }
    return enabled;
  }

  if (saveCollect) {
    collectTimer = setInterval(() => {
      if (cfg.collectMode && collected.size > 0) {
        try { saveCollect(Array.from(collected)); } catch (e) { /* ignore */ }
      }
    }, 4000);
    if (collectTimer && collectTimer.unref) collectTimer.unref();
  }

  // ── 观察器：回调里同步替换，赶在绘制之前 ──
  /** 结束写入：如果这期间有 DOM 变更被丢掉，立刻补扫（不等 2 秒节拍） */
  function endWrite() {
    writing = false;
    if (!pendingAfterWrite) return;
    pendingAfterWrite = false;
    // 补扫退避：写完立刻补扫本是为了救「React 同步重渲染丢掉的 mutation」，但只要页面
    // 上存在一个「写完就被还原」的拉锯点，这条路径就会自持 —— 每 120ms 一次全树重扫，
    // 实测能把 renderer 一个核吃满（Vortex 2.9.0 更新下载时就是这样，界面完全卡死）。
    // 连续补扫越多间隔越长（最多退到 8 秒一次），安静 6 秒后计数清零恢复正常响应。
    const now = Date.now();
    if (now - lastBurstAt > 6000) burst = 0;
    lastBurstAt = now;
    burst += 1;
    if (burst === BURST_ALERT) {
      log('warn', 'rescan burst high', { burst, gap: BURST_GAPS[BURST_GAPS.length - 1] });
    }
    const gap = BURST_GAPS[Math.min(burst - 1, BURST_GAPS.length - 1)];
    if (afterWriteTimer) clearTimeout(afterWriteTimer);
    afterWriteTimer = setTimeout(() => {
      afterWriteTimer = null;
      if (writing || flushing) return;
      try { walk(document.body); } catch (e) { /* ignore */ }
    }, gap);
  }

  ownershipObserver = new MutationObserver(invalidateOwnedWrites);
  ownershipObserver.observe(document.body, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS,
  });
  const mo = new MutationObserver((muts) => {
    if (writing) { pendingAfterWrite = true; docDirty = true; return; }
    // 实时翻译总开关的直调路径闸门：walk() 第 971 行有这道判断，但观察器这条不过，
    // 于是「启动时开着、后来在设置页关掉」之后，已存在文本节点的 characterData 改动、
    // 以及给新元素设 textContent（React 最常见的更新模式）产生的新文本节点，
    // 仍会被词库翻译 —— 开关名不副实。这里补上同一道闸门，顺带拦 cfg.enabled。
    if (!syncConfig()) return;
    docDirty = true;
    let dirty = 0;
    for (const m of muts) {
      if (m.type === 'characterData') {
        if (m.target && m.target.nodeType === 3) {
          const el = m.target.parentElement;
          if (el && el.getAttribute && el.getAttribute('data-zh-block') === '1' && CJK.test(m.target.nodeValue || '')) continue;
          if (handleTextNode(m.target, null)) dirty++;
        }
      } else if (m.type === 'attributes') {
        // P1-4：页面静止时改 title/alt/aria-label 也要能翻（Vortex 实测有这类动态属性）。
        // 自激由 writing 标志挡：handleAttrs 写属性期间本回调直接不进（L1502）。
        if (m.target && m.target.nodeType === 1) {
          if (SKIP_TAGS.has(m.target.tagName)) continue;
          if (handleAttrs(m.target)) dirty++;
        }
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType === 3) { if (handleTextNode(node, null)) dirty++; }
          else if (node.nodeType === 1) {
            if (SKIP_TAGS.has(node.tagName)) continue;
            dirty += walk(node);
            dirty += handleAttrs(node);
          }
        }
      }
    }
    if (dirty > 0) scheduleSave();
    scheduleFlush(dirty > 0 ? 200 : 150);
  });
  mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });

  // F-023-40 插队系统：滚动/改变窗口大小後重排队列优先级（debounce 在 schedulePriorityRefresh 内）。
  // capture:true 才能收到内部滚动容器（Vortex 的列表是自绘滚动区，scroll 不冒泡到 window）。
  try {
    window.addEventListener('scroll', schedulePriorityRefresh, { passive: true, capture: true });
    window.addEventListener('resize', schedulePriorityRefresh, { passive: true });
  } catch (e) { /* 环境不支持就退回「只在取样前重算」 */ }

  // 启动时立刻同步扫一遍（不等定时器，避免首屏闪英文）
  writing = true;
  try {
    walk(document.body);
    handleAttrs(document.body);
  } finally {
    endWrite();
  }
  scheduleFlush(250);

  // 周期性全页重扫：兜住虚拟滚动（列表复用 DOM 只改文字不一定触发 childList）与新的缓存命中
  const rescan = setInterval(() => {
    if (!syncConfig() || writing || flushing) return;
    if (queue.size > 0) scheduleFlush(200);
    scheduleHarvest();
    live.pingPong = pingPong;         // 面板可看：被拉锯熔断的节点数 / 当前补扫档位 / 扫描被截断次数
    live.burst = burst;
    live.walkTruncated = walkTruncated;
    // 续扫断点：页面没变、也没有被截断的续扫，才真的歇。
    // 只有 docDirty 一个条件时，截断的那轮会把 resumeNode 留着但门控不让进，
    // 第 8000 条之后的文本要等外部 DOM 变化才被处理（0.16.3 续 10 实录）。
    if (!docDirty && !resumeNode) return;
    docDirty = false;
    try {
      const n = walk(document.body) + handleAttrs(document.body) + applyPending();
      if (n > 0) scheduleSave();
      if (queue.size > 0) scheduleFlush(200);
    } catch (e) { /* ignore */ }
  }, 2000);
  if (rescan && rescan.unref) rescan.unref();

  // 唯一的自动重试入口。以前这里是三个定时器（10 秒 / 10 分钟 / 20 分钟各复活一档），
  // 加上「可见即复活」，实际效果是「永远在重试」——必失败的条目每 10 秒烧一次调用。
  // 现在只有一条规则：可重试失败按 BACKOFF 退避，最多 MAX_TRY 次；不可译(-1) 永不自动重试。
  const retrySweep = setInterval(() => {
    if (!syncConfig()) return;
    if (modelDown || flushing || queue.size > 0) return;
    const now = Date.now();
    const ready = [];
    for (const k of Object.keys(failed)) {
      if (k === '_ver') continue;
      const n = failed[k];
      if (!(n > 0) || n > MAX_TRY) continue;        // -1 不可译 / 已放弃：不动
      if (now - (lastFail.get(k) || 0) < BACKOFF[n - 1]) continue;
      if ((reviveCount.get(k) || 0) >= MAX_VISIBLE_REVIVE) continue;
      ready.push(k);
    }
    if (ready.length === 0) return;
    const batch = ready.slice(0, 40);
    // 发「放行票」而不是删计数：计数留着才能累加到 MAX_TRY+1 永久放弃；
    // 票据入队时核销，没入队（页面静止/docDirty 无变化）就留着等下一轮。
    batch.forEach((k) => sweepPass.add(k));
    if (saveFail) saveFail(failed);
    // 光删计数没用：这些条目要重新被「发现」才会入队。rescan 现在有 docDirty 门控，
    // 页面静止（弹窗开着、列表不动）时不会自己跑，所以这里必须主动置脏。
    docDirty = true;
    log('info', 'retry sweep', { n: batch.length, waiting: ready.length - batch.length });
  }, 15000);
  if (retrySweep && retrySweep.unref) retrySweep.unref();

  // 探活：挂机期间每 2 分钟发一条短文本。恢复后只复活「暂态失败」（1..MAX_TRY），
  // 不动不可译(-1) 和已放弃的 —— 以前这里整表清空，等于把刚判死的又全都放回去。
  const probe = setInterval(async () => {
    if (!canRequest() || !modelDown || probing || typeof translateBatch !== 'function') return;
    const sample = 'Download missing mods';
    const scope = requestScope;
    probing = true;
    try {
      const r = await translateBatch(requestConfig(scope), {}, [sample], 'html');
      if (!isCurrent(scope)) return;
      if (r && r[0] && !(r._rejects && r._rejects.has(sample)) && CJK.test(String(r[0]))) {
        modelDown = false;
        live.modelDown = false;
        downStreak = 0;
        let revived = 0;
        for (const k of Object.keys(failed)) {
          if (k === '_ver') continue;
          if (failed[k] > 0 && failed[k] <= MAX_TRY) { delete failed[k]; revived++; }
        }
        if (saveFail) saveFail(failed);
        docDirty = true;
        scheduleFlush(120);
        log('info', 'model probe passed', { revived });
      }
    } catch (e) { /* 下轮再试 */ }
    finally { if (scope === requestScope) probing = false; }
  }, 120000);
  if (probe && probe.unref) probe.unref();

  /**
   * 手动最高优先级（0.16.5 补）：用户点「立即翻译 / 全部重翻 / 右键重翻 / 清缓存重翻」时，
   * 立刻解除「模型挂机暂停」并放行此前的失败记账，不等 2 分钟一次的探活。
   * 以前的坑（用户实测）：模型先关后开、按钮也点了，界面文本仍冻着最长 120 秒，
   * 面板上只有「排队 N」不掉 —— 看起来就是卡死。手动动作必须能把这层叫醒。
   * 放行范围：failed > 0（暂态失败 + 已放弃）全部清零；-1（不可译）保留，那是内容判定。
   */
  /**
   * 清空浏览页缓存前的「还原」：把 DOM 上已经写成译文的文本/属性改回英文原文。
   *
   * 为什么必须做（2026-12-09 实测）：清空 domCache 只删了 JSON 里的映射，DOM 节点上的
   * 中文还在。重扫时 isTranslatable 先跑 looksChinese()，中文一律判 has-cjk 直接跳过 ——
   * 这些条目**永远不会再送翻**。结果就是用户点了「清空」，屏幕上那条错的还是错的，
   * 以为按钮没生效。（实测：Luminous 血迹之刃 → looksChinese 返回 true）
   *
    * 每条记录属于实际写过的节点或属性。所有权在宿主重写或移除时失效，还原前也检查完整现值。
   */
  function revertByMap() {
    syncConfig(true);
    drainOwnedWrites();
    let n = 0;
    writing = true;
    try {
      for (const el of document.body.querySelectorAll('[data-zh-block="1"]')) {
        const record = ownedBlocks.get(el);
        if (!record) continue;
        ownedBlocks.delete(el);
        if (record.parent !== el.parentNode || record.after !== el.innerHTML) continue;
        try {
          el.replaceChildren(...record.before);
          clearBlockMark(el);
          n++;
        } catch (e) { /* ignore */ }
      }
      let walker = null;
      try { walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null); } catch (e) { walker = null; }
      if (walker) {
        let nd;
        while ((nd = walker.nextNode())) {
          const record = ownedText.get(nd);
          if (!record) continue;
          ownedText.delete(nd);
          if (record.parent !== nd.parentNode || record.after !== nd.nodeValue) continue;
          try {
            nd.nodeValue = record.before;
            if (record.block) clearBlockMark(record.block);
            n++;
          } catch (e) { /* ignore */ }
        }
      }
      let els = [];
      try { els = document.body.querySelectorAll(ATTRS.map((a) => '[' + a + ']').join(',')); } catch (e) { els = []; }
      for (const el of [document.body, ...els]) {
        const attrs = ownedAttrs.get(el);
        if (!attrs) continue;
        ownedAttrs.delete(el);
        for (const [attr, record] of attrs) {
          if (record.parent !== el.parentNode || record.after !== el.getAttribute(attr)) continue;
          try { el.setAttribute(attr, record.before); n++; } catch (e) { /* ignore */ }
        }
      }
    } finally {
      endWrite();
      docDirty = true;
    }
    if (n > 0 || invalidatedWrites > 0) {
      log('info', 'cached DOM reverted', { restored: n, invalidated: invalidatedWrites });
      invalidatedWrites = 0;
    }
    return n;
  }

  function clearBlockMark(el) {
    el.removeAttribute('data-zh-block');
    el.removeAttribute('data-zh-key');
    seenText.delete(el);
  }

  function kick(reason) {
    if (!syncConfig()) return 0;
    let revived = 0;
    if (modelDown) {
      modelDown = false;
      live.modelDown = false;
      downStreak = 0;
      log('info', 'manual kick: model down cleared', { reason: String(reason || '') });
    }
    for (const k of Object.keys(failed)) {
      if (k === '_ver') continue;
      if (failed[k] > 0) { delete failed[k]; revived++; }
    }
    if (revived > 0) {
      if (saveFail) saveFail(failed);
      log('info', 'manual kick: failures revived', { n: revived, reason: String(reason || '') });
    }
    docDirty = true;
    if (queue.size > 0) scheduleFlush(120);
    return revived;
  }

  log('info', 'dom translator started', { dict: Object.keys(lex).length, cache: Object.keys(cache).length, mode: 'block' });
  return { kick, revertByMap, syncConfig };
}

// fileStemOf 导出：index.js 的 fileBaseName 已改为调它（同一判据只允许一份实现）。
module.exports = { startDomTranslator, RETRY_MAX, fileStemOf, NONLATIN_SCRIPT, looksChinese, hasLetters };
