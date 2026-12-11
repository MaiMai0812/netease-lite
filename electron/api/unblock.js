'use strict';
/**
 * 会员曲目换源（1.2.0，1.2.4 起改为多源）。
 *
 * ── 这个模块解决的问题 ────────────────────────────────────────────────
 * 网易官方接口对 `fee=1`（会员专享）曲目，匿名会话一律回 `code=-110`，
 * 带上 `os=pc` cookie 也只给 45 秒试听片段。这不是客户端能做手脚的地方：
 * 直链签名由服务端下发，客户端拿不到就没有。实测见 `_rev-baseapk/probe-netease2.cjs`。
 *
 * ── 所以「解锁 VIP」实际是怎么做的 ─────────────────────────────────────
 * 逆向的那个 APK（杜比大喇叭 4.0.5，Xposed 模块）并没有破网易的加密。它做的是：
 *
 *   1. 在 `/api/song/enhance/player/url` 附近挂钩子，发现 `code!==200`
 *      或 `freeTrialInfo` 存在（= 拿不到整首），就去「别的音源」按
 *      「歌名 + 歌手」搜同一首歌，拿到那条音源的直链；
 *   2. 把直链塞回网易那条响应的 `data[0].url` / `br` / `size` / `md5`，
 *      并把 `code` 改成 200、`freeTrialInfo` 清空；
 *   3. 播放器以为自己拿到了网易的直链，其实放的是别家的音频。
 *   附带还会把 `fee` 置 0、`payed` 置 1、`st/sp/subp` 改成可播，
 *   好让界面上那些「VIP」角标消失（`hook.js:445-499` 的 inject）。
 *
 * 也就是说：**这是换源，不是解密**。歌还是那首歌，但音频字节来自第三方。
 *
 * ── 为什么改成多源（1.2.4）─────────────────────────────────────────────
 * 1.2.0～1.2.3 只有一条源（`music-api.gdstudio.xyz`）。2026-12-10 实测这条源
 * 整体挂掉：站点根 `https://music.gdstudio.xyz/` 还是 200，但 API 子域对任何
 * 请求都回 **HTTP 521**（Cloudflare「Web server is down」，响应体是
 * `error code: 521` 纯文本）。`querySource()` 在 2xx 校验处静默返回 null，
 * `findReplacement()` 返回 null，`_maybeUnblock` 原样退回网易的 `fee:1` 空
 * URL 结果 —— 用户看到的就是「点了会员曲还是提示需要会员或付费」，而设置里
 * 那个开关明明是开的。安卓端 `api/Unblock.kt` 是同一份逻辑、同一个域名，
 * 所以两端同时坏。
 *
 * 现在的做法是**列表 + 逐条降级**，任何一条挂了自动换下一条：
 *
 *   ① gdstudio（原始 pyncmd 源）—— 按 songId 直接换，能给无损 FLAC。
 *      目前 521，保留在列表里是因为公益接口常会自己恢复；恢复后它仍是最好
 *      的那条（不需要搜歌名比对，天然避开放错歌）。
 *   ②③ Meting 兼容接口（injiahow / qijieya）—— 也是按网易 songId 换，
 *      `type=url` 直接 302 到网易 CDN 的 mp3 直链。同样不需要搜歌名，
 *      不存在「匹配到翻唱」的风险。
 *
 * ── 诚实说明 ──────────────────────────────────────────────────────────
 * 这几条都是第三方公益接口，随时可能挂或改协议。所以整条链路是
 * **尽力而为**：拿不到就原样返回网易的失败结果，绝不编一个 url 出来。
 * 打开开关不会让「本来能放的歌」变差，只会让「本来放不了的歌」多几次机会。
 */

const https = require('node:https');
const { URL } = require('node:url');

/**
 * 内置音源。每个源只描述「怎么拼地址」和「怎么读响应」，不再写死成不可变的常量 ——
 * 用户可以在 设置 →「歌曲源」里启用/停用、调整顺序、添加自己的渠道（1.2.5）。
 *
 *   `kind: 'json'`  —— 回一段 JSON，`url` 字段是直链（gdstudio）
 *   `kind: 'meting'` —— Meting 兼容接口，`type=url` 回 302，`Location` 就是直链；
 *                      有些部署会直接回 200 + JSON/纯文本 url，同样兼容
 *
 * 自定义源统一用**地址模板**：`{id}` 换成歌曲 id，`{br}` 换成码率（可选）。
 * 这样用户加的 Meting / JSON 接口都走同一套逻辑，不需要改代码。
 */
const BUILTIN_SOURCES = [
  {
    id: 'gdstudio',
    name: 'GD Studio',
    kind: 'json',
    builtin: true,
    url: 'https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id={id}&br={br}',
  },
  {
    id: 'injiahow',
    name: 'Injahow（Meting）',
    kind: 'meting',
    builtin: true,
    url: 'https://api.injahow.cn/meting/?server=netease&type=url&id={id}',
  },
  {
    id: 'qijieya',
    name: 'Qijieya（Meting）',
    kind: 'meting',
    builtin: true,
    url: 'https://api.qijieya.cn/meting/?server=netease&type=url&id={id}',
  },
];

const SOURCE_KINDS = new Set(['json', 'meting']);

/** 内置源的默认形态（全部启用）。设置页首次打开时也用它。 */
function builtinDefaults() {
  return BUILTIN_SOURCES.map((s) => ({ ...s, enabled: true }));
}

/** 当前生效的源列表（含被用户停用的，顺序即尝试顺序）。 */
let activeSources = builtinDefaults();

function normalizeSource(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const url = String(raw.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const id = String(raw.id || `custom-${i}`).trim() || `custom-${i}`;
  return {
    id,
    name: String(raw.name || raw.id || `源 ${i + 1}`).trim().slice(0, 40) || `源 ${i + 1}`,
    kind: SOURCE_KINDS.has(raw.kind) ? raw.kind : 'meting',
    url,
    enabled: raw.enabled !== false,
    builtin: !!raw.builtin,
  };
}

/**
 * 覆盖当前源列表（主进程从 config.settings.songSources 读出来交给这里）。
 * 传空 / 非法时回落到内置三源 —— 用户把源全删光不该等于把功能弄坏。
 */
function setSources(list) {
  if (!Array.isArray(list) || !list.length) {
    activeSources = builtinDefaults();
    return activeSources;
  }
  const out = [];
  const seen = new Set();
  list.forEach((raw, i) => {
    const s = normalizeSource(raw, i);
    if (!s || seen.has(s.id)) return;
    seen.add(s.id);
    out.push(s);
  });
  activeSources = out.length ? out : builtinDefaults();
  return activeSources;
}

/** 给设置页 / 诊断用的一份拷贝。 */
function getSources() {
  return activeSources.map((s) => ({ ...s }));
}

/** 本次真正要试的源（停用的跳过）。 */
function enabledSources() {
  return activeSources.filter((s) => s.enabled !== false);
}

/** 把 `{id}` / `{br}` 填进地址模板。 */
function buildUrl(source, songId, br) {
  return String(source.url)
    .replace(/\{id\}/g, encodeURIComponent(String(songId)))
    .replace(/\{br\}/g, encodeURIComponent(String(br)));
}

/**
 * 每个音质档位依次尝试的换源码率，数字是接口自己的 `br` 单位（kbps）。
 *
 * 只有 gdstudio 认这个参数；Meting 那两条不看 `br`，它们由服务端决定给什么
 * 码率，所以对它们来说这份列表只是「试几次」—— 实际第一次就会返回结果，
 * 拿到的容器与码率仍以 `probeSource()` 实测为准。
 */
const BR_FOR_QUALITY = {
  standard: ['320', '128'],
  higher: ['320', '128'],
  exhigh: ['320', '128'],
  lossless: ['999', '320'],
};

const DEFAULT_TIMEOUT = 12000;

/**
 * 「这个体积一看就是整首」的门槛（字节）。
 *
 * 为什么要这条：不同源对同一首 `fee=1` 曲目给的**完整度不一样**。2026-12-10
 * 实测同一首（id 2074462291，约 3 分 40 秒）：
 *
 *   api.qijieya.cn → Content-Range: bytes 0-8191/9565040  （9.5 MB，整首）
 *   api.injahow.cn → Content-Range: bytes 0-8191/481115   （481 KB，只有 30 秒）
 *
 * 481 KB 那条就是**试听片段**。谁先回就先信谁的话，用户会听到 30 秒然后
 * 以为软件坏了 —— 这比「换源失败」糟得多（`download.js` 里对
 * `freeTrialInfo` 的判断也是同一个理由：把试听存成整首比直接失败更糟）。
 *
 * 所以策略是：**同一档位把所有源都问一遍，取体积最大的那条**；只有大到
 * 明显不可能是片段时才提前收工，省掉剩下的探测。
 */
const FULL_ENOUGH_BYTES = 4 * 1024 * 1024;

/** 一条直链至少要有这么大才考虑采用（低于这条线基本是片段或被截断）。 */
const MIN_ACCEPT_BYTES = 1.2 * 1024 * 1024;

/** 源之间体积差超过这个倍数，就认定大的是整首、小的是片段。 */
const SIZE_RATIO = 1.2;

/**
 * 极简 GET：把 JSON 或文本读回来，带超时与重定向上限。
 *
 * 不用全局 `fetch` 的原因：Electron 主进程里的 `fetch` 走 net 模块，
 * 对这批第三方纯 http 地址会莫名 `ERR_BLOCKED_BY_CLIENT`（download.js
 * 里已经踩过同一个坑，见那边第 698 行的注释）。node:https 没这个问题。
 *
 * `follow` 为 false 时不跟随重定向，直接把 3xx 与 `location` 交回调用方 ——
 * Meting 那两条源就是靠这个拿直链的（跟随反而会把整首音频下载下来）。
 */
function getText(url, { timeout = DEFAULT_TIMEOUT, redirect = 3, follow = true, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      done(reject, e);
      return;
    }
    const mod = u.protocol === 'https:' ? https : require('node:http');
    req = mod.get(url, {
      headers: {
        'user-agent': 'netease-lite/1.2.4 (+https://github.com/MaiMai0812/netease-lite)',
        accept: 'application/json, audio/*;q=0.8, */*;q=0.5',
        ...headers,
      },
      timeout,
    }, (res) => {
      const redirected = [301, 302, 303, 307, 308].includes(res.statusCode);
      if (redirected && res.headers.location) {
        if (!follow) {
          // 只要 Location，不读 body：Meting 的 302 后面就是几 MB 的音频，
          // 读完再丢掉等于白跑一趟流量。
          res.resume();
          done(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        if (redirect > 0) {
          res.resume();
          getText(new URL(res.headers.location, url).href, { timeout, redirect: redirect - 1, follow, headers })
            .then((v) => done(resolve, v), (e) => done(reject, e));
          return;
        }
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done(resolve, {
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
      res.on('error', (e) => done(reject, e));
    });
    req.on('error', (e) => done(reject, e));
    req.on('timeout', () => { req.destroy(new Error('换源请求超时')); });
  });
}

/**
 * 从一段响应里抠出一个 http(s) 直链，抠不到返回 ''。
 *
 * Meting 兼容接口的返回形态不止一种（实测三种都见过）：
 *   · 302 + `Location:`  → 最标准，直链在头里
 *   · 200 + JSON `[{ "url": "..." }]`
 *   · 200 + 纯文本 url
 * 所以这里按「头 → JSON → 纯文本」的顺序逐个试，任何一种命中都算。
 */
function pickUrl(res) {
  const loc = res && res.headers ? res.headers.location : '';
  if (typeof loc === 'string' && /^https?:\/\//i.test(loc)) return loc;

  const text = res && res.body ? res.body.toString('utf8').trim() : '';
  if (!text) return '';

  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const j = JSON.parse(text);
      const first = Array.isArray(j) ? j[0] : j;
      const u = first && (first.url || first.data && first.data.url);
      if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
    } catch { /* 不是 JSON，往下按纯文本试 */ }
  }
  // 纯文本：整段就是一个 url（Meting 有些实现在失败时会回 HTML，别把它当直链）
  if (/^https?:\/\/\S+$/i.test(text) && text.length < 2048) return text;
  return '';
}

/**
 * 问一条源要直链。
 *
 * 返回 `{ url, br, size }` 或 `null`。任何异常都吞成 `null` —— 换源是可选
 * 增强，它挂了不能让播放主链路跟着抛。
 *
 * @param {object} source 源列表里的一条（见 [getSources]）
 * @param {number|string} songId
 * @param {string} wantBr gdstudio 的码率参数；Meting 忽略它
 */
async function querySource(source, songId, wantBr) {
  let res;
  try {
    res = await getText(buildUrl(source, songId, wantBr), {
      // Meting 的 302 后面是音频本体，绝不能跟随
      follow: source.kind !== 'meting',
      redirect: source.kind === 'meting' ? 0 : 3,
    });
  } catch {
    return null;
  }

  // gdstudio 用 521/502 表示「后端挂了」；Meting 那两条用 5xx 表示同类问题。
  // 只要不是 2xx/3xx 就直接判这条源没戏，交给下一条。
  if (res.status < 200 || res.status > 399) return null;

  const url = pickUrl(res);
  if (!url) return null;

  // gdstudio 会带 `br`；Meting 不带，先记 0，最后由 probeSource() 实测兜底。
  let br = 0;
  let size = 0;
  const text = res.body ? res.body.toString('utf8').trim() : '';
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      br = Number(j.br) || 0;
      size = Number(j.size) || 0;
    } catch { /* 保持 0 */ }
  }

  return { url, br, size };
}

/**
 * 探一下直链是不是真的能下、是不是整首。
 *
 * 为什么要探：换源接口给的 url 是重定向到网易 CDN 的。CDN 对**这片区域**
 * 可能回 403，也可能只回一段。只看接口的 `size` 字段会骗人（那是它记账的数字）。
 * 所以拿 Range 要前 8 KB，用 `Content-Range` 里的总长核对。
 *
 * 不探的代价：把一个打不开的 url 交回播放器，用户看到的报错是
 * 「播放失败」，而不是「换源没换成」—— 排查时会往错的方向找。
 *
 * @param {{url:string, br:number, size:number}} song
 * @param {string} [fallbackType] 想看什么容器（`flac` / `mp3`），仅用于优先级
 */
async function probeSource(song, fallbackType) {
  let res;
  try {
    res = await getText(song.url, {
      timeout: DEFAULT_TIMEOUT,
      // 直链不需要跟随重定向：真跟随就等于把整首下载一遍
      follow: false,
      redirect: 0,
      headers: { range: 'bytes=0-8191', 'accept-encoding': 'identity' },
    });
  } catch {
    return null;
  }
  if (res.status !== 200 && res.status !== 206) return null;

  const range = String(res.headers['content-range'] || '');
  const total = Number(range.split('/').pop()) || Number(res.headers['content-length']) || 0;
  // 服务器不认 Range、把整首吐回来时 content-length 就是全曲长度，也能用。
  const size = total || song.size || 0;
  if (size <= 0) return null;

  const magic = res.body.slice(0, 4);
  const isFlac = magic.toString('latin1') === 'fLaC';
  const isMp3 = res.body.slice(0, 3).toString('latin1') === 'ID3'
    || (res.body[0] === 0xff && (res.body[1] & 0xe0) === 0xe0);

  // 只认得出容器才敢替换：认不出的字节塞给播放器多半是噪音
  if (!isFlac && !isMp3) return null;

  const type = isFlac ? 'flac' : 'mp3';
  // 码率：接口给了就用，没给就按体积/时长估不了（这里没有时长），
  // 折 320k / 无损各自一个代表值，只影响下载时写进 ID3 的 COMM。
  const br = song.br > 0 ? song.br : (type === 'flac' ? 999 : 320);

  return {
    url: song.url,
    br,
    size,
    // 播放器按这个判断要不要给下载用 .flac 后缀
    type,
    // 调用方想要的容器与实际拿到的不同时记一笔，界面可以说清楚
    downgraded: !!fallbackType && fallbackType !== type,
  };
}

/**
 * 对外主入口：给一首拿不到整首的歌找替代直链。
 *
 * 调用方（endpoints.js 的 songUrl / songUrlV1）传进来的是**已经失败**的
 * 网易结果，这里只负责「再试一次别的路」。返回 `null` = 没能换源。
 *
 * 顺序是「档位优先、源次之」：先拿最高档把每条源都问一遍，再降一档重来。
 * 这样能尽量给出无损而不是一上来就 320k。
 *
 * @param {number|string} songId
 * @param {string} quality standard|higher|exhigh|lossless
 * @returns {Promise<null|{url:string,br:number,size:number,type:string|null,source:string}>}
 */
async function findReplacement(songId, quality = 'exhigh') {
  const order = BR_FOR_QUALITY[quality] || BR_FOR_QUALITY.exhigh;
  const wantType = quality === 'lossless' ? 'flac' : null;
  for (const br of order) {
    // 这一档把所有源都问一遍，最后挑体积最大的那条。
    //
    // 不能「谁先回用谁」：实测同一次查询里 injiahow 会先回一份 481 KB 的
    // 30 秒片段，而 qijieya 给的是 9.5 MB 的整首（见上面 FULL_ENOUGH_BYTES
    // 的注释）。先回不代表更完整。
    const probed = [];
    for (const source of enabledSources()) {
      const got = await querySource(source, songId, br);
      if (!got) continue;
      const p = await probeSource(got, wantType);
      if (!p) continue;
      probed.push({ ...p, source: source.id });
      // 已经拿到一个明显是整首的体积，就没必要再问剩下的源了 —— 每条源
      // 都要多花一次网络往返，播放是等着的。
      if (p.size >= FULL_ENOUGH_BYTES) break;
    }
    if (!probed.length) continue;

    // 体积最大的那条。次要判据是容器（要无损时优先 flac，其余 mp3 更稳）。
    probed.sort((a, b) => {
      const ratio = b.size / Math.max(a.size, 1);
      if (ratio > SIZE_RATIO || 1 / ratio > SIZE_RATIO) return b.size - a.size;
      if (wantType) {
        if (a.type === wantType && b.type !== wantType) return -1;
        if (b.type === wantType && a.type !== wantType) return 1;
      }
      return b.size - a.size;
    });

    const best = probed[0];
    // 连最大那条都小得可疑：宁可报「没换成」，也不要给用户放一段 30 秒的
    // 试听却让他以为下好了整首。下一档还会再试一次（低码率体积更小，
    // 所以这里只在「高码率也算不出整首」时才真正落到失败）。
    if (best.size < MIN_ACCEPT_BYTES && br === order[order.length - 1]) return null;
    if (best.size < MIN_ACCEPT_BYTES) continue;

    return {
      ...best,
      downgraded: !!wantType && wantType !== best.type,
    };
  }
  return null;
}

/**
 * 当前这套源里，有几条在最近一次调用中是「连得上」的。
 *
 * 只用于诊断与提示措辞：全部挂掉时播放器该说的是「换源服务暂时不可用」，
 * 而不是「这首没有音源」—— 后者会让用户以为是自己这首歌的问题。
 */
async function anySourceAlive() {
  const probeId = 33894312; // 任意一首长期存在的公开曲目
  for (const source of enabledSources()) {
    const got = await querySource(source, probeId, '320');
    if (got && got.url) return true;
  }
  return false;
}

module.exports = {
  findReplacement,
  querySource,
  probeSource,
  pickUrl,
  anySourceAlive,
  BR_FOR_QUALITY,
  SOURCES: BUILTIN_SOURCES,
  BUILTIN_SOURCES,
  setSources,
  getSources,
};