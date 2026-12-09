'use strict';
/**
 * 网页会话桥（WebSession）—— 让**真正的浏览器内核**替我们发那几个「只认网页会话」
 * 的请求，而不是由主进程伪造请求头。
 *
 * ## 为什么要这么做
 *
 * 「验证码是 4 位还是 6 位」不是接口参数决定的，是服务端按**这次请求所处的会话风险档**
 * 决定的。我们原来的做法（`api/client.js` 里 `ensureVisitor()` + `os=pc` + 自己拼
 * Referer/UA）解决了「像网站」，但服务端还看浏览器环境本身：`sDeviceId`、`ntes_utid`、
 * `WM_NI`、`WM_NIKE`、`__snaker__id` 这些 cookie **只有页面里的 JS 跑起来才会生成**，
 * 主进程算不出来；再加上 TLS/JA3 指纹、页面内那一层 weapi 加密，才会被判成「网页会话」。
 *
 * 实测（`_probe/probe-bridge.cjs`）：同一条 `/weapi/sms/captcha/sent`，
 * 页面里由网页自己发 → `{"code":200,"data":true}`；
 * 主进程拿同一份 cookie 直发 → `406 操作频繁`。
 *
 * ## 怎么用
 *
 * 一个**隐藏的 BrowserWindow** 加载 `https://music.163.com/`，等页面自己的 JS 把指纹写齐，
 * 之后所有请求都用 `webContents.executeJavaScript` 在**页面上下文**里 `fetch` 发出 ——
 * cookie、UA、Referer、Origin、TLS 全由 Chromium 自己处理，和用户手动在网页上点一样。
 *
 * 窗口用固定的 `persist:` 分区，指纹 cookie 会落在磁盘上，重启后还是同一个访问者
 * （每次新建访客反而更容易被风控）。分区目录放在应用自己的 data 目录下，随成品目录走。
 */
const { BrowserWindow, session } = require('electron');

const HOME = 'https://music.163.com/';
/** 固定分区名：指纹 cookie 落盘，重启后还是同一个访问者（每次新建访客更容易被风控）。 */
const PARTITION = 'persist:netease-web-session';

/** 桌面 Chrome 的 UA —— 移动 UA 会被导去 m 站，那个页面没有首页那套 API 层。 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class WebSession {
  constructor() {
    this.win = null;
    this.ready = null;
    this.generation = 0;
    /** ready 之后页面是否还活着（窗口被关掉就要重建）。 */
    this.alive = false;
  }

  /** 拿（必要时创建）隔离会话。 */
  _session() {
    return session.fromPartition(PARTITION);
  }

  /**
   * 打开隐藏窗口并等页面把指纹写齐。
   *
   * 只做一次；并发调用共享同一个 Promise。窗口被销毁后（`closed`）下次调用会重建。
   */
  async _ensure() {
    if (this.ready) return this.ready;
    const generation = this.generation;
    const task = this._boot(generation);
    this.ready = task;
    try {
      return await task;
    } catch (e) {
      if (this.ready === task) {
        this.ready = null;
        const failedWindow = this.win;
        this.win = null;
        this.alive = false;
        if (failedWindow && !failedWindow.isDestroyed()) {
          try { failedWindow.destroy(); } catch { /* ignore */ }
        }
      }
      throw e;
    } finally {
      if (this.ready === task && generation !== this.generation) this.ready = null;
    }
  }

  async _boot(generation = this.generation) {
    const active = () => generation === this.generation;
    // 这个后台会话必须直连。
    //
    // 踩过的坑：Windows 的「系统代理 / PAC」对 Electron 是全局生效的。用户机器上
    // 只要挂着一条连不通的代理（实测 PAC 指向 `PROXY 127.0.0.1:11299`，端口没人
    // 监听），官方页面会先吃 `ERR_PROXY_CONNECTION_FAILED` 再自己重试 —— 首屏从
    // 3 秒变成 55 秒，用户看到的就是「点获取验证码一直转圈」。music.163.com 本来
    // 就在国内，直连最快也最稳。
    try { await session.fromPartition(PARTITION).setProxy({ mode: 'direct' }); } catch { /* ignore */ }
    if (!active()) return null;

    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      show: false,
      skipTaskbar: true,
      // 不参与「窗口全关就退出」的计数：这是个纯后台窗口。
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setUserAgent(UA);
    // 页面里的 404 之类不要去弹系统对话框。
    win.webContents.on('will-prevent-unload', (e) => e.preventDefault());

    this.win = win;
    this.alive = true;
    win.on('closed', () => {
      if (this.win !== win) return;
      this.alive = false;
      this.win = null;
      this.ready = null;
    });

    const loaded = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      win.webContents.once('did-finish-load', () => done(true));
      win.webContents.once('did-fail-load', (_e, code) => { if (code !== -3) done(false); });
      win.loadURL(HOME).catch(() => done(false));
      setTimeout(() => done(false), 30000);
    });

    if (!active() || win.isDestroyed()) {
      if (!win.isDestroyed()) { try { win.destroy(); } catch { /* ignore */ } }
      throw new Error('网页会话已关闭');
    }

    if (!loaded) {
      // 页面没起来也把窗口留着：下次调用会重试 loadURL，而不是重建整个会话
      // （重建会丢 cookie，反而更差）。
      try { win.loadURL(HOME).catch(() => {}); } catch { /* ignore */ }
      throw new Error('网页会话没能打开（当前网络访问不了 music.163.com）');
    }

    // 首页是 SPA：`did-finish-load` 之后还要等它把 WM_NI / sDeviceId 那批指纹写完。
    await this._waitForFingerprint(12000);
    if (!active() || win.isDestroyed()) {
      if (!win.isDestroyed()) { try { win.destroy(); } catch { /* ignore */ } }
      throw new Error('网页会话已关闭');
    }
    return win;
  }

  /**
   * 等页面自己吐出指纹 cookie。
   *
   * 判据用 `sDeviceId` —— 它由页面里的设备指纹脚本写入，最晚出现；
   * `__csrf` 需要额外访问 /discover，这里不强求。
   */
  async _waitForFingerprint(timeoutMs) {
    const ses = this._session();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let names = [];
      try {
        const list = await ses.cookies.get({ domain: '.music.163.com' });
        names = list.map((c) => c.name);
      } catch { /* transient */ }
      if (names.includes('sDeviceId') && names.includes('NMTID')) return names;
      await new Promise((r) => setTimeout(r, 400));
    }
    return [];
  }

  /**
   * 在页面上下文里跑一段 JS，返回它的结果。
   *
   * `timeoutMs` 到点就抛 —— 上层（发码按钮）不能因为网页卡住一直转圈。
   */
  async run(code, { timeoutMs = 20000 } = {}) {
    const win = await this._ensure();
    if (!win || win.isDestroyed()) throw new Error('网页会话已关闭，请重试');
    let timer = null;
    const timeout = new Promise((_res, rej) => {
      timer = setTimeout(() => rej(new Error('网页会话超时')), timeoutMs);
    });
    try {
      return await Promise.race([
        win.webContents.executeJavaScript(code, true),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 用**网页自己的请求层**调一个接口 —— 逐字对应网页里那行 JS。
   *
   * 网页登录弹窗点「获取验证码」执行的就是：
   *
   *     this.S6S.yf6C({ data: { isBindPhone:false, cellphone, ctcode } })
   *       → p4C.A6T("captcha-send")            // url: '/api/sms/captcha/sent'
   *       → t8i.bc4q('/api/sms/captcha/sent', { data, onload, onerror })
   *
   * `bc4q` 是 NEJ 的请求入口，首页那段 `var GEnc = true; t8i.bc4q = redefine(...)`
   * 已经把 `/api/...` 自动改写成 `/weapi/...` 并由**页面自己**做 weapi 加密、
   * 注入 `csrf_token`。所以调它就等于复刻网页那一击，连参数拼装都不用我们管。
   *
   * 为什么不搬字符串：`bc4q` 不是自包含函数，它挂在页面的 `NEJ` 运行时上；把这段
   * 代码复制到主进程只会得到一个 `NEJ is not defined`。正确做法是让它在页面里跑。
   *
   * @param {string} path 网页里的原始地址，例如 `/api/sms/captcha/sent`
   * @param {object} data 请求体（网页传什么就传什么）
   * @returns {Promise<object|null>} 服务端 JSON；请求层不在 / 超时返回 null
   */
  async callApi(path, data = {}, opts = {}) {
    const slot = 's' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
    const js = `(function(){
      try{
        var N = window.NEJ;
        if (!N) return 'NO-NEJ';
        var j = N.P('nej.j');
        if (!j || typeof j.bc4q !== 'function') return 'NO-bc4q';
        window.__nlprobe = window.__nlprobe || {};
        window.__nlprobe['${slot}'] = null;
        j.bc4q(${JSON.stringify(path)}, {
          method: 'post',
          data: ${JSON.stringify(data)},
          onload: function(r){
            var s;
            try { s = (typeof r === 'string') ? r : JSON.stringify(r); } catch(e){ s = String(r); }
            window.__nlprobe['${slot}'] = { ok: true, text: s };
          },
          onerror: function(e){
            var s;
            try { s = JSON.stringify(e); } catch(x){ s = String(e); }
            window.__nlprobe['${slot}'] = { ok: false, text: s };
          }
        });
        return 'sent';
      }catch(e){ return 'THROW ' + e.message; }
    })()`;

    const kicked = await this.run(js, opts);
    if (kicked !== 'sent') return null;

    const pollJs = `(function(){
      var v = window.__nlprobe && window.__nlprobe['${slot}'];
      return v ? JSON.stringify(v) : '';
    })()`;
    const deadline = Date.now() + (opts.timeoutMs || 20000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 240));
      let raw = null;
      try { raw = await this.run(pollJs, { timeoutMs: 10000 }); } catch { continue; }
      if (!raw) continue;
      let box;
      try { box = JSON.parse(raw); } catch { continue; }
      if (!box || box.text == null) continue;
      try { return JSON.parse(box.text); } catch { return { raw: box.text, code: -1 }; }
    }
    return null;
  }

  /**
   * 取网页登录前那个 `checkToken`（易盾 Watchman 设备令牌）。
   *
   * 网页登录弹窗点「登录」时走的不是「直接提交手机号+验证码」，中间还有一步：
   *
   *     l2G.vX0G(this.jd4s)              // nm.x.vX0G
   *       → window.WM.getToken('0b0cdd23ed1144a0b78de049edc09824', cb)
   *
   * 拿到的串塞进 `Ar6d.checkToken` 再提交；`GDegradeConfig.degradeLogin` 为真时
   * 网页才跳过它。这个令牌是**设备指纹**，只有页面里的 Watchman SDK 能算，客户端
   * 伪造不了 —— 少了它，服务端看到的就是一次「没有设备信息」的登录。
   *
   * 失败（WM 没加载 / 超时）返回空串：和网页的降级路径一致，仍然可以提交。
   */
  async getCheckToken(opts = {}) {
    const slot = 't' + Date.now().toString(36);
    const js = `(function(){
      try{
        var N = window.NEJ;
        if (!N) return 'NO-NEJ';
        var x = N.P('nm.x');
        window.__nltok = window.__nltok || {};
        window.__nltok['${slot}'] = null;
        // WM 不在就先把它加载起来（网页也是按需 kb4u 的）
        if (!window.WM && x && typeof x.kb4u === 'function') x.kb4u();
        if (!window.WM || typeof window.WM.getToken !== 'function') return 'NO-WM';
        // 和网页登录弹窗用的是同一个 productNumber
        window.WM.getToken('0b0cdd23ed1144a0b78de049edc09824', function(t){
          window.__nltok['${slot}'] = String(t || '');
        });
        return 'sent';
      }catch(e){ return 'THROW ' + e.message; }
    })()`;

    // WM 的 SDK 可能要现拉，给一次重试。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let kicked = null;
      try { kicked = await this.run(js, opts); } catch { kicked = null; }
      if (kicked === 'sent') break;
      if (attempt === 1) return '';
      await new Promise((r) => setTimeout(r, 2500));
    }

    const pollJs = `(function(){
      var v = window.__nltok && window.__nltok['${slot}'];
      return v == null ? '' : String(v);
    })()`;
    const deadline = Date.now() + (opts.tokenTimeoutMs || 9000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      let tok = null;
      try { tok = await this.run(pollJs, { timeoutMs: 8000 }); } catch { continue; }
      if (tok && tok.length > 20) return tok;
    }
    return '';
  }

  /**
   * 在页面上下文里 POST 一个表单到 music.163.com。
   *
   * 只在 [callApi] 不可用时兜底（例如页面版本变了、NEJ 请求层被换掉）。
   *
   * @param {string} url 完整地址（含 query）
   * @param {string} body `application/x-www-form-urlencoded` 的正文
   * @returns {Promise<{status:number, json:object|null, text:string}>}
   *
   * 为什么在页面里 fetch 而不是主进程 net.request：cookie、TLS 指纹、Origin、Referer
   * 都由 Chromium 按「这是本站页面自己发的请求」处理，服务端看到的和用户点网页一致。
   */
  async postForm(url, body, opts = {}) {
    const payload = JSON.stringify({ url, body: String(body) });
    const code = `(async () => {
      const req = ${payload};
      try {
        const r = await fetch(req.url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: req.body,
        });
        const text = await r.text();
        return JSON.stringify({ status: r.status, text: text });
      } catch (e) {
        return JSON.stringify({ status: -1, text: String((e && e.message) || e) });
      }
    })()`;
    const raw = await this.run(code, opts);
    let out;
    try {
      out = JSON.parse(raw);
    } catch {
      throw new Error('网页会话返回了无法解析的结果');
    }
    let json = null;
    try { json = JSON.parse(out.text); } catch { /* 非 JSON：调用方看 text */ }
    return { status: out.status, json, text: out.text };
  }

  /** 读会话里当前的 cookie（`name -> value`），登录成功后要把 MUSIC_U 收进主 jar。 */
  async cookies() {
    const ses = this._session();
    const list = await ses.cookies.get({ domain: '.music.163.com' });
    const out = {};
    for (const c of list) out[c.name] = c.value;
    return out;
  }

  /** 把主进程 jar 里的 cookie 灌进网页会话（例如用户粘贴 Cookie 登录后，网页那边也该是登录态）。 */
  async importCookies(cookieString) {
    const ses = this._session();
    const now = Math.floor(Date.now() / 1000);
    for (const part of String(cookieString || '').split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const name = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      if (!name) continue;
      try {
        await ses.cookies.set({
          url: HOME,
          name,
          value,
          domain: '.music.163.com',
          path: '/',
          secure: true,
          httpOnly: false,
          expirationDate: now + 365 * 24 * 3600,
        });
      } catch { /* 个别字段被拒不影响其它 */ }
    }
  }

  /** 关掉隐藏窗口（退出时调用，避免留下孤儿进程）。 */
  destroy() {
    this.generation++;
    this.alive = false;
    this.ready = null;
    const w = this.win;
    this.win = null;
    if (w && !w.isDestroyed()) {
      try { w.destroy(); } catch { /* ignore */ }
    }
  }
}

module.exports = { WebSession, WEB_SESSION_UA: UA, WEB_SESSION_PARTITION: PARTITION };
