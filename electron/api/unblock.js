'use strict';
/**
 * 会员曲目换源（1.2.0）。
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
 * ── 为什么这里只保留了「一条」源 ──────────────────────────────────────
 * 原项目的源列表是 kugou / kuwo / migu / bilibili / ytdlp / qq / joox…
 * 2026-11 实测（`_rev-baseapk/probe-providers*.cjs`）：
 *
 *   kugou     搜索正常，tracker 只回 `{"status":2}`，三个 hash 全不给 url —— 失效
 *   migu      搜索接口返回 HTML 而不是 JSON —— 失效
 *   bilibili  搜索 code=0 但 result 为空 —— 失效
 *   qq        SearchCgiService 回 2001，client_search_cp 回 400 —— 失效
 *   kuwo      能出直链，但**只搜得到伴奏 / 片段 / 翻唱**（周杰伦、陈奕迅的
 *             正版全被版权过滤掉了），拿它当主力等于给用户放错歌 —— 不可用
 *
 * 唯一还稳的是原项目里那个叫 `pyncmd` 的兜底源（music-api.gdstudio.xyz）。
 * 它按网易 songId 直接换，不需要「搜歌名再比对时长」，天然避开匹配错歌，
 * 而且实测能拿到完整 FLAC：36 MB / 71 MB 的全曲，不是片段。
 *
 * ── 诚实说明 ──────────────────────────────────────────────────────────
 * 这条源是第三方公益接口，随时可能挂或改协议。所以整条链路是
 * **尽力而为**：拿不到就原样返回网易的失败结果，绝不编一个 url 出来。
 * 打开开关不会让「本来能放的歌」变差，只会让「本来放不了的歌」多一次机会。
 */

const https = require('node:https');
const { URL } = require('node:url');

/** GD Studio 的换源接口。按网易 songId + 码率换直链。 */
const GD_BASE = 'https://music-api.gdstudio.xyz/api.php';

/** 换源只在这些码率档位上试；数字是接口自己的 `br` 单位（kbps）。 */
const BR_FOR_QUALITY = {
  standard: ['320', '128'],
  higher: ['320', '128'],
  exhigh: ['320', '128'],
  lossless: ['999', '320'],
};

const DEFAULT_TIMEOUT = 12000;

/**
 * 极简 GET：把 JSON 或文本读回来，带超时与重定向上限。
 *
 * 不用全局 `fetch` 的原因：Electron 主进程里的 `fetch` 走 net 模块，
 * 对这批第三方纯 http 地址会莫名 `ERR_BLOCKED_BY_CLIENT`（download.js
 * 里已经踩过同一个坑，见那边第 698 行的注释）。node:https 没这个问题。
 */
function getText(url, { timeout = DEFAULT_TIMEOUT, redirect = 3, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : require('node:http');
    const req = mod.get(url, {
      headers: {
        'user-agent': 'netease-lite/1.2.2 (+https://github.com/MaiMai0812/netease-lite)',
        accept: 'application/json, audio/*;q=0.8, */*;q=0.5',
        ...headers,
      },
      timeout,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirect > 0) {
        res.resume();
        getText(new URL(res.headers.location, url).href, { timeout, redirect: redirect - 1, headers })
          .then((v) => done(resolve, v), (e) => done(reject, e));
        return;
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
 * 问一次换源接口。
 *
 * 返回 `{ url, br, size }` 或 `null`。任何异常都吞成 `null` —— 换源是可选
 * 增强，它挂了不能让播放主链路跟着抛。
 *
 * 注意接口的 `br` 字段语义不统一：查的时候传 `999` 表示「要无损」，
 * 回来的时候 `br` 是**实际码率**（1702 这种 = 1702kbps 的 FLAC）。
 * 所以这里把「我要什么档」和「实际拿到什么」分开记：`wantBr` 进，`br` 出。
 */
async function querySource(songId, wantBr) {
  const url = `${GD_BASE}?types=url&source=netease&id=${encodeURIComponent(songId)}&br=${encodeURIComponent(wantBr)}`;
  let res;
  try {
    res = await getText(url, { timeout: DEFAULT_TIMEOUT });
  } catch {
    return null;
  }
  if (res.status < 200 || res.status > 299) return null;

  let j;
  try {
    j = JSON.parse(res.body.toString('utf8'));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  if (typeof j.url !== 'string' || !/^https?:\/\//i.test(j.url)) return null;

  const br = Number(j.br) || 0;
  // 接口在「这首歌它也没有」时会回一个非 0 的 br 但 url 为空，上面已经挡掉。
  // 这里再挡一次「br=0 却给了 url」的畸形返回。
  if (br <= 0) return null;

  return {
    url: j.url,
    br,
    size: Number(j.size) || 0,
  };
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
 */
async function probeSource(song) {
  let res;
  try {
    res = await getText(song.url, {
      timeout: DEFAULT_TIMEOUT,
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

  return {
    url: song.url,
    br: song.br,
    size,
    // 播放器按这个判断要不要给下载用 .flac 后缀
    type: isFlac ? 'flac' : (isMp3 ? 'mp3' : null),
    // 只认得出容器才敢替换：认不出的字节塞给播放器多半是噪音
    formatKnown: isFlac || isMp3,
  };
}

/**
 * 对外主入口：给一首拿不到整首的歌找替代直链。
 *
 * 调用方（endpoints.js 的 songUrl / songUrlV1）传进来的是**已经失败**的
 * 网易结果，这里只负责「再试一次别的路」。返回 `null` = 没能换源。
 *
 * @param {number|string} songId
 * @param {string} quality standard|higher|exhigh|lossless
 * @returns {Promise<null|{url:string,br:number,size:number,type:string|null}>}
 */
async function findReplacement(songId, quality = 'exhigh') {
  const order = BR_FOR_QUALITY[quality] || BR_FOR_QUALITY.exhigh;
  for (const br of order) {
    const got = await querySource(songId, br);
    if (!got) continue;
    const probed = await probeSource(got);
    if (!probed || !probed.formatKnown) continue;
    return probed;
  }
  return null;
}

module.exports = { findReplacement, querySource, probeSource, BR_FOR_QUALITY, GD_BASE };
