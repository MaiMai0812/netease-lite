'use strict';
/**
 * 网页登录窗口 —— **直接把网页端登录页搬进软件**。
 *
 * ## 为什么必须是「真网页」，而不是再拼一次请求
 *
 * 用户实测（2026-10）：同一个出口、同一时刻，
 *   - 网页登录页点「获取验证码」→ 收到 **6 位**验证码，从没出现过 `406`
 *   - 客户端自己发码 → 收到 **4 位**验证码，而且「只有 4 位那个会报操作频繁」
 *
 * 这说明 4 位 / 6 位是**两条不同的发码通道**，并不是「同一通道按风险给不同长度」：
 * 4 位那条是给旧客户端 / 非网页会话用的降级通道，额度极小，所以动不动就
 * `406 操作频繁`；6 位那条是网页登录页走的通道，带完整的人机验证（易盾滑块）。
 *
 * 我们前面几轮试过把网页那几条请求「照抄」进客户端（`bc4q`、weapi 加密、补
 * `sDeviceId` 等指纹、拿 `checkToken`），结果仍然落在 4 位通道 —— 因为网页弹窗
 * 在发码**之前**会先跑一遍易盾人机验证，那个验证过程（滑块 / 点选）产生的凭据
 * 混在请求里，靠拼参数复刻不出来。
 *
 * 所以这里不再复刻：**开一个真浏览器窗口，加载网易云自己的登录页**，让用户
 * 就在那上面点。滑块出来了就由用户自己拖 —— 我们不去绕，也不去伪造。
 *
 * ## 登录态怎么回来
 *
 * 网页登录成功后 `MUSIC_U` 落在窗口自己的会话里，这里把整段 cookie 交给主进程
 * （`auth:webLoginDone`），主进程 `ne.setCookieString()` 之后与原生登录完全等价。
 *
 * 窗口用的是**独立分区**（`persist:netease-web-login`），和发码桥
 * （`persist:netease-web-session`）分开：登录页那套 cookie 只服务这一次登录，
 * 不会把主会话的指纹搅乱。
 */
const { BrowserWindow, session } = require('electron');

const LOGIN_URL = 'https://music.163.com/#/login';
const PARTITION = 'persist:netease-web-login';const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class WebLoginWindow {
  /**
   * @param {object} opts
   * @param {Function} opts.onCookie 登录成功回调，参数是整段 cookie 字符串。
   * @param {Function} [opts.onClose] 窗口关闭回调（含用户手动关闭）。
   */
  constructor({ onCookie, onClose } = {}) {
    this.onCookie = onCookie || (() => {});
    this.onClose = onClose || (() => {});
    this.win = null;
    this.pollTimer = null;
    /** 防止「cookie 轮询」和「用户点完成」重复触发登录。 */
    this.done = false;
  }

  /** 打开窗口；已经开着就聚焦。 */
  open() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      this.win.focus();
      return this.win;
    }
    this.done = false;

    // 网页登录窗口也直连 —— 同一个理由：系统代理/PAC 一旦不通，Electron 会自己
    // 重试到 55 秒，页面白屏。音乐站本来就在国内。
    try { session.fromPartition(PARTITION).setProxy({ mode: 'direct' }); } catch { /* ignore */ }

    const win = new BrowserWindow({
      // 尺寸按网页登录页的实际排版定的：460 宽会把桌面版登录框挤成横向滚动条，
      // 1024 是那个页面设计时的基准宽度，滑块也能完整显示。
      width: 1024,
      height: 820,
      minWidth: 720,
      minHeight: 620,
      show: false,
      // 普通窗口（有标题栏）：用户要能拖滑块、能关掉，别做成无边框的怪东西。
      title: '网易云音乐 · 网页登录',
      backgroundColor: '#ffffff',
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 网页登录页在后台标签里会被降频，滑块动画会卡。
        backgroundThrottling: false,
      },
    });
    this.win = win;
    win.setMenuBarVisibility(false);
    win.webContents.setUserAgent(UA);

    // 让弹窗、target=_blank 都在本窗口里打开，不要甩给系统浏览器。
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        win.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });

    // 页面加载完后自动往「手机号登录」走一步：登录页默认是扫码视图，用户得点
    // 「选择其他登录模式」→ 勾选条款 → 「手机号登录/注册」共三步才能真正填号码。
    // 这里自动点前两步（切模式 + 勾条款），把用户直接送到手机号表单；
    // 人机验证（滑块）不代劳，原样留给用户。
    win.webContents.on('did-finish-load', () => {
      this._autoAdvance(0);
    });

    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      this._stopPoll();
      this.win = null;
      this.onClose();
    });

    win.loadURL(LOGIN_URL).catch(() => { /* 网络失败时页面自然报错 */ });

    // 登录成功不一定跳转（弹窗关掉、页面原地刷新都有），所以除了 URL 监听，
    // 还要定时看会话里有没有 MUSIC_U —— cookie 一定会出现。
    this._startPoll();
    return win;
  }

  _session() {
    return session.fromPartition(PARTITION);
  }

  /**
   * 把用户自动送到「手机号登录」表单。
   *
   * 网易云登录页默认显示扫码，要经过「选择其他登录模式」→ 勾选条款 →
   * 「手机号登录/注册」三步才见输入框。前两步纯导航，替用户点掉能省三次操作；
   * **第三步之后的人机验证不碰** —— 滑块必须由用户自己完成，那是服务端用来
   * 区分「人」和「脚本」的凭据，代劳等于绕过，也过不了。
   *
   * 每步都用「找到才点、找不到就停」，页面改版时最坏退化成用户自己点三次。
   */
  _autoAdvance(phase) {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (phase > 2) return;

    // 在顶层与所有同源 iframe 里跑同一段选择逻辑
    const js = `(function(){
      var phase = ${phase};
      function pick(doc){
        if (phase === 0) {
          // 「选择其他登录模式」
          var a = null;
          Array.prototype.forEach.call(doc.querySelectorAll('a,span,div'), function(n){
            if (a) return;
            var t = (n.textContent || '').trim();
            if (/^选择其他登录模式$/.test(t) && t.length < 20) a = n;
          });
          return a;
        }
        if (phase === 1) {
          // 同意条款的勾选框
          var c = doc.querySelector('input[type="checkbox"]');
          if (c && !c.checked) return c;
          return null;
        }
        // phase 2：「手机号登录/注册」
        var el = null;
        Array.prototype.forEach.call(doc.querySelectorAll('a'), function(n){
          if (el) return;
          var t = (n.textContent || '').trim();
          if (/手机号登录/.test(t) && t.length < 20) el = n;
        });
        return el;
      }
      function clickIn(doc){
        var el = pick(doc);
        if (!el) return false;
        var a = (el.closest && el.closest('a')) || el;
        a.click();
        return true;
      }
      if (clickIn(document)) return 'top';
      var ifr = document.querySelectorAll('iframe');
      for (var i = 0; i < ifr.length; i++) {
        try { if (ifr[i].contentDocument && clickIn(ifr[i].contentDocument)) return 'iframe' + i; } catch (e) {}
      }
      return 'none';
    })()`;

    win.webContents.executeJavaScript(js, true).then((where) => {
      if (where === 'none') return; // 这一步的点不到就别继续瞎点
      // 页面切视图有动画，给一点时间再点下一步
      setTimeout(() => this._autoAdvance(phase + 1), 1600);
    }).catch(() => { /* 页面跳转中，忽略 */ });
  }

  _startPoll() {
    this._stopPoll();
    this.pollTimer = setInterval(() => this._checkCookie(), 1200);
  }

  _stopPoll() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** 读会话 cookie，有 MUSIC_U 就回调一次并收工。 */
  async _checkCookie() {
    if (this.done) return;
    let list = [];
    try {
      list = await this._session().cookies.get({ domain: '.music.163.com' });
    } catch {
      return;
    }
    if (!list.some((c) => c.name === 'MUSIC_U' && c.value)) return;
    this.done = true;
    this._stopPoll();
    const str = list.map((c) => `${c.name}=${c.value}`).join('; ');
    this.close();
    this.onCookie(str);
  }

  /**
   * 「我已完成」按钮：用户自己确认登录好了。
   *
   * 比轮询更早生效：有些情况 cookie 会延迟写入，用户比轮询更清楚自己刚登进来。
   */
  async confirmManually() {
    if (!this.win || this.win.isDestroyed()) return { ok: false, message: '窗口已经关掉了' };
    let list = [];
    try {
      list = await this._session().cookies.get({ domain: '.music.163.com' });
    } catch {
      return { ok: false, message: '读不到登录状态，请稍后再试' };
    }
    const musicU = list.find((c) => c.name === 'MUSIC_U' && c.value);
    if (!musicU) {
      return { ok: false, message: '还没检测到登录态 —— 请先在网页里把手机号和验证码填完并点「登录」' };
    }
    this.done = true;
    this._stopPoll();
    const str = list.map((c) => `${c.name}=${c.value}`).join('; ');
    this.close();
    this.onCookie(str);
    return { ok: true };
  }

  /** 换一个「全新访客」：清掉这个分区的存储再重新打开（人机验证卡住时用）。 */
  async reset() {
    try { await this._session().clearStorageData(); } catch { /* ignore */ }
    try { await this._session().clearCache(); } catch { /* ignore */ }
    if (this.win && !this.win.isDestroyed()) {
      this.done = false;
      this.win.loadURL(LOGIN_URL).catch(() => {});
      this._startPoll();
    } else {
      this.open();
    }
    return { ok: true };
  }

  close() {
    this._stopPoll();
    const w = this.win;
    this.win = null;
    if (w && !w.isDestroyed()) {
      try { w.close(); } catch { /* ignore */ }
    }
  }

  isOpen() {
    return !!(this.win && !this.win.isDestroyed());
  }
}

module.exports = { WebLoginWindow, WEB_LOGIN_PARTITION: PARTITION, WEB_LOGIN_URL: LOGIN_URL };
