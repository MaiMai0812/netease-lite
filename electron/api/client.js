'use strict';
/**
 * HTTP layer for NetEase Cloud Music.
 *
 * Two request dialects are needed:
 *   - plain:  GET /api/...            read-only endpoints, cookie is enough
 *   - weapi:  POST /weapi/...         login + all state-changing endpoints,
 *                                     body is AES+RSA wrapped (see crypto.js)
 *
 * Cookies live in a Map so a login can hand us MUSIC_U and we keep it for the
 * rest of the session, exactly like a browser.
 */
const { weapi } = require('./crypto.js');
const crypto = require('node:crypto');

/**
 * 复刻网页 `core.js` 里的 `str_to_ent()`：码点 > 255 的字符写成 `&#十进制;`。
 * 访客指纹是对这个转义后的串取 md5 的，直接对原文取 md5 得到的是另一个值。
 */
function strToEnt(s) {
  let out = '';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    out += c > 255 ? '&#' + c + ';' : ch;
  }
  return out;
}

const BASE = 'https://music.163.com';
/** App 方言走这个域名，少数 weapi 下永远失败的接口只在这里正常（见 postApp）。 */
const APP_BASE = 'https://interface.music.163.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const APP_UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.0.18.203152';

class ApiError extends Error {
  constructor(code, message, payload) {
    super(message || `API error ${code}`);
    this.code = code;
    this.payload = payload;
  }
}

class NeteaseClient {
  constructor() {
    this.cookies = new Map();
    this.profile = null;
  }

  // ---------- cookie handling ----------

  /**
   * Replace the whole jar from a raw `document.cookie` style string.
   *
   * 用户 m08537 第⑦点：界面上的提示写着「从开发者工具复制 MUSIC_U」，
   * 很多人就真的只复制了那串值 —— 没有 `MUSIC_U=` 前缀、也没有分号。
   * 原来的实现只认 `k=v`，这种裸值会被 `i > 0` 过滤掉，jar 空空如也，
   * 于是明明是对的 cookie 也被报成「Cookie 无效或已过期」。
   * 现在：整串不含 `=` 时当作裸 MUSIC_U 值直接收下；含 `=` 但没写
   * 键名（`=xxx`）也按 MUSIC_U 处理。整段 Cookie 头照旧解析。
   */
  setCookieString(str) {
    this.cookies.clear();
    if (!str) return;
    const raw = String(str).trim().replace(/^cookie:\s*/i, '');
    if (!raw) return;
    if (!raw.includes('=')) {
      this.cookies.set('MUSIC_U', raw);
      return;
    }
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) this.cookies.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
      else if (i === 0 && part.trim().length > 1) this.cookies.set('MUSIC_U', part.slice(1).trim());
    }
  }

  getCookieString() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  has(key) {
    return this.cookies.has(key);
  }

  get csrf() {
    return this.cookies.get('__csrf') || '';
  }

  /** True when we hold the real auth token. */
  get isLoggedIn() {
    return this.cookies.has('MUSIC_U');
  }

  /** Absorb Set-Cookie headers returned by a response. */
  _absorb(res) {
    let list = [];
    try {
      list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    } catch { /* older runtimes */ }
    if (!list.length) {
      const single = res.headers.get('set-cookie');
      if (single) list = [single];
    }
    for (const raw of list) {
      const kv = raw.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) {
        const k = kv.slice(0, i).trim();
        const v = kv.slice(i + 1).trim();
        if (v === '' || /^EXPIRED$/i.test(v)) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
    }
    return list;
  }

  // ---------- requests ----------

  async _fetch(url, init) {
    const { absorbCookies = true, ...fetchInit } = init;
    const headers = Object.assign(
      {
        'User-Agent': UA,
        Referer: BASE + '/',
        Origin: BASE,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: '*/*',
      },
      fetchInit.headers || {}
    );
    const cookie = this.getCookieString();
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(url, Object.assign({}, fetchInit, { headers }));
    if (absorbCookies) this._absorb(res);
    return res;
  }

  /** Plain GET against /api/. `params` is an object of query values. */
  async get(path, params = {}, opts = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const url = (opts.base || BASE) + path + (qs.toString() ? '?' + qs : '');
    const res = await this._fetch(url, {
      method: 'GET',
      signal: opts.signal,
      absorbCookies: opts.absorbCookies,
    });
    return this._parse(res, path);
  }

  /**
   * 保证手里有一份 `__csrf`。
   *
   * 用户 m06618 第①点：收藏 / 取消收藏歌单必定失败，服务端回
   * `403 {"message":"illegal request!"}`。实测（`_probe/probe-sub-0*.cjs`）：
   * 我们保存的 cookie 只有 `MUSIC_U` 与 `NMTID`，`__csrf` 一直是空串，
   * 于是 `post()` 拼出来的 `?csrf_token=` 就是空的；`/playlist/subscribe`
   * 与 `/playlist/unsubscribe` 会校验 csrf，空值直接 403。同一个账号下
   * `/song/like` 却能成功 —— 它不校验 csrf，所以之前一直没暴露这个问题。
   *
   * `__csrf` 是服务端下发的，不是客户端能算出来的：带 cookie GET
   * `https://music.163.com/discover` 会连发两条 `Set-Cookie: __csrf=…`
   * （不带 cookie 只发 `NMTID`；`/` 首页则什么都不发）。`_fetch` 里的
   * `_absorb` 会把它们收进 jar，所以这里只要把请求发出去就行。
   */
  async ensureCsrf(force = false) {
    if (!force && this.csrf) return this.csrf;
    try {
      const res = await this._fetch(`${BASE}/discover`, { method: 'GET' });
      // 页面本身没用，读掉响应体好让连接复用。
      await res.arrayBuffer();
    } catch { /* 拿不到就继续用空 csrf，让上层照常报错 */ }
    return this.csrf;
  }

  /**
   * 补一对访客指纹 cookie：`_ntes_nnid` 与 `_ntes_nuid`。
   *
   * 用户 m47944：验证码登录要「在应用里直接调网页端的接口」，用户不该感觉到
   * 中间有网页这一步。网页与 App 打的是同一条 `/weapi/sms/captcha/sent`，真正
   * 决定服务端给几位的，是它把这次请求当成什么会话；网页会随身带这对指纹，
   * 而这对 cookie **完全是客户端生成的**（首页首访、带 jar 二次访都没有任何
   * `Set-Cookie`），算法就在 `core.js` 的 `fetch_visitor_hash()`：
   *
   *   md5(str_to_ent(时间戳 + random + location + referrer
   *                  + screen.width + screen.height + navigator.userAgent
   *                  + document.cookie + body.clientWidth + ':' + clientHeight))
   *
   * 写回时 `_ntes_nnid` 是 `hash,时间戳`，`_ntes_nuid` 就是 hash 本身。已经
   * 有就原样留着 —— 每次重新生成等于每次都是新访客，风控反而更差。
   */
  ensureVisitor() {
    const uid = this.cookies.get('_ntes_nuid');
    if (uid && this.cookies.has('_ntes_nnid')) return uid;
    const now = Date.now();
    const seed = [
      now,
      Math.random(),
      BASE + '/',
      '',
      1920, 1080,
      UA,
      this.getCookieString(),
      '1920:969',
    ].join('');
    const hash = crypto.createHash('md5').update(strToEnt(seed)).digest('hex');
    this.cookies.set('_ntes_nnid', `${hash},${now}`);
    this.cookies.set('_ntes_nuid', hash);
    return hash;
  }

  /** 把持久化下来的访客指纹灌回 jar（避免每次启动都变成「新访客」）。 */
  setVisitor(nnid, nuid) {
    if (nnid) this.cookies.set('_ntes_nnid', String(nnid));
    if (nuid) this.cookies.set('_ntes_nuid', String(nuid));
  }

  /** 导出访客指纹，交给上层持久化。 */
  getVisitor() {
    return {
      nnid: this.cookies.get('_ntes_nnid') || '',
      nuid: this.cookies.get('_ntes_nuid') || '',
    };
  }

  /** Encrypted POST against /weapi/. */
  async post(path, data = {}, lenient = false) {
    // 网页端每个请求都带着访客指纹与 csrf；补上，让服务端把我们当浏览器会话
    // （用户 m47944：验证码登录要在应用里走网页那条路，就得先把指纹对齐）。
    this.ensureVisitor();
    // 写操作（收藏歌单、建歌单等）要求 csrf_token，缺了就 403 "illegal request!"。
    if (!this.csrf && this.isLoggedIn) await this.ensureCsrf();
    const url = `${BASE}/weapi/${path.replace(/^\/?weapi\//, '').replace(/^\//, '')}?csrf_token=${this.csrf}`;
    const body = new URLSearchParams(weapi(data)).toString();
    const res = await this._fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    return this._parse(res, path, lenient);
  }

  /**
   * @param {boolean} lenient 为 true 时即使 code 非 200 也把响应体返回。
   *   风控接口会把成功写成**字符串** `"200"`（`json.code !== 200` 严格比较不成立），
   *   走严格模式会把成功当失败抛出，而抛出后 payload 又被 tryPost 丢掉。
   */
  async _parse(res, path, lenient = false) {
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiError(-1, `响应不是 JSON (${path}): ${text.slice(0, 120)}`, text);
    }
    if (!lenient && json.code && json.code !== 200) {
      throw new ApiError(json.code, json.message || json.msg || `code ${json.code}`, json);
    }
    return json;
  }

  /**
   * 明文 POST 到 `interface.music.163.com` 的 App 方言。
   *
   * 少数接口在 weapi 方言下永远失败（关注用户只会得到 code 250「关注异常」），
   * 但在这个方言下正常。它要求的 Cookie 不是浏览器那条，而是一串把 os /
   * appver / deviceId / __csrf / MUSIC_U 等字段百分号编码后拼起来的「头部
   * cookie」；缺少 MUSIC_U 时会退化成未登录。
   *
   * 成功响应里没有 code 字段（直接返回 user 对象），所以 `_parse` 会当作正常。
   *
   * @param {boolean} lenient 为 true 时非 200 也把响应体返回。登录要用它：
   *   501「账号或密码错误」/503「验证码错误」都是**正常业务结果**，得原样看到，
   *   而默认严格模式会把它们抛成异常、payload 丢掉。
   */
  async postApp(path, data = {}, lenient = false) {
    const fields = {
      osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
      deviceId: 'NeteaseLite',
      os: 'pc',
      appver: '3.0.18.203152',
      versioncode: '140',
      mobilename: '',
      buildver: String(Date.now()).slice(0, 10),
      resolution: '1920x1080',
      __csrf: this.csrf,
      channel: 'netease',
      requestId: `${Date.now()}_${Math.floor(Math.random() * 1000).toString().padStart(4, '0')}`,
    };
    const musicU = this.cookies.get('MUSIC_U');
    if (musicU) fields.MUSIC_U = musicU;
    const cookie = Object.entries(fields)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('; ');

    const res = await fetch(APP_BASE + path, {
      method: 'POST',
      headers: {
        'User-Agent': APP_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: BASE + '/',
        Cookie: cookie,
      },
      body: new URLSearchParams(data).toString(),
    });
    // 这条没走 `_fetch`，所以 Set-Cookie 得自己收（服务端会回 NMTID）。
    this._absorb(res);
    return this._parse(res, path, lenient);
  }

  /**
   * Like `_parse` but never throws on a non-200 code — used where failure is normal.
   * @param {boolean} lenient 透传给 `post`：风控接口把成功写成字符串 `"200"`，
   *   严格模式会把它当失败抛出，而抛出后 `data` 就没了。
   */
  async tryPost(path, data, lenient = false) {
    try {
      return await this.post(path, data, lenient);
    } catch (e) {
      return { code: e.code ?? -1, message: e.message };
    }
  }

  async tryGet(path, params, opts) {
    try {
      return await this.get(path, params, opts);
    } catch (e) {
      return { code: e.code ?? -1, message: e.message };
    }
  }
}

module.exports = { NeteaseClient, ApiError, BASE, UA };
