'use strict';
/**
 * High-level NetEase Cloud Music API surface.
 * Every method takes plain JS values and returns plain JS objects, so the
 * renderer never sees a cookie, a signature or a raw envelope.
 */
const { NeteaseClient, ApiError, BASE } = require('./client.js');
const { md5, weapi } = require('./crypto.js');
const unblock = require('./unblock.js');

const QUALITY = {
  standard: { level: 'standard', br: 128000, label: '标准 128k' },
  higher: { level: 'higher', br: 192000, label: '较高 192k' },
  exhigh: { level: 'exhigh', br: 320000, label: '极高 320k' },
  lossless: { level: 'lossless', br: 999000, label: '无损 FLAC' },
  // hires 档已删除（用户 m36690 第④点）。实测服务端对 lossless 和 hires 返回的是
  // 同一个 FLAC（见 songUrlV1 的注释），留着只会让用户在两个一模一样的档位之间
  // 选，还以为「Hi-Res」真能拿到更高规格。老配置里的 hires 在各调用点折成 lossless。
};

/**
 * 传输层失败的统一返回（用户 m36690 第①点）。
 *
 * `tryGet` / `tryPost` 会把「网络不通、DNS 挂掉、接口 5xx、被风控」统统吞成
 * `{code, message}` 返回，这时响应里根本没有 `data` 数组。如果调用方直接写
 * `(j.data || [])[0] || {}`，拿到的就是「一首 url 为空的歌」——和「服务端明确
 * 说这首歌没版权」长得一模一样，渲染层只能报「暂无版权或已下架」。网络一抖
 * 就冤枉歌，这是必须分开的两件事。
 *
 * 所以：`data` 是数组 = 服务端答了（url 为空才是真的没版权 / 要会员）；
 *       `data` 不是数组 = 根本没问到，带 `failed: true` 让调用方按网络问题重试。
 */
function transportFailure(id, j, extra) {
  return Object.assign({
    id,
    url: null,
    br: 0,
    size: 0,
    fee: undefined,
    level: null,
    type: null,
    md5: null,
    trial: null,
    playable: false,
    failed: true,
    code: (j && j.code) != null ? j.code : -1,
    message: (j && j.message) || '网络请求失败',
  }, extra || {});
}

/** Comment resource ids are prefixed by type. */
const COMMENT_TYPE = {
  song: 'R_SO_4_',
  album: 'R_AL_3_',
  playlist: 'A_PL_0_',
  dj: 'R_DJ_3_',
  mv: 'R_MV_5_',
};

class Netease extends NeteaseClient {
  constructor() {
    super();
    /**
     * 网页会话桥（`electron/web-session.js`）。有它的时候，发验证码与验证码登录
     * 先交给隐藏的 Chromium 窗口在 music.163.com 的页面里发 —— 那是唯一能拿到
     * 「网页会话」风险档、从而收到 6 位验证码的通道。没有它（例如单元测试直接
     * `new Netease()`）就退回主进程请求，行为与以前一致。
     */
    this.webSession = null;
    /**
     * 会员曲目换源开关（1.2.0）。由 main.js 在启动和 `config:set` 时同步过来。
     * 关掉时 `songUrl` / `songUrlV1` 的行为和 1.1.2 一模一样，一次外网都不发。
     */
    this.unblockVip = false;
  }

  /** 由 main.js 在启动时注入。 */
  attachWebSession(ws) {
    this.webSession = ws || null;
    return this;
  }

  /**
   * 换源总闸。放方法而不是字段，是为了让 main.js 在设置变化时有个明确入口，
   * 也让「开关到底有没有生效」这件事能在一行里读出来。
   */
  setUnblockVip(on) {
    this.unblockVip = !!on;
    return this;
  }

  // ================= auth =================

  /**
   * 问一次 `/api/nuser/account/get`：这串 Cookie 到底还认不认。
   *
   * 启动自检和「粘贴 Cookie 登录」共用这里，但两者对 Set-Cookie 的期待相反：
   * 登录要收下服务端刷新的票据（`absorb: true`），自检只是读一眼，必须在
   * `absorb: false` 下跑 —— 否则一次慢了几秒的探测会把响应里的旧票据写回
   * jar，正好盖掉这期间刚登录的新会话。
   *
   * 返回值里 `loggedIn` 只回答「这一次请求看到了账号」，调用方还要自己确认
   * 期间没有换过账号（见 main.js 的 auth:state）。
   *
   * `opts.timeoutMs` 决定最多等多久：启动自检卡住的是首帧，给 4 秒；登录要
   * 等用户刚拿到的那串 Cookie 被服务端确认，给足 8 秒。
   */
  async account(opts = {}) {
    const absorb = opts.absorb === true;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 8000;
    const token = this.cookies.get('MUSIC_U');
    let j;
    try {
      // 自检只读当前账号；严格请求保留网络/服务异常，到点就结束等待。
      j = await this.get('/api/nuser/account/get', {}, {
        signal: AbortSignal.timeout(timeoutMs),
        absorbCookies: absorb,
      });
    } catch (e) {
      if (Number(e.code) !== 301) throw e;
      j = { profile: null, account: null };
    }
    // 明确的空 profile 才代表未登录，缺字段的异常响应交给上层保留原状态。
    if (!j || (!j.profile && j.profile !== null)) {
      throw new ApiError(-1, '账号接口返回异常', j);
    }
    const current = this.cookies.get('MUSIC_U');
    // 自检不写 Cookie，所以票据变了只可能是检查期间换了账号 —— 这份资料不能落。
    // 登录路径（absorb）里票据变化来自这次响应自己的 Set-Cookie，属于同一次会话。
    if (absorb || current === token) this.profile = j.profile || null;
    return {
      loggedIn: !!j.profile,
      profile: j.profile || null,
      account: j.account || null,
      token: current,
    };
  }

  /** ---- QR login ---- */
  async qrCreate() {
    // App 方言优先。用户 m46693：网页方言的 `/login/qrcode/unikey` 在这台机器上
    // 直接被 -462 风控门拦下（连二维码都发不出来），而 App 方言同一条接口回 200。
    // 实测（`_probe/probe-gate-scope.cjs`）：weapi type=1 / type=5 全是 -462，
    // appapi type=1 正常给 unikey。
    let key = '';
    try {
      const j = await this.postApp('/api/login/qrcode/unikey', { type: 1 }, true);
      key = j.unikey || '';
    } catch { /* 落到下面的网页方言 */ }
    if (!key) {
      // The unikey must come from an encrypted endpoint or the poll will 800.
      const j = await this.post('/login/qrcode/unikey', { type: 1 });
      key = j.unikey;
    }
    if (!key) throw new ApiError(-1, '没能取到二维码，请稍后再试');
    return { key, url: `https://music.163.com/login?codekey=${key}` };
  }

  async qrPoll(key) {
    // 用户 m09508 第①点：扫码确认后电脑端还是没反应。
    //
    // 上一轮（m08537 第⑥点）以为是「803 的 cookie 在响应体里」没收，于是补了
    // 下面那段 `j.cookie` 的合并 —— 但那段代码**从来没执行过**：这里原本调的是
    // `tryPost`，而 `tryPost` 内部是 `try { post() } catch { return {code, message} }`，
    // `_parse` 见到 `code: 803 !== 200` 就抛 ApiError，`j.cookie` 连同 profile
    // 一起被吞掉，只留下一个裸 code。所以界面上永远停在「扫描成功，请在手机上确认」。
    //
    // 改成 lenient：非 200 也把响应体原样返回，801/802/803/800 这四种
    // 「正常业务状态」才走得下去。外面仍要 try/catch —— lenient 只放行业务码。
    //
    // 通道也跟着 `qrCreate` 走 App 方言（网页方言在这台机器上连 unikey 都拿不到）。
    let j
    try {
      j = await this.postApp('/api/login/qrcode/client/login', { key, type: 1 }, true)
    } catch (e) {
      // App 方言不通（网络 / 服务端变更）时退回网页方言，别让扫码登录整体失灵。
      try {
        j = await this.post('/login/qrcode/client/login', { key, type: 1 }, true)
      } catch (e2) {
        return { code: e2.code ?? e.code ?? -1, message: e2.message || e.message }
      }
    }
    // 800 expired, 801 waiting, 802 scanned-awaiting-confirm, 803 success
    //
    // 用户 m08537 第⑥点：扫码确认后桌面端一直没反应。原因是 803 的登录态
    // **不走 `Set-Cookie`**，而是以 `cookie` 字符串塞在响应体里返回：
    //
    //   { "code": 803, "cookie": "MUSIC_U=...;;__csrf=...", "profile": {...} }
    //
    // 而 `_absorb()` 只读 `res.headers.getSetCookie()`，jar 里永远没有
    // MUSIC_U，于是 `isLoggedIn` 一直是 false —— 界面上就是「扫码成功了
    // 但什么都没发生」。这里把响应体里的 cookie 收进 jar。
    this._absorbCookieField(j)
    return { code: j.code, message: j.message, profile: j.profile || null, cookie: j.cookie || null };
  }

  /**
   * 把响应体里那串 `cookie` 合并进 jar。
   *
   * 扫码登录 803、以及部分 App 方言接口不用 `Set-Cookie` 下发登录态，而是
   * 直接把 `"MUSIC_U=...;;__csrf=..."` 塞在 JSON 里。用「合并」而不是
   * `setCookieString`（那个会先 clear）：轮询过程中攒下的 NMTID 之类不该被覆盖。
   */
  _absorbCookieField(j) {
    if (!j || !j.cookie) return;
    for (const part of String(j.cookie).replace(/;;/g, ';').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) this.cookies.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
  }

  /**
   * App 方言登录（绕过 -462 风控门）。
   *
   * 用户 m46693：密码登录必定弹「网易云要求先完成安全验证」。实测（探针
   * `_probe/probe-login-shapes.cjs`、`probe-login-app.cjs`）：
   *
   *   weapi  /login/cellphone   → -462「检测到您的网络环境存在风险」（verifyToken:null）
   *   weapi  /w/login/cellphone → 同样 -462
   *   appapi /api/login/cellphone → 501「账号或密码错误」
   *
   * 最后一条说明 App 方言**根本没走那道门**，它老老实实在验密码：错密码回
   * 501、错验证码回 503，都是正常业务码。所以登录一律先走这条，网页方言
   * 只当兜底。
   *
   * @returns {{code:number, message:string, profile:object|null, payload:object|null}}
   *   `code === 200` 表示登录态已经进 jar（`isLoggedIn` 为真）。
   */
  async _loginApp(body) {
    const attempts = [
      ['/api/login/cellphone', body],
      // 网页版登录页那条（带 type/https），App 方言下同样可用。
      ['/api/w/login/cellphone', { type: '1', https: 'true', ...body }],
    ];
    let last = { code: -1, message: '登录失败', payload: null };
    for (const [path, data] of attempts) {
      let j;
      try {
        j = await this.postApp(path, data, true);
      } catch (e) {
        last = { code: e.code ?? -1, message: e.message || '登录失败', payload: e.payload || null };
        continue;
      }
      this._absorbCookieField(j);
      const code = Number(j.code);
      if (code === 200 || this.isLoggedIn) {
        return { code: 200, message: 'ok', profile: j.profile || null, payload: j };
      }
      last = { code, message: j.message || j.msg || `code ${code}`, payload: j };
    }
    return last;
  }

  /** 凭据错误（账号密码错、验证码错）—— 这些是最终答案，不必再撞风控门。 */
  _isCredentialError(code) {
    return code === 501 || code === 502 || code === 503;
  }

  /**
   * 手机号 + 密码登录（m03577 第⑧点修的就是这里）。
   *
   * 服务端要的是 `md5_password`，只带明文 `password` 会一律回 502，界面上
   * 就成了「账号或密码错误」——密码明明是对的，用户怎么试都进不来。
   * 所以先把密码做一次 MD5 再塞进 `password` 字段（密文接口那边按
   * `md5_password || MD5(password)` 取值，两者等价，用后者兼容性更好）。
   *
   * 用户 m46693：密码是对的也弹「网易云要求先完成安全验证」。那是网页方言的
   * -462 风控门 —— IP 被盯上时连**不存在的号码**都会先撞门（实测），所以
   * 「换号」「换口子」都无效。现在先走 App 方言（见 [_loginApp]），网页方言
   * 只做兜底。
   */
  async loginPhone(phone, password, countrycode = '86') {
    const body = {
      phone: String(phone),
      countrycode: String(countrycode),
      password: md5(password),
      rememberLogin: 'true',
    };

    const app = await this._loginApp(body);
    if (app.code === 200) {
      return { code: 200, profile: app.profile || null, bindings: (app.payload && app.payload.bindings) || [] };
    }

    // 网页方言兜底：老版本一直能登进去的口子，留着以防 App 方言哪天被关。
    let webErr = null;
    try {
      const j = await this.post('/login/cellphone', body);
      if (j.code === 200 || this.isLoggedIn) {
        return { code: j.code, profile: j.profile || null, bindings: j.bindings || [] };
      }
      webErr = { code: j.code, message: j.message || '登录失败', payload: j };
    } catch (e) {
      webErr = { code: e.code, message: e.message || '登录失败', payload: e.payload };
    }

    // 两条都不成时，挑对用户更有用的那句话：
    //   App 方言明确说「账号或密码错误」→ 就是这个原因（网页方言的 -462 只是噪音）；
    //   否则用网页方言的真实错误（可能是 -462 带 verifyToken，值得弹安全验证）。
    if (this._isCredentialError(app.code)) {
      const err = new Error(app.message);
      err.code = app.code;
      err.payload = app.payload;
      throw err;
    }
    if (webErr) {
      const e = new Error(webErr.message);
      e.code = webErr.code;
      e.payload = webErr.payload;
      // -462 且带 verifyToken 才返回 needVerify；不带的话 loginOutcome 会原样抛出。
      return loginOutcome(e);
    }
    const err = new Error(app.message);
    err.code = app.code;
    err.payload = app.payload;
    throw err;
  }

  /**
   * 让请求看起来像 PC 网页端。
   *
   * 官方接口库（NeteaseCloudMusicApi 的 `login_cellphone.js`）在登录前会
   * `query.cookie.os = 'pc'`，短信登录这条链路上的两个接口也走的是网页端那份
   * 通行证。我们自己的 jar 里只有 MUSIC_U / NMTID，缺这个标识，服务端看到的
   * 就是一个「什么客户端都不是」的陌生会话，风控（-462）更容易直接命中。
   */
  _ensureOsCookie() {
    if (!this.cookies.has('os')) this.cookies.set('os', 'pc');
  }

  /**
   * 发送短信验证码 —— **由真正的浏览器内核在网页会话里发**。
   *
   * 为什么必须这样：网页登录弹窗点「获取验证码」走的是
   * `p4C.A6T("captcha-send")` → `/api/sms/captcha/sent`，首页 `var GEnc = true`
   * 会让 `t8c.bc4q.redefine` 把它改写成 `/weapi/sms/captcha/sent` 并做 weapi 加密。
   * 我们原来就是照抄这条请求（参数也只有 `{ cellphone, ctcode }`，网页会把
   * `isBindPhone` 从 data 里删掉），但**服务端给的仍是 4 位码**。
   *
   * 原因不在参数，在会话：服务端按这次请求所处的会话风险档决定发几位。网页之所以
   * 是 6 位，靠的是真浏览器环境 —— `sDeviceId` / `ntes_utid` / `WM_NI` / `WM_NIKE` /
   * `__snaker__id` 这批 cookie 只有页面 JS 跑起来才会生成，我们再怎么拼 Referer / UA /
   * `os=pc` 都补不出来，TLS 指纹也不一样。
   *
   * 实测（`_probe/probe-bridge.cjs`）：同一个 IP、同一时刻、同一条接口，
   *   隐藏窗口里的页面自己发 → `{"code":200,"data":true}`
   *   主进程拿同一份 cookie 直发 → `406 操作频繁`
   *
   * 所以现在先让 [WebSession] 用隐藏的 Chromium 窗口去发，成功即返回；网页会话本身
   * 起不来（没网 / 加载超时）才回落到原来的主进程请求，保证用户不会因为这条路坏了
   * 就完全收不到码。
   *
   * 返回 `{ ok, code, message, coolDownMs, via }`：`coolDownMs > 0` 时界面把按钮锁成
   * 倒计时（`405 发送验证码间隔过短`、`406 操作频繁` 都用它）；`via` 说明这次是谁发的
   * （`web` = 网页会话，`api` = 回落的主进程请求），便于日志与界面提示。
   */
  async sendCaptcha(phone, countrycode = '86') {
    const payload = { cellphone: String(phone), ctcode: String(countrycode) };
    const web = await this._sendCaptchaViaWeb(payload);
    if (web) return web;

    // ---- 回落：原来的主进程请求（保留，别让这条路断了就发不出码）----
    this._ensureOsCookie();
    this.ensureVisitor();
    await this.ensureCsrf(true);
    let j;
    try {
      j = await this.post('sms/captcha/sent', payload, true);
    } catch (e) {
      return { ok: false, code: e.code ?? -1, message: e.message || '发送失败', coolDownMs: 0, via: 'api' };
    }
    const code = Number(j.code);
    const msg = j.message || j.msg || '';
    if (code === 200 && j.data !== false) {
      return { ok: true, code, message: '已发送', coolDownMs: 60000, via: 'api' };
    }
    return {
      ok: false,
      code,
      message: msg || `发送失败（${code}）`,
      coolDownMs: code === 405 || code === 406 ? 60000 : 0,
      via: 'api',
    };
  }

  /**
   * 让网页会话去发一次验证码 —— **直接调网页自己那行 JS**。
   *
   * 网址登录弹窗点「获取验证码」执行的就是 `bc4q('/api/sms/captcha/sent', {data})`，
   * 页面里的 `GEnc` 改写会自动把它变成 `/weapi/sms/captcha/sent` 并由页面自己加密、
   * 注入 csrf。这里不再自己拼 weapi，而是把网页那一击原样交给页面（见
   * `web-session.js` 的 `callApi`）。`isBindPhone:false` 也照网页带上 —— 网页的
   * `yf6C()` 会先读它判断走普通发码还是安全发码，然后才从 data 里删掉。
   *
   * @returns {Promise<null|object>} 网页会话不可用（没网、窗口起不来、请求层不在）
   *   时返回 null，交给调用方回落到主进程请求；服务端答了就返回结果。
   */
  async _sendCaptchaViaWeb(payload) {
    const ws = this.webSession;
    if (!ws) return null;
    let j = null;
    try {
      j = await ws.callApi('/api/sms/captcha/sent', {
        isBindPhone: false,
        cellphone: payload.cellphone,
        ctcode: payload.ctcode,
      }, { timeoutMs: 25000 });
    } catch {
      j = null;
    }

    // 请求层不可用（页面改版 / NEJ 没加载出来）→ 退到「页面上下文里自己 fetch」，
    // 仍然是网页会话，只是要我们自己拼 weapi。两条都失败才交给主进程回落。
    if (!j || j.code == null) j = await this._sendCaptchaViaWebFetch(payload);
    if (!j || j.code == null) return null;

    const code = Number(j.code);
    const msg = j.message || j.msg || '';
    try { this._absorbWebCookies(await ws.cookies()); } catch { /* ignore */ }
    if (code === 200 && j.data !== false) {
      return { ok: true, code, message: '已发送', coolDownMs: 60000, via: 'web' };
    }
    return {
      ok: false,
      code,
      message: msg || `发送失败（${code}）`,
      coolDownMs: code === 405 || code === 406 ? 60000 : 0,
      via: 'web',
    };
  }

  /** 发码的次选：页面上下文里自己 fetch（请求层不可用时）。 */
  async _sendCaptchaViaWebFetch(payload) {
    const ws = this.webSession;
    if (!ws) return null;
    try {
      const cookies = await ws.cookies();
      const csrf = cookies.__csrf || '';
      const form = new URLSearchParams({
        ...weapi({ ...payload, csrf_token: csrf }),
      }).toString();
      const url = `${BASE}/weapi/sms/captcha/sent?csrf_token=${encodeURIComponent(csrf)}`;
      const res = await ws.postForm(url, form, { timeoutMs: 25000 });
      return res.json || null;
    } catch {
      return null;
    }
  }

  /**
   * 把网页会话里的 cookie 合并进主 jar。
   *
   * 目的只有一个：留档。网页会话那边才是「这一批请求」真正的通行证（`sDeviceId` 等），
   * 主 jar 拿到它们之后，后续几条回落请求的风险档也会好一些；登录成功时
   * `MUSIC_U` 也是从网页会话里取回来的（见 [loginCaptcha]）。
   */
  _absorbWebCookies(cookies) {
    if (!cookies) return;
    for (const [k, v] of Object.entries(cookies)) {
      if (!k || v == null || v === '') continue;
      this.cookies.set(k, v);
    }
  }

  /**
   * 手机号 + 验证码登录（发码见 [sendCaptcha]）。
   *
   * 顺序很重要：**先走网页会话**。验证码是网页会话发出去的（[sendCaptcha]），
   * 服务端把它记在那个会话名下；用别处（App 方言 / 主进程那套 cookie）去换票据，
   * 轻则 503「验证码错误」，重则 -462 安全验证 —— 用户看到的就是「码明明对，
   * 登录就是不过」。所以先在同一个网页会话里登录，票据（MUSIC_U）也从网页会话里
   * 取回来；网页会话不可用才退到 App 方言 → 网页方言那几路口子。
   */
  async loginCaptcha(phone, captcha, countrycode = '86') {
    const national = String(phone);
    const body = {
      phone: national,
      countrycode: String(countrycode),
      captcha: String(captcha),
      rememberLogin: 'true',
    };

    const viaWeb = await this._loginCaptchaViaWeb(body);
    if (viaWeb) return viaWeb;

    this._ensureOsCookie();
    this.ensureVisitor();

    const app = await this._loginApp(body);
    if (app.code === 200) {
      return { code: 200, profile: app.profile || null, bindings: (app.payload && app.payload.bindings) || [] };
    }

    // 网页方言兜底：网页登录弹窗点「登录」走的是 `/api/w/login/cellphone`
    //（`mobile-login`），老版本还有 `/api/login/cellphone`（`captcha-login`）与
    // 单独校验码的 `/sms/captcha/verify`，三个都留着。
    const webAttempts = [
      ['/w/login/cellphone', { ...body, type: '1', https: 'true' }],
      ['/login/cellphone', body],
      ['/sms/captcha/verify', { cellphone: national, ctcode: String(countrycode), captcha: String(captcha) }],
    ];
    let webErr = null;
    for (const [path, data] of webAttempts) {
      let j = null;
      try {
        j = await this.post(path, data, true);
      } catch (e) {
        webErr = { code: e.code, message: e.message || '登录失败', payload: e.payload };
        continue;
      }
      if (Number(j.code) === 200 || this.isLoggedIn) {
        return { code: 200, profile: j.profile || null, bindings: j.bindings || [] };
      }
      webErr = { code: Number(j.code), message: j.message || j.msg || '登录失败', payload: j };
    }

    if (this._isCredentialError(app.code)) {
      const err = new Error(app.message);
      err.code = app.code;
      err.payload = app.payload;
      throw err;
    }
    if (webErr) {
      const e = new Error(webErr.message);
      e.code = webErr.code;
      e.payload = webErr.payload;
      return loginOutcome(e);
    }
    const err = new Error(app.message);
    err.code = app.code;
    err.payload = app.payload;
    throw err;
  }

  /**
   * 用网页会话登录并取回票据 —— 复刻网页登录弹窗那一串动作。
   *
   * 网页点「登录」时（`web-frame.js` 的 `b0e.hv2a`）做的是：
   *
   *     i4O = { countrycode, phone, rememberLogin, captcha }
   *     l2G.vX0G(this.jd4s)                  // 先取设备令牌
   *     this.jd4s(token)                     // 拿到后
   *       Ar6d.checkToken = token
   *       S6S.bFJ0K({ data: Ar6d })          // → captcha-login →
   *                                          //   bc4q('/api/login/cellphone')
   *
   * 也就是说 **`checkToken` 是网页登录的一部分**，我们之前漏了它，等于提交了一次
   * 「没有设备信息」的登录。这里补上：令牌由页面里的 Watchman SDK 现算
   * （`web-session.js` 的 `getCheckToken`），算不出来就按网页的降级路径留空。
   *
   * 登录口用 `/api/login/cellphone`（网页的 `captcha-login`），和发码走同一个
   * 页面会话；`bc4q` 会自己把它改写成我们习惯的 `/login/cellphone` 那一套加密通道。
   *
   * @returns {Promise<null|object>} 网页会话不可用时 null（交给调用方走回落）；
   *   服务端答了 200 就把 MUSIC_U 收进主 jar 并返回成功；答了业务错误就抛出去。
   */
  async _loginCaptchaViaWeb(body) {
    const ws = this.webSession;
    if (!ws) return null;

    // 网页顺序：先取 checkToken，再提交。取不到就留空，照网页的降级路径走。
    let checkToken = '';
    try {
      checkToken = await ws.getCheckToken({ timeoutMs: 12000 });
    } catch { /* 拿不到就留空 */ }

    const data = {
      countrycode: body.countrycode,
      phone: body.phone,
      rememberLogin: true,
      captcha: body.captcha,
      checkToken,
    };

    // 主路：网页自己的请求层（网页的 `mobile-login` / `captcha-login` 两个口子都试）。
    // 网页降级配置 `GDegradeConfig.degradeLogin` 为真时用 `captcha-login`
    // （`/api/login/cellphone`），否则走 `mobile-login`（`/api/w/login/cellphone`）。
    const paths = checkToken
      ? ['/api/w/login/cellphone', '/api/login/cellphone']
      : ['/api/login/cellphone', '/api/w/login/cellphone'];

    let j = null;
    for (const path of paths) {
      let r = null;
      try {
        r = await ws.callApi(path, path.includes('/w/login') ? { ...data, type: '1', https: 'true' } : data,
          { timeoutMs: 25000 });
      } catch { r = null; }
      if (r && r.code != null) { j = r; break; }
    }

    // 次选：请求层不可用时，页面上下文里自己 fetch（仍是网页会话，只是自己拼 weapi）。
    if (!j || j.code == null) j = await this._loginCaptchaViaWebFetch(data);
    if (!j || j.code == null) return null;

    const code = Number(j.code);
    const msg = j.message || j.msg || '登录失败';

    if (code === 200) {
      // 票据在网页会话的 cookie 里；抄进主 jar，这个客户端后续所有请求都用它。
      let cookies = {};
      try { cookies = await ws.cookies(); } catch { /* 读不到就靠下面的 profile 判断 */ }
      this._absorbWebCookies(cookies);
      if (!this.isLoggedIn && j.profile) {
        // 极端情况：cookie 读不到但服务端已经认了 —— 至少把 profile 交出去，
        // 让上层知道「登录是成的」，而不是把人挡在门外。
        return { code: 200, profile: j.profile, bindings: j.bindings || [] };
      }
      return { code: 200, profile: j.profile || null, bindings: j.bindings || [] };
    }

    // 凭据错误是最终答案，别再拿别的方言去撞 —— 用户改码才有意义。
    if (this._isCredentialError(code)) {
      const err = new Error(msg);
      err.code = code;
      err.payload = j;
      throw err;
    }
    // -462 之类：交给 loginOutcome 抽出安全验证参数。
    const err = new Error(msg);
    err.code = code;
    err.payload = j;
    return loginOutcome(err);
  }

  /** 登录的次选：页面上下文里自己 fetch（网页请求层不可用时）。 */
  async _loginCaptchaViaWebFetch(data) {
    const ws = this.webSession;
    if (!ws) return null;
    try {
      const cookies = await ws.cookies();
      const csrf = cookies.__csrf || '';
      const withCsrf = { ...data, csrf_token: csrf };
      for (const path of ['/weapi/w/login/cellphone', '/weapi/login/cellphone']) {
        const form = new URLSearchParams({ ...weapi(withCsrf) }).toString();
        const url = `${BASE}${path}?csrf_token=${encodeURIComponent(csrf)}`;
        const res = await ws.postForm(url, form, { timeoutMs: 25000 });
        if (res.json && res.json.code != null) return res.json;
      }
      return null;
    } catch {
      return null;
    }
  }

  async logout() {
    const r = await this.tryPost('/logout', {});
    this.cookies.delete('MUSIC_U');
    this.profile = null;
    return r;
  }

  /** Export the jar so the app can persist a login across restarts. */
  exportCookie() {
    return this.getCookieString();
  }

  // ================= user content =================

  async userPlaylists(uid) {
    const j = await this.get('/api/user/playlist', { uid, limit: 1000, offset: 0, timestamp: Date.now() });
    const list = (j.playlist || []).map(normalizePlaylist);
    // 我喜欢的音乐 is specialType 5; make sure it is easy to find.
    const liked = list.find((p) => p.specialType === 5) || null;
    return { playlists: list, liked };
  }

  /**
   * @param {object} [opts]
   * @param {number} [opts.limit]   v6 的 n 参数（服务端对别人的歌单并不遵守）
   * @param {number} [opts.offset]
   * @param {boolean} [opts.tracks] 是否需要完整曲目表，默认 true。
   *   侧栏取封面只要 tracks[0].cover，那种调用必须传 false —— 否则每个歌单都会
   *   触发一次「拿 trackIds + 分批换歌」，四十个歌单就是几十次请求，
   *   而调用方只想要一个封面。
   */
  async playlistDetail(id, { limit = 1000, offset = 0, tracks: wantTracks = true } = {}) {
    const j = await this.get('/api/v6/playlist/detail', { id, n: limit, s: 8 });
    const pl = j.playlist || {};
    let tracks = (pl.tracks || []).map(normalizeSong);
    // v6 对「不是自己创建的歌单」只内联 ~20 条 tracks，但同一次响应里的
    // trackIds 永远是全量。补全只能靠 trackIds，不能靠 /api/playlist/track/all
    // —— 那个接口本客户端可达的两种方言下都是 404「接口未找到」。
    let complete = true;
    if (wantTracks && shouldPage(pl, tracks.length)) {
      const full = await this.playlistTrackIds(pl.trackIds);
      if (full.length > tracks.length) tracks = full;
      complete = !shouldPage(pl, tracks.length);
    }
    // tracks:false 时上面整块被跳过，但 complete 必须照样如实计算 ——
    // 侧栏那种调用只取了一首，不能对外声称「这是完整列表」。
    if (!wantTracks) complete = !shouldPage(pl, tracks.length);
    return {
      id: pl.id,
      name: pl.name,
      cover: pl.coverImgUrl,
      description: pl.description || '',
      creator: pl.creator ? { id: pl.creator.userId, name: pl.creator.nickname, avatar: pl.creator.avatarUrl } : null,
      trackCount: pl.trackCount || tracks.length,
      playCount: pl.playCount,
      specialType: pl.specialType,
      subscribed: pl.subscribed,
      // 歌单页要在创建者昵称后面显示创建时间。两个时间都是毫秒时间戳，
      // 老歌单可能只有 updateTime（createTime 为 0），交给渲染层判断。
      createTime: pl.createTime || 0,
      updateTime: pl.updateTime || 0,
      tracks,
      // 列表是否已经是全量。调用方据此决定要不要再补一次，省一次没必要的请求。
      // （曾经这里的判据是 tracks.length < trackCount，但补完之后两者相等，
      //  渲染层那个「超过 1000 首时后台补全」的分支就再也走不进去了。）
      complete,
    };
  }

  /**
   * 把一个歌单的**全部**曲目抓齐。
   *
   * 之前这里拼的是 `/api/playlist/track/all` —— 实测在 weapi 与 plain GET 两种
   * 方言下都返回 404「接口未找到」，于是 `if (j.songs?.length)` 永远不成立，
   * 函数静默回落成「只有 v6 内联的那 20 首」。用户看到的现象是：1633 首的
   * 歌单，页面统计写着「1633 首」，列表里却只有 20 行 —— 而且连滚动都补不出
   * 来（滚动补渲染读的是同一个数组）。
   *
   * 现在改成：拿全量 trackIds → `/v3/song/detail` 分批换回完整 song 对象。
   * 实测单批 1000 首仍然 code 200，但 1633 首会 code 400「参数错误」，所以
   * 每批 500 并留出余量；并发 4 路足够快（1633 首约 1.2s），再高容易触发频控。
   */
  async playlistTrackIds(trackIds) {
    const ids = (trackIds || []).map((t) => (typeof t === 'object' ? t.id : t)).filter(Boolean);
    if (!ids.length) return [];
    const BATCH = 500;
    const CONC = 4;
    const batches = [];
    for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));

    const out = [];
    for (let i = 0; i < batches.length; i += CONC) {
      const got = await Promise.all(batches.slice(i, i + CONC).map(async (chunk) => {
        // ⚠️ 这里写 '/v3/song/detail' 而不是 '/api/v3/song/detail' —— post() 自己
        // 会拼上 /weapi 前缀，再带 /api 就成了 /weapi/api/v3/...，服务端回 404
        // 「接口未找到」，而 tryPost 会把 404 吞掉，结果就是静默少歌。
        const j = await this.tryPost('/v3/song/detail', {
          c: JSON.stringify(chunk.map((id) => ({ id }))),
        });
        return (j.songs || []).map(normalizeSong);
      }));
      for (const g of got) out.push(...g);
    }

    // song/detail 实测按请求顺序返回，但接口没有承诺过，所以按 trackIds 重排
    // 一次 —— 歌单顺序是用户自己排的，乱了比少了更让人恼火。
    const byId = new Map(out.map((s) => [s.id, s]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    // 万一某个 id 没换回来，宁可少几首也不要留空洞
    return ordered.length ? ordered : out;
  }

  /** Full track list for a playlist, paged past the 1000 cap. */
  async playlistTracks(id, total) {
    // 已经带上全量判据：一次调用就把该抓的都抓了，调用方再问一遍是浪费。
    return this.playlistDetail(id);
  }

  /**
   * 每日推荐 —— 必须用 `/v1/discovery/recommend/songs`，不能用
   * `/discovery/recommend/songs`。
   *
   * 这两个接口名字几乎一样，但返回的是**两份完全不相交的列表**（实测 0 首重合）：
   *   - `/discovery/recommend/songs`  顶层裸 `recommend` 数组，32 首，泛流行，
   *     `alg` 是 `play_itembased_on` / `dis_itembased` 这类「猜你喜欢」算法，
   *     对 limit/offset 完全无反应。它是推荐流，不是每日推荐。
   *   - `/v1/discovery/recommend/songs` 带 `data.dailySongs`，`alg` 里清一色
   *     `alg-music-rec-unite-daily-*`，每首歌还带 `recommendReason`
   *     （"超75%人播放" / "NO.15 飙升榜"）。这才是网页版
   *     music.163.com/#/discover/recommend/taste 用的那份。
   *
   * 之前用前者，页面能渲染、也不报错，但推的歌和官方对不上，很难从表象发现。
   * 顶层 `recommend` 仍作为兜底保留（个别账号/区域只给这一种形状）。
   */
  async dailyRecommend() {
    const j = await this.post('/v1/discovery/recommend/songs', {});
    const songs = j.data?.dailySongs || j.recommend || [];
    return {
      songs: songs.map(normalizeSong),
      reason: (j.data && j.data.dailyRecommendReason) || '',
      date: new Date().toISOString().slice(0, 10),
    };
  }

  async recommendPlaylists() {
    const j = await this.tryGet('/api/personalized/playlist', { limit: 12 });
    return (j.result || []).map((p) => ({
      id: p.id, name: p.name, cover: p.picUrl, playCount: p.playCount,
      trackCount: p.trackCount,
    }));
  }

  // ================= 榜单 / 播客 =================

  /**
   * 榜单列表。`/api/toplist/detail` 一次返回全部 64 个榜单（含全球榜），
   * 每个榜单本身就是一个歌单 id，点进去直接复用 playlistDetail。
   */
  async toplists() {
    const j = await this.tryGet('/api/toplist/detail', {});
    return (j.list || []).map((t) => ({
      id: t.id,
      name: t.name,
      cover: t.coverImgUrl,
      updateFrequency: t.updateFrequency || '',
      trackCount: t.trackCount || 0,
      playCount: t.playCount || 0,
      description: t.description || '',
      // 官方榜 ToplistType=S/O/N，地区榜没有这个字段
      topType: t.ToplistType || '',
    }));
  }

  /**
   * 播客电台列表。
   *
   * `/api/djradio/recommend` 与 `/api/djradio/hot` 在当前 weapi 方言下都返回
   * `code 400`，`/api/djradio/detail` 更是 404（均已实测）。唯一稳定可用的
   * 数据源是 `/api/personalized/djprogram`：它按「推荐节目」返回，但每个节目
   * 里都嵌着完整的 `program.radio` 对象（name/picUrl/desc/programCount/
   * subCount/dj），把这些去重就是电台列表。
   */
  async podcasts(limit = 30) {
    const j = await this.tryGet('/api/personalized/djprogram', { limit });
    const seen = new Map();
    for (const it of j.result || []) {
      const r = it.program && it.program.radio;
      if (r && r.id && !seen.has(r.id)) seen.set(r.id, normalizeRadio(r));
    }
    return [...seen.values()];
  }

  /** 电台详情：同样只能从节目里反查，取任意一个该电台的节目即可。 */
  async podcastDetail(radioId) {
    const j = await this.tryGet('/api/dj/program/byradio', {
      radioId, limit: 1, offset: 0, asc: false,
    });
    const r = j.programs?.[0]?.radio;
    if (r) return normalizeRadio(r);
    return { id: Number(radioId), name: '', cover: '', desc: '', programCount: 0, subCount: 0, dj: null };
  }

  /** 电台的节目列表（按发布时间倒序）。 */
  async podcastPrograms(radioId, limit = 30, offset = 0) {
    const j = await this.tryGet('/api/dj/program/byradio', {
      radioId, limit, offset, asc: false,
    });
    const radio = j.programs?.[0]?.radio ? normalizeRadio(j.programs[0].radio) : null;
    return {
      radio,
      count: j.count || 0,
      more: !!j.more,
      programs: (j.programs || []).map(normalizeProgram),
    };
  }

  // ================= songs =================

  async songDetail(ids) {
    const idArr = Array.isArray(ids) ? ids : [ids];
    const j = await this.get('/api/v3/song/detail', { c: JSON.stringify(idArr.map((id) => ({ id }))) });
    return (j.songs || []).map(normalizeSong);
  }

  async songUrl(id, quality = 'exhigh') {
    const q = QUALITY[quality] || QUALITY.exhigh;
    const j = await this.tryGet('/api/song/enhance/player/url', {
      ids: JSON.stringify([id]), br: q.br,
    });
    if (!Array.isArray(j && j.data)) return transportFailure(id, j);
    const d = j.data[0] || {};
    const out = {
      id,
      url: d.url || null,
      br: d.br || 0,
      size: d.size || 0,
      fee: d.fee,
      level: d.level || null,
      type: d.type || null,
      md5: d.md5 || null,
      // 音量增益（写 ID3 的 volumeDelta 用；换源拿不到时为 null）。
      gain: d.gain,
      // freeTrialInfo present => only a preview clip is available
      trial: d.freeTrialInfo ? { start: d.freeTrialInfo.start, end: d.freeTrialInfo.end } : null,
      playable: !!d.url,
    };
    return this._maybeUnblock(id, quality, out);
  }

  /**
   * 换源补位（1.2.0）。见 `api/unblock.js` 顶部那段说明。
   *
   * 只在三种情况下动手，其余一律原样返回：
   *   - 开关关着（用户没要这个功能）
   *   - 网易已经给了**整首**（url 有、没有 trial）—— 官方源永远优先，
   *     绝不能用第三方音频顶掉能正常播放的歌
   *   - 换源也拿不到（`findReplacement` 返回 null）
   *
   * 换成功时把 `code` / `fee` 一并抹平成「免费可播」，这样播放器的
   * 「VIP」角标和下载队列的 `fee===1` 判定都会跟着放行 —— 和原 APK
   * 对 `fee`/`payed` 的处理是一个思路（`hook.js:445-499`）。
   * 但 `src: 'unblock'` 这个字段不许省：界面要能如实告诉用户
   * 「这首放的不是网易的音频」，否则出了问题根本查不出来。
   */
  async _maybeUnblock(id, quality, info) {
    if (!this.unblockVip) return info;
    if (info && info.url && !info.trial) return info;

    let got = null;
    try {
      got = await unblock.findReplacement(id, quality);
    } catch {
      got = null;
    }
    if (!got) {
      // 换源没成。**别把原因丢掉**：1.2.0～1.2.3 这里就是直接 return info，
      // 于是「所有换源接口都挂了」和「这首歌本来就没音源」在界面上长得一模一样
      // （都是「需要会员或付费」），排障时完全看不出是哪一层的问题。
      // 现在带上标记，播放器与下载队列能把两种情况说清楚。
      return info && typeof info === 'object'
        ? { ...info, unblockTried: true, unblockSource: null }
        : info;
    }

    return {
      ...info,
      url: got.url,
      br: got.br,
      // 换源拿到的 size 是探测出来的真实字节数，比网易记的账可信
      size: got.size,
      // 容器以实际字节为准（unblock.js 已经验过魔数）
      type: got.type,
      // 直链变了，原来的 md5 就作废了 —— 留着会让下载去校验一个对不上的值
      md5: null,
      trial: null,
      fee: 0,
      code: 200,
      level: got.type === 'flac' ? 'lossless' : 'exhigh',
      playable: true,
      src: 'unblock',
      unblockTried: true,
      // 这一版有多个源，界面/日志要能看出是哪一条给的
      unblockSource: got.source || null,
    };
  }

  /**
   * 取播放/下载直链（v1 方言）。
   *
   * `encodeType` 名义上是「拿到什么容器」的开关：无损要 flac，其余要 mp3。
   * 不传的话服务端会按 br 自己挑，可能给出 .m4a 之类，所以这里仍然显式给一个。
   *
   * ⚠️ 实测结论（m35069 第 3 点）：**服务端基本忽略 `encodeType`，容器由 `level`
   * 决定** —— `level=lossless` 时不管 encodeType 传什么都回 FLAC，
   * `level<=exhigh` 才回 MP3。正因为 lossless 与 hires 回来的 FLAC 完全一样
   * （用户 m36690 第④点），hires 档已经删掉。
   *
   * 也就是说「要什么格式」= 「选哪一档」，调用方（下载队列）靠 `level` 选档，
   * 再用返回的 `type` 做容器白名单。用户 m36467 的口径是 MP3 或 FLAC 都行，
   * 只要不是私有格式，所以这里不再把 level 封在 exhigh。
   */
  async songUrlV1(id, quality = 'exhigh', encodeType) {
    const q = QUALITY[quality] || QUALITY.exhigh;
    const lossless = quality === 'lossless';
    const enc = encodeType || (lossless ? 'flac' : 'mp3');
    const j = await this.tryGet('/api/song/enhance/player/url/v1', {
      ids: JSON.stringify([id]), level: q.level, encodeType: enc,
    });
    if (!Array.isArray(j && j.data)) return transportFailure(id, j);
    const d = j.data[0] || {};
    const out = {
      url: d.url || null,
      br: d.br || 0,
      size: d.size || 0,
      level: d.level,
      // `type` 是服务端真正给出的容器（mp3 / flac / m4a…），下载时以它为准定后缀
      type: d.type || null,
      fee: d.fee,
      // 音量增益（写 ID3 的 volumeDelta 用）。
      gain: d.gain,
      // 文件 md5 —— 官方 ID3 的 `mp3DocId` 就是它（见 id3.js 的 commJson 说明）。
      md5: d.md5 || null,
      // 只有试听片段（非会员点会员曲）时必须能认出来：把 30 秒试听存成
      // 「整首」比直接失败更糟 —— 用户以为下好了。
      trial: d.freeTrialInfo ? { start: d.freeTrialInfo.start, end: d.freeTrialInfo.end } : null,
      playable: !!d.url,
    };
    return this._maybeUnblock(id, quality, out);
  }

  /** Batch URLs — one call for a whole queue, much faster than per-song. */
  async songUrls(ids, quality = 'exhigh') {
    const q = QUALITY[quality] || QUALITY.exhigh;
    const out = {};
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const j = await this.tryGet('/api/song/enhance/player/url', {
        ids: JSON.stringify(chunk), br: q.br,
      });
      for (const d of j.data || []) {
        out[d.id] = { url: d.url || null, br: d.br, size: d.size, fee: d.fee, playable: !!d.url, trial: d.freeTrialInfo || null };
      }
    }
    return out;
  }

  async lyrics(id) {
    const j = await this.tryGet('/api/song/lyric', { id, lv: -1, kv: -1, tv: -1 });
    return {
      lrc: j.lrc?.lyric || '',
      tlyric: j.tlyric?.lyric || '',
      romalrc: j.romalrc?.lyric || '',
      klyric: j.klyric?.lyric || '',
    };
  }

  async comments(type, id, limit = 20, offset = 0) {
    // Accept either (type, id, limit, offset) or (type, id, {limit, offset}).
    if (limit && typeof limit === 'object') {
      offset = limit.offset || 0;
      limit = limit.limit || 20;
    }
    const prefix = COMMENT_TYPE[type] || COMMENT_TYPE.song;
    const j = await this.get(`/api/v1/resource/comments/${prefix}${id}`, {
      limit, offset, beforeTime: 0,
    });
    return {
      total: j.total || 0,
      more: !!j.more,
      hot: (j.hotComments || []).map(normalizeComment),
      latest: (j.comments || []).map(normalizeComment),
    };
  }

  /**
   * 评论点赞 / 取消点赞。`threadId` 是带类型前缀的资源 id（`R_SO_4_<id>` 等）。
   *
   * 只有 weapi 方言认这两个路径，且**点赞与取消点赞是两个不同的接口**：
   * 点赞 `POST /v1/comment/like`（`type: 0`），取消 `POST /v1/comment/unlike`
   * （`type: 1`）。把取消也发到 like 上（或反过来）只会拿到 250。
   *
   * 注意 `post()` 会自己补 `/weapi` 前缀，所以这里给的是 `/v1/...` 而不是
   * `/api/v1/...` —— 后者会拼成 `/weapi/api/v1/...`，服务端回 `404 接口未找到`。
   *
   * **当前账号上「点赞」被网易云的风控门挡住**：三种方言（weapi、App 的
   * `interface.music.163.com`、eapi）都只回 `{"code":250,"msg":"点赞异常，
   * 请稍后再试！"}`；同一 cookie 下歌曲喜欢回 `524 当前环境异常，已取消喜欢`，
   * 而所有「取消」类写操作（取消点赞、取消喜欢、取消收藏）一律回 200。这是
   * 账号级的 add 门，不是参数、header 或方言问题，客户端绕不过去。所以这里
   * 如实把 250 交回上层，由渲染层做「乐观更新 + 失败回滚 + 如实提示」，
   * 绝不伪造成功。取消点赞是通的（官方 App 里点过赞的评论在这里能取消）。
   */
  async commentLike(threadId, commentId, like = true) {
    const uri = like ? '/v1/comment/like' : '/v1/comment/unlike';
    const j = await this.tryPost(uri, {
      threadId: String(threadId),
      commentId: String(commentId),
      type: like ? 0 : 1,
    });
    if (j && j.code === 200) return { ok: true, liked: !!like };
    return {
      ok: false,
      code: (j && j.code) || -1,
      message: (j && (j.message || j.msg)) || '操作失败',
    };
  }

  /**
   * Ids of every song the user has hearted. Returns a plain array (IPC-safe).
   *
   * `/api/song/like` is the cheap endpoint for this but it currently answers
   * `code 400 请求参数错误` for every uid we have tried, which would silently
   * render every heart as empty. Fall back to reading the tracks of the
   * specialType-5 playlist ("我喜欢的音乐") — same data, one extra request, and
   * it is the only source we could verify to work.
   */
  async likedIds(uid) {
    const j = await this.tryGet('/api/song/like', { uid, timestamp: Date.now() });
    if (Array.isArray(j.ids)) return j.ids;

    const { liked } = await this.userPlaylists(uid);
    if (!liked) return [];
    const pl = await this.playlistTracks(liked.id, liked.trackCount);
    return pl.tracks.map((s) => s.id);
  }

  /**
   * 用户主页详情。`/api/v1/user/detail/<uid>` 把等级/听歌数等统计放在顶层，
   * 个人资料放在 `profile` 里 —— 两者要合并成一个对象，否则调用方拿到
   * `profile.follows` 会漏掉 `level` / `listenSongs`。
   */
  async userDetail(uid) {
    const j = await this.get(`/api/v1/user/detail/${uid}`, {});
    const p = j.profile || {};
    return {
      id: p.userId || Number(uid),
      nickname: p.nickname || '',
      avatar: p.avatarUrl || '',
      background: p.backgroundUrl || '',
      signature: p.signature || '',
      gender: p.gender,
      city: p.city,
      province: p.province,
      birthday: p.birthday,
      description: p.description || '',
      vipType: p.vipType || 0,
      follows: p.follows || 0,
      followeds: p.followeds || 0,
      playlistCount: p.playlistCount || 0,
      eventCount: p.eventCount || 0,
      createTime: p.createTime || 0,
      level: j.level || 0,
      listenSongs: j.listenSongs || 0,
      // 网易云默认对陌生人的听歌排行设隐私，页面据此提示而不是显示空列表
      recordVisible: j.peopleCanSeeMyPlayRecord !== false,
      followed: !!p.followed,
      followMe: !!p.followMe,
      mutual: !!p.mutual,
      // 今日是否已签到。`/api/v1/user/detail` 顶层就带这个字段，用它把签到按钮
      // 直接渲染成「今日已签到」，用户不必点一下才发现已经签过。
      pcSign: !!j.pcSign,
    };
  }

  /**
   * 最近播放（听歌排行）。
   * `type=0` 才是全部记录，`type=1` 只返回 `weekData`（一周）；只读后者会得到
   * 空列表。返回的 song 是完整对象，可直接交给 normalizeSong。
   */
  async playRecord(uid, type = 0) {
    const j = await this.get('/api/v1/play/record', { uid, type });
    const arr = type === 1 ? (j.weekData || []) : (j.allData || j.weekData || []);
    return {
      songs: arr.map((it) => ({ ...normalizeSong(it.song), playCount: it.playCount || 0, score: it.score || 0 })),
      total: arr.length,
    };
  }

  /**
   * 每日签到。只有 `type=1`（pc 端）真的能签到，`type=0`（app 端）返回
   * `{code:200, msg:"功能暂不支持"}` 会被误判成成功。今日已签时服务端返回
   * `code:-2 "重复签到"`，调用方据此区分「刚签上」与「今天已经签过」。
   */
  async dailyTask(type = 1) {
    const j = await this.tryPost('/point/dailyTask', { type });
    return { ok: j.code === 200, already: j.code === -2, point: j.point || 0, code: j.code, message: j.message || j.msg || '' };
  }

  /** 等级详情：进度与升级所需播放/登录次数。 */
  async userLevel(uid) {
    const j = await this.tryPost('/user/level', { uid });
    const d = j.data || {};
    return {
      level: d.level || 0, info: d.info || '', progress: d.progress || 0,
      nowPlayCount: d.nowPlayCount || 0, nextPlayCount: d.nextPlayCount || 0,
      nowLoginCount: d.nowLoginCount || 0, nextLoginCount: d.nextLoginCount || 0,
    };
  }

  /**
   * 关注列表。uid 必须嵌在路径里：`/api/user/getfollows?uid=` 返回 404，
   * `/api/user/getfollows/<uid>` 才返回 `{follow, more, touchCount}`。
   */
  async follows(uid, limit = 30, offset = 0) {
    const j = await this.get(`/api/user/getfollows/${uid}`, { offset, limit });
    return { users: (j.follow || []).map(normalizeUser), more: !!j.more, total: j.touchCount || 0 };
  }

  /**
   * 粉丝列表。与关注列表不同，这个走 weapi POST 且 uid 放在 body 里
   * （`{userId, offset, limit, time}`），路径带 uid 反而失败。
   */
  async followeds(uid, limit = 30, offset = 0) {
    const j = await this.tryPost('/user/getfolloweds', { userId: uid, offset, limit, time: 0 });
    return { users: (j.followeds || []).map(normalizeUser), more: !!j.more, total: j.newCount || 0 };
  }

  // ================= write operations =================

  async playlistAdd(pid, trackIds) {
    return this.post('/playlist/manipulate/tracks', {
      op: 'add', pid: String(pid), trackIds: JSON.stringify(trackIds.map(Number)), imme: 'true',
    });
  }

  async playlistRemove(pid, trackIds) {
    return this.post('/playlist/manipulate/tracks', {
      op: 'del', pid: String(pid), trackIds: JSON.stringify(trackIds.map(Number)), imme: 'true',
    });
  }

  async playlistCreate(name, privacy = 0) {
    const j = await this.post('/playlist/create', {
      name, privacy: String(privacy), type: 'NORMAL',
    });
    const id = j.id || j.playlist?.id;
    return { id, playlist: { id, name: j.playlist?.name || name, cover: j.playlist?.coverImgUrl } };
  }

  async playlistDelete(pid) {
    return this.post('/playlist/delete', { pid: String(pid) });
  }

  async playlistUpdate(id, data) {
    return this.post('/playlist/update', Object.assign({ id: String(id) }, data));
  }

  /**
   * Heart / un-heart a track.
   *
   * Uses `/weapi/song/like`, not the older `/weapi/radio/like`: on a real
   * account `radio/like` answers `-460 检测到您的网络环境存在风险` for every
   * parameter shape tried (alg/time present or not, `like` as string or
   * boolean, csrf in the body), while `song/like` on the same cookie returns
   * `{playlistId, code:200}` and the track really lands in 我喜欢的音乐.
   * `radio/like` is kept as a fallback in case `song/like` is ever retired.
   */
  async like(trackId, like = true) {
    const want = String(!!like);
    try {
      const j = await this.post('/song/like', { trackId: String(trackId), like: want });
      if (j && j.code === 200) return j;
    } catch (e) { /* fall through to the legacy endpoint */ }
    return this.post('/radio/like', {
      trackId: String(trackId), like: want, alg: 'itembased', time: '3',
    });
  }

  /**
   * 收藏 / 取消收藏歌单。
   *
   * 取消收藏必须走 `/weapi/playlist/unsubscribe`：`/weapi/playlist/subscribe`
   * 只认 t=1，带 `t:0` 过去会被服务端判成参数非法并回 `code 501`（实测
   * `{"code":501,"msg":"..."}`），界面上就是「点取消收藏报错 code 501」。
   * 收藏则继续用 subscribe + t=1。
   */
  async subscribePlaylist(id, subscribe = true) {
    if (!subscribe) return this.post('/playlist/unsubscribe', { id: String(id) });
    return this.post('/playlist/subscribe', { id: String(id), t: 1 });
  }

  async scrobble(id, sourceId, time = 0) {
    return this.tryPost('/scrobble', {
      id: String(id), sourceid: String(sourceId), time: String(time), total: '0',
    });
  }

  // ================= search =================

  /**
   * Search across songs / playlists / artists / albums.
   *
   * Uses `/api/cloudsearch/pc` rather than `/api/search/get/web`: the legacy
   * endpoint returns album objects carrying only `picId` (no `picUrl`), so every
   * song row came back without cover art. cloudsearch returns the modern shape
   * (`al.picUrl`, `ar`, `dt`) for songs and real cover URLs for the other types.
   */
  async search(keyword, type = 1, limit = 30, offset = 0) {
    if (limit && typeof limit === 'object') {
      offset = limit.offset || 0;
      limit = limit.limit || 30;
    }
    const j = await this.get('/api/cloudsearch/pc', { s: keyword, type, offset, limit });
    const r = j.result || {};
    const out = { songs: [], playlists: [], artists: [], albums: [], users: [], count: 0 };
    if (type === 1) {
      out.songs = (r.songs || []).map(normalizeSong);
      out.count = r.songCount || 0;
    } else if (type === 1000) {
      out.playlists = (r.playlists || []).map(normalizePlaylist);
      out.count = r.playlistCount || 0;
    } else if (type === 100) {
      out.artists = (r.artists || []).map((a) => ({
        id: a.id, name: a.name, cover: a.picUrl, albumSize: a.albumSize, musicSize: a.musicSize, alias: a.alias,
      }));
      out.count = r.artistCount || 0;
    } else if (type === 10) {
      out.albums = (r.albums || []).map((a) => ({
        id: a.id, name: a.name, cover: a.picUrl || a.blurPicUrl, artist: a.artist?.name, size: a.size,
      }));
      out.count = r.albumCount || 0;
    } else if (type === 1002) {
      // 用户搜索（用户 m03593 第②点）。cloudsearch 把用户放在 `userprofiles`，
      // 计数字段是 `userprofileCount`（不是 userCount）—— 探针
      // `_probe/probe-search-user.mjs` 实测确认过，字段名和关注列表接口回的是同一套
      // （userId / nickname / avatarUrl / signature / followed / mutual…），
      // 所以直接复用 normalizeUser 与渲染进程已有的 userCard。
      out.users = (r.userprofiles || []).map(normalizeUser);
      out.count = r.userprofileCount || 0;
    }
    return out;
  }

  // ================= artist / album =================

  async artistSongs(id, limit = 50, offset = 0) {
    if (limit && typeof limit === 'object') {
      offset = limit.offset || 0;
      limit = limit.limit || 50;
    }
    const j = await this.tryGet('/api/v1/artist/songs', { id, limit, offset, order: 'hot' });
    return (j.songs || []).map(normalizeSong);
  }

  /**
   * 歌手**全部**作品（分页）。
   *
   * 与上面的 `artistSongs` 是同一条接口，区别只在「要第几页」：桌面歌手页的
   * 「全部歌曲」得能一路翻到底（有的歌手 2500+ 首），所以这里把服务端的
   * `total` / `more` 一起带回去，界面才能画「已加载 200 / 共 2573 首」。
   * 顺序仍用 `hot`，与「热门歌曲」同一个口径，第一页就是热歌。
   */
  async artistAllSongs(id, limit = 100, offset = 0) {
    const j = await this.tryGet('/api/v1/artist/songs', { id, limit, offset, order: 'hot' });
    const songs = (j.songs || []).map(normalizeSong);
    return {
      songs,
      total: Number.isFinite(j.total) ? j.total : songs.length,
      more: j.more === undefined ? songs.length >= limit : !!j.more,
    };
  }

  /**
   * 音乐云盘列表（用户 m05071 第④点）。
   *
   * 走 `/api/cloud/get`：实测 `limit` / `offset` / `all` 三个参数都认，返回
   * `{ data, count, size, maxSize, hasMore }` —— `count` 是云盘里一共几首、
   * `size` / `maxSize` 是已用 / 总容量字节数，云盘页的头部统计就靠它们。
   *
   * `data[]` 的每一项是云盘记录（`songId` / `songName` / `artist` / `album` /
   * `fileSize` / `bitrate` / `simpleSong`），`simpleSong` 里是完整的歌曲对象，
   * 所以优先用它归一化；万一服务端没给，就按记录里的字段拼一个，至少能显示、
   * 能播（`id` 就是 `songId`，播放走正常取流接口）。
   */
  async cloudSongs(limit = 100, offset = 0) {
    if (limit && typeof limit === 'object') {
      offset = limit.offset || 0;
      limit = limit.limit || 100;
    }
    const j = await this.tryGet('/api/cloud/get', { limit, offset });
    const list = Array.isArray(j.data) ? j.data : [];
    const songs = list.map((it) => {
      if (it.simpleSong && it.simpleSong.id) {
        const s = normalizeSong(it.simpleSong);
        // 云盘记录上的文件信息比歌曲本身更准（用户上传的是什么就是什么）
        s.cloudSize = it.fileSize || 0;
        s.cloudBitrate = it.bitrate || 0;
        s.cloudAddTime = it.addTime || 0;
        return s;
      }
      return {
        id: it.songId,
        name: it.songName || it.fileName || '',
        artists: [{ id: 0, name: it.artist || '未知歌手' }],
        artistText: it.artist || '未知歌手',
        album: { id: 0, name: it.album || '' },
        albumName: it.album || '',
        duration: it.songId ? 0 : 0,
        cover: it.album?.picUrl || '',
        cloudSize: it.fileSize || 0,
        cloudBitrate: it.bitrate || 0,
        cloudAddTime: it.addTime || 0,
      };
    });
    return {
      songs,
      count: Number.isFinite(j.count) ? j.count : songs.length,
      size: Number(j.size) || 0,
      maxSize: Number(j.maxSize) || 0,
      more: j.hasMore === undefined ? songs.length >= limit : !!j.hasMore,
    };
  }

  async album(id) {
    const j = await this.tryGet('/api/v1/album/' + id);
    return {
      id: j.album?.id,
      name: j.album?.name,
      cover: j.album?.picUrl,
      description: j.album?.description,
      artist: j.album?.artist?.name,
      publishTime: j.album?.publishTime,
      songs: (j.songs || []).map(normalizeSong),
    };
  }

  /** 歌手主页头部：头像、别名、关注状态与三个统计数字。 */
  async artistDetail(id) {
    const j = await this.tryGet('/api/artist/' + id);
    const a = j.artist || {};
    return {
      id: a.id || id,
      name: a.name || '',
      avatar: a.picUrl || a.img1v1Url || '',
      alias: a.alias || [],
      followed: !!a.followed,
      albumSize: a.albumSize || 0,
      musicSize: a.musicSize || 0,
      mvSize: a.mvSize || 0,
    };
  }

  /** 歌手专辑列表。`/api/artist/<id>` 的 briefDesc 恒为空，简介必须走下面那个接口。 */
  async artistAlbums(id, limit = 30, offset = 0) {
    const j = await this.tryGet('/api/artist/albums/' + id, { limit, offset });
    return {
      albums: (j.hotAlbums || []).map((a) => ({
        id: a.id, name: a.name, cover: a.picUrl || a.blurPicUrl,
        artist: a.artist?.name, size: a.size, publishTime: a.publishTime,
      })),
      more: !!j.more,
    };
  }

  /** 歌手简介：`/api/artist/head/info/get` 才是正确来源（`/api/artist/<id>` 的 briefDesc 是空串）。 */
  async artistDesc(id) {
    const j = await this.tryGet('/api/artist/head/info/get', { id });
    const d = j.data || {};
    const a = d.artist || {};
    return {
      id: a.id || id,
      name: a.name || '',
      avatar: a.avatar || '',
      briefDesc: a.briefDesc || '',
      identities: a.identities || [],
      transNames: a.transNames || [],
      // 「演唱 566 / 作词 278 / 作曲 2813」这类身份统计
      expertises: (d.secondaryExpertIdentiy || []).map((e) => ({
        name: e.expertIdentiyName, count: e.expertIdentiyCount,
      })),
    };
  }

  /**
   * 关注 / 取关歌手。取关时 artistIds 必须一起带上，只给 artistId 会 400。
   *
   * 失败时不直接抛出：`-462` 会附带一整套安全验证参数，调用方要拿它去换二维码，
   * 而 tryPost 会把 payload 丢掉，所以这里显式 catch 并走 `followOutcome`。
   */
  async artistSub(id, sub = true) {
    try {
      const j = sub
        ? await this.post('/artist/sub', { artistId: id })
        : await this.post('/artist/unsub', { artistId: id, artistIds: JSON.stringify([id]) });
      return { ok: j.code === 200, code: j.code, message: j.message || '' };
    } catch (e) {
      return followOutcome(e, 'artist');
    }
  }

  /**
   * 关注 / 取关用户。
   *
   * weapi 的 `/user/follow/<id>` 对任何目标都只回 `code 250 关注异常`（同一
   * cookie 在浏览器里点关注是成功的），必须走 `interface.music.163.com` 的
   * App 方言：关注 `POST /api/user/follow/<uid>`、取关
   * `POST /api/user/delfollow/<uid>`，两者 body 都为空。
   *
   * 成功时响应体是一个完整的 user 对象（`user.followed` 为 true/false），
   * **没有 `code` 字段**；失败才返回 `{code:250,...}` 并由 `_parse` 抛出。
   *
   * `-462` 是账号级安全验证门，与请求本身无关（对照 NeteaseCloudMusicApi
   * 发同样的请求同样撞门），无法靠改 header / cookie / 方言绕过，唯一出路是
   * 让用户拿官方 App 扫一次验证二维码。故这里把它翻译成 `needVerify` 结果，
   * 由渲染层弹二维码，而不是抛一个用户无从下手的错误。
   */
  async userFollow(uid, follow = true) {
    const verb = follow ? 'follow' : 'delfollow';
    try {
      const j = await this.postApp(`/api/user/${verb}/${uid}`, {});
      const u = j.user || j;
      return { ok: true, followed: u && u.followed !== undefined ? !!u.followed : !!follow, user: u };
    } catch (e) {
      return followOutcome(e, 'user');
    }
  }

  /**
   * 用 `-462` 里带回的参数换一张安全验证二维码。
   *
   * `verify` 就是 `followOutcome` 抽出来的那包字段。二维码图片由网易云自己
   * 生成（CDN 上的 130x130 JPEG），内容是一条 `https://163cn.tv/...` 官方短链，
   * 用官方 App 扫码即完成手机号/短信步进验证。
   */
  async riskQr(verify = {}) {
    const j = await this.tryPost('/frontrisk/verify/getqrcode', {
      verifyConfigId: verify.verifyId,
      verifyType: verify.verifyType,
      token: verify.verifyToken,
      params: JSON.stringify({ event_id: verify.eventId, sign: verify.sign }),
      size: 150,
      // 这两个风控接口把成功写成字符串 `"200"`，必须宽松解析，否则成功被当失败抛出
    }, true);
    const d = j.data || {};
    if (!d.qrCode) {
      // 登录前风控**不签发**二维码：未登入时 getqrcode 一律回 `{"code":"301","message":"un login"}`。
      // 这时候别只丢一句「二维码获取失败」——服务端随 -462 已经给了可用的 H5 验证页，
      // 拿它当出口（和安卓端同一套处置，m45394）。
      const fallback = verify.verifyUrl || buildVerifyUrl(verify);
      if (fallback) {
        return { ok: true, qrCode: '', imageUrl: '', verifyUrl: fallback };
      }
      return { ok: false, code: j.code, message: j.message || j.msg || '二维码获取失败' };
    }
    return {
      ok: true,
      qrCode: d.qrCode,
      imageUrl: d.imageUrl || '',
      // 官方 H5 验证页：手机上直接打开也可以（与二维码等价）
      verifyUrl: buildVerifyUrl({ ...verify, qrCode: d.qrCode }),
    };
  }

  /** 轮询扫码结果。`status === 2`（或非 0 且非 1）视为已完成。 */
  async riskQrStatus(qrCode) {
    const j = await this.tryPost('/frontrisk/verify/qrcodestatus', { qrCode }, true);
    const d = j.data || {};
    const status = d.qrCodeStatus;
    return {
      ok: j.code == 200,
      status: status == null ? -1 : Number(status),
      done: Number(status) >= 2,
      reason: d.detailReason || 0,
      code: j.code,
      message: j.message || j.msg || '',
    };
  }
}

/**
 * 拼官方 H5 安全验证页地址（`https://st.music.163.com/encrypt-pages?...`）。
 *
 * 两种情况都靠它：① 正常换到二维码后，把等价链接一并给出（用户手上只有这一台
 * 电脑时点开就能验证）；② 登录场景下风控根本不签发二维码（`getqrcode` 回
 * `301 un login`），这时链接就是唯一出口（m45394）。
 *
 * 参数里 `verifyToken` 可能是 JSON `null`，经 `optString` 之类会变成字面量
 * `"null"` 并骗过非空判断，所以这里统一挡掉。
 */
function buildVerifyUrl(verify = {}) {
  const clean = (v) => {
    const s = v == null ? '' : String(v);
    return s === 'null' || s === 'undefined' ? '' : s;
  };
  const token = clean(verify.verifyToken);
  const id = clean(verify.verifyId);
  const type = clean(verify.verifyType);
  const params = clean(verify.params) || JSON.stringify({
    event_id: clean(verify.eventId),
    sign: clean(verify.sign),
  });
  if (!token && !id) return '';
  const q = [];
  if (verify.qrCode) q.push(`qrCode=${encodeURIComponent(clean(verify.qrCode))}`);
  if (token) q.push(`verifyToken=${encodeURIComponent(token)}`);
  if (id) q.push(`verifyId=${encodeURIComponent(id)}`);
  if (type) q.push(`verifyType=${encodeURIComponent(type)}`);
  if (params) q.push(`params=${encodeURIComponent(params)}`);
  // 服务端 302 到 http:// 的下载页会被拦，统一 https。
  return 'https://st.music.163.com/encrypt-pages' + (q.length ? '?' + q.join('&') : '');
}

/**
 * 把关注类接口的异常翻译成统一结果。
 *
 * `-462`（账号级安全验证门）会被抽成 `needVerify` + 一包 `verify` 参数，供
 * `riskQr()` 换二维码；其余错误原样抛出，交由上层 toast。
 */
function followOutcome(e, kind) {
  const payload = e && e.payload;
  const d = (payload && payload.data) || null;
  if (e && e.code === -462 && d && d.verifyToken) {
    return {
      ok: false,
      needVerify: true,
      code: -462,
      message: e.message || '需要安全验证',
      kind,
      verify: {
        verifyType: d.verifyType,
        verifyId: d.verifyId,
        verifyToken: d.verifyToken,
        blockText: d.blockText || '',
        eventId: (d.params && d.params.event_id) || '',
        sign: (d.params && d.params.sign) || '',
        // 服务端随 -462 直接给的验证页（可能没有）；登录场景下这是唯一出口。
        verifyUrl: d.url || '',
      },
    };
  }
  throw e;
}

/**
 * 把登录接口的异常翻译成统一结果。
 *
 * 与 [followOutcome] 同一套：`-462` 抽成 `needVerify` + 一包 `verify` 参数，
 * 供 `riskQr()` 换二维码；其余错误照旧抛出（密码错、限流等）。
 */
function loginOutcome(e) {
  const payload = e && e.payload;
  // 有的接口把安全验证参数放在 `data` 里，有的直接摊在顶层 —— 两个形状都认，
  // 否则用户只会看到一句「请确认是否本人账号」，而弹窗（换二维码那条路）不出现。
  const d = (payload && (payload.data || payload)) || null;
  if (e && e.code === -462 && d && d.verifyToken) {
    return {
      ok: false,
      needVerify: true,
      code: -462,
      message: e.message || '需要安全验证',
      kind: 'login',
      verify: {
        verifyType: d.verifyType,
        verifyId: d.verifyId,
        verifyToken: d.verifyToken,
        blockText: d.blockText || '',
        eventId: (d.params && d.params.event_id) || '',
        sign: (d.params && d.params.sign) || '',
        // 服务端随 -462 直接给的验证页（可能没有）；登录场景下这是唯一出口。
        verifyUrl: d.url || '',
      },
    };
  }
  throw e;
}

// ================= normalizers =================

function normalizePlaylist(p) {
  return {
    id: p.id,
    name: p.name,
    cover: p.coverImgUrl || p.picUrl,
    trackCount: p.trackCount,
    playCount: p.playCount,
    specialType: p.specialType,
    subscribed: p.subscribed,
    creator: p.creator ? { id: p.creator.userId, name: p.creator.nickname, avatar: p.creator.avatarUrl } : null,
    description: p.description || '',
    updateTime: p.updateTime,
  };
}

/**
 * v6 内联的 tracks 是不是被截断了。
 *
 * 注意判据是 trackCount 而不是 trackIds.length：v6 对别人的歌单只内联 20 条，
 * 但 trackIds 一直是全量 —— 拿 trackIds 当分母会得出「已经齐了」的错结论。
 * 另外 trackCount 偶尔会比实际少（歌单被删歌之后没刷新），所以只要内联的条数
 * 少于 trackCount 就补；补完仍然少也不循环（补全只做一次）。
 */
function shouldPage(pl, have) {
  const total = pl.trackCount || 0;
  return total > have;
}

/**
 * 把接口里那个 `cd` 拆成「碟号 + 碟名原文」。
 *
 * 官方客户端的 TPOS 帧就写这两者的组合，而且**两种形状都原样照抄**：
 *   - `cd = "01"`               → TPOS `01`
 *   - `cd = "disc1 万籁拂旧尘"` → TPOS `disc1 万籁拂旧尘`
 * 所以这里除了算一个整数碟号，还要把原文留一份给 `id3.js` 直接用。
 *
 * 为什么不能只留整数：`Number("disc1 万籁拂旧尘")` 是 NaN，
 * `Number("01")` 是 1 —— 前者会让 TPOS 整帧被跳过（碟号 0 = 未知），
 * 后者恰好对。用户是拿资源管理器「详细信息 → 集的一部分」逐项比的，
 * 少了这一行一眼就能看出来。
 *
 * @param {*} cd 接口原值（字符串或数字，也可能没有）
 * @returns {{trackNo?: number, discNo: number, discText: string}}
 */
function discFields(cd) {
  const raw = cd == null ? '' : String(cd).trim();
  if (!raw) return { discNo: 0, discText: '' };
  // `disc1 万籁拂旧尘` / `1` / `01` 都能抠出前导数字
  const m = /^(?:disc)?\s*(\d+)/i.exec(raw);
  const n = m ? Number(m[1]) : 0;
  // 纯数字（`01` / `1`）不留原文 —— 那种情况 TPOS 要补两位，由 id3.js 拼。
  // 带碟名的才留，且留**完整原文**（连 `disc1 ` 前缀一起），官方就是那么写的。
  const hasName = /[^\d\s]/i.test(raw.replace(/^disc\s*\d+\s*/i, ''));
  return { discNo: n || 0, discText: hasName ? raw : '' };
}

/** Collapse the several song shapes the API returns into one. */
function normalizeSong(s) {
  if (!s) return null;
  const album = s.al || s.album || {};
  const artists = s.ar || s.artists || [];
  return {
    id: s.id,
    name: s.name,
    // v6 playlist rows carry `tns`; search results carry `alia`
    alias: s.alia || s.tns || [],
    cover: album.picUrl || s.picUrl || '',
    // `picId` 是封面在 CDN 上的 docId（写 ID3 的 albumPicDocId 用）。它常是 18 位大数，
    // 走 Number 会丢精度，所以优先留字符串形态（`picId_str`，或接口本就给字符串时）。
    album: {
      id: album.id,
      name: album.name || '',
      picIdStr: album.picId_str || (typeof album.picId === 'string' ? album.picId : ''),
    },
    artists: artists.map((a) => ({ id: a.id, name: a.name })),
    artistText: artists.map((a) => a.name).join('/'),
    duration: s.dt || s.duration || 0,
    fee: s.fee,
    // 每日推荐每首歌会带一句推荐理由（"超75%人播放" / "NO.15 飙升榜"），
    // 其它接口没有这个字段，所以这里取到空串即可。
    reason: s.recommendReason || s.reason || '',
    // st === -200 means the track is unavailable in this region/account
    unavailable: s.st === -200 || !!s.noCopyrightRcmd,
    mvid: s.mv || 0,
    // 音轨号 / 碟号：下载时写进 ID3 的 TRCK / TPOS（用户 m07048 第④点）。
    // 官方客户端下的文件带这两帧，我们原来只有 TSSE，拷进别的播放器就丢了
    // 「第几首」。字段名是 `no` / `cd`，缺省 0 表示未知，未知时不写帧。
    //
    // `cd` 有两种形状，**不能一把 Number() 了事**（用户 m15041 那轮的真 bug）：
    //   - 单碟专辑：`"01"`（字符串数字）→ 碟号 1，TPOS 写 `01`
    //   - 多碟合集：`"disc1 万籁拂旧尘"`（碟号 + 碟名）→ 碟号 1，
    //     TPOS **原文照抄**成 `disc1 万籁拂旧尘`
    // 原来只做了 `Number(s.cd)`，第二种直接得 NaN → 0，于是 TPOS 整帧不写，
    // 官方 app 下的同名文件在资源管理器「详细信息」里比我们多一行「集的一部分」。
    trackNo: Number(s.no) || 0,
    // 两个详情接口的字段名不一样：`/api/v3/song/detail` 叫 `cd`，
    // 老版 `/api/song/detail` 叫 `disc`（实测同一首歌两边的值完全相同）。
    ...discFields(s.cd != null ? s.cd : s.disc),
    privilege: s.privilege ? { fee: s.privilege.fee, st: s.privilege.st, pl: s.privilege.pl } : null,
  };
}

function normalizeComment(c) {
  return {
    id: c.commentId,
    content: c.content,
    time: c.time,
    timeStr: c.timeStr,
    likedCount: c.likedCount,
    liked: !!c.liked,
    user: c.user
      ? { id: c.user.userId, name: c.user.nickname, avatar: c.user.avatarUrl, vip: c.user.vipType }
      : null,
    replied: c.beReplied?.length
      ? { user: c.beReplied[0].user?.nickname, content: c.beReplied[0].content }
      : null,
    replyCount: c.replyCount || 0,
  };
}

/** 播客电台。字段来自 `program.radio`（`/api/djradio/detail` 是 404）。 */
function normalizeRadio(r) {
  const dj = r.dj || {};
  return {
    id: r.id,
    name: r.name || '',
    cover: r.picUrl || r.picURL || '',
    desc: r.desc || '',
    programCount: r.programCount || 0,
    subCount: r.subCount || 0,
    category: r.category || '',
    categoryId: r.categoryId || 0,
    // 电台主理人，播客页显示成"主播"
    dj: dj.userId ? { id: dj.userId, name: dj.nickname || '', avatar: dj.avatarUrl || '' } : null,
  };
}

/**
 * 播客节目。节目本身不能直接播放，真正的音源是 `mainSong.id`，
 * 所以这里既保留节目信息（标题/时长/封面/简介），又把 mainSong 归一化成
 * 一个普通 song 对象挂在 `song` 上，播放列表直接用它即可。
 *
 * 注意 `mainSong` 里没有 `dt`，时长在节目级 `duration` 上；封面在
 * `coverUrl`（mainSong.album.picUrl 往往是占位图）。
 */
function normalizeProgram(p) {
  const song = normalizeSong(p.mainSong);
  const radio = p.radio ? normalizeRadio(p.radio) : null;
  const cover = p.coverUrl || p.blurCoverUrl || (song && song.cover) || '';
  if (song) {
    // 节目封面比 mainSong 的专辑图更准，用节目封面覆盖
    song.cover = cover;
    song.duration = p.duration || song.duration || 0;
    song.programId = p.id;
    // 主播当作"歌手"展示，点进去不是歌手页，所以把 id 归零交给渲染层识别
    song.artists = radio && radio.dj
      ? [{ id: 0, name: radio.dj.name }]
      : [{ id: 0, name: radio ? radio.name : '播客' }];
    song.artistText = song.artists.map((a) => a.name).join('/');
    song.album = { id: 0, name: radio ? radio.name : '' };
  }
  return {
    id: p.id,
    name: p.name || '',
    cover,
    duration: p.duration || 0,
    desc: p.description || p.programDesc || '',
    createTime: p.createTime || 0,
    listenerCount: p.listenerCount || 0,
    serialNum: p.serialNum || 0,
    radio,
    song,
  };
}

function normalizeUser(u) {
  return {
    id: u.userId,
    name: u.nickname,
    avatar: u.avatarUrl,
    signature: u.signature || '',
    gender: u.gender,
    vipType: u.vipType || 0,
    follows: u.follows || 0,
    followeds: u.followeds || 0,
    eventCount: u.eventCount || 0,
    playlistCount: u.playlistCount || 0,
    followed: !!u.followed,
    mutual: !!u.mutual,
  };
}

module.exports = { Netease, QUALITY, COMMENT_TYPE };
