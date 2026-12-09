'use strict';
/**
 * 网页登录驱动（B 方案）—— 在隐藏窗口里跑官方登录页，界面搬进我们自己的 UI。
 *
 * ## 为什么是「主世界 + webFrameMain」，而不是 CDP isolated world
 *
 * 早期版本用 CDP：`Page.getFrameTree` 拿 frameId → `Page.createIsolatedWorld`
 * → `Runtime.evaluate` 读写 DOM。功能上没问题（同源策略对它无效），但实测有
 * 两个致命毛病，合起来就是用户 m13804 报的那句话
 * 「输入手机号点获取验证码，卡「发送中」很久，最后提示官方页面没找到手机号输入框」：
 *
 *  1. **慢**。冷窗口刚建好、页面还在导航的时候，`Page.enable` / `Page.getFrameTree`
 *     会**整条不返回**，只能靠超时兜底。实测连发 4 次每次 5 秒全空转 = 20 秒，
 *     而页面静止之后同一条命令 0~26ms 就回来（_probe/probe-cold-cdp.log）。
 *  2. **一次超时之后永久堵死**。`Promise.race` 只是我这边不等了，那条
 *     `sendCommand` 在 Chromium 里还挂着；后面的每一条新命令都排它后面，于是
 *     `Page.getFrameTree` 连续 30 次全部超时（同上日志第 2 轮 `nulls=30`），
 *     `_resolveFormFrame()` 再也认不到 frame —— 表单明明在页面上，我们却报
 *     「没找到手机号输入框」。
 *
 * 换成的这条路完全不碰 CDP：
 *
 *  - frame 发现：`webContents.mainFrame.framesInSubtree`（同步、O(1) 级）
 *  - DOM 读写：`webFrameMain#executeJavaScript()`（在自己 frame 的主世界里跑）
 *  - 点按钮：页面内 `el.click()`（实测这三步的入口都只监听普通 click）
 *
 * 实测冷启动整条链 6.1 秒（_probe/probe-fm7.log：480ms 认出外壳、2.8 秒登录卡片
 * 渲染完、3.9 秒表单 frame 就位、6.1 秒「30秒后重发」），旧路径 70 秒起步。
 *
 * CDP 只剩一件事：**滑块拖动的真实鼠标事件**。易盾只认 `isTrusted` 的指针事件，
 * 而那些事件必须写进隐藏窗口；这条路径由 UI 的 `drivePointer` 触发，一次拖动
 * 几十个事件，不参与「等页面就绪」的时序，所以不会被上面的问题咬到。
 *
 * ## 界面怎么搬
 *
 * 我们自己的 UI 画输入框与按钮；每次操作后向驱动要一次 `probe`：
 *   - `hasPhone / hasCode / hasSend` 决定该显示什么；
 *   - `captcha.shown` 给出**易盾弹层在那个 frame 里的矩形**，UI 据此在对应
 *     位置叠一个透传区，让用户直接在滑块上拖。
 *
 * 驱动窗口始终 `show: false`：官方页面只用来跑它自己的 JS 与校验逻辑，
 * 用户看到的全是我们画的界面。
 */
const { BrowserWindow, session } = require('electron');
const DRIVER_JS = require('./driver-js');

const LOGIN_URL = 'https://music.163.com/#/login';
const PARTITION = 'persist:netease-web-drive';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function flatten(node, out = []) {
  if (!node) return out;
  if (node.frame) out.push(node.frame);
  for (const c of node.childFrames || []) flatten(c, out);
  return out;
}

class WebDriver {
  constructor() {
    this.win = null;
    this.sender = null;
    this.dbg = null;
    // 现在保存的是 webFrameMain 对象本身（不是 CDP 的 frameId / contextId）。
    this.formFrame = null;   // 表单 frame（dl.reg.163.com）
    this.shellFrame = null;  // 外壳 frame（music.163.com/login）
    this.topFrame = null;    // 主 frame
    this.lastLoadError = null;  // 主文档加载失败的错误（代理/DNS/断网），给 UI 说人话
    this._pageEnabled = false;  // 兼容旧字段（CDP 现在只在滑块透传时用）
    this._domEnabled = false;   // 同上
    this._lastResolve = 0;      // probe 重认 frame 的节流
    this._painted = false;      // 外壳登录卡片是否已经渲染出「选择其他登录模式」
    this._entered = false;      // 是否已经点进「手机号登录」表单
    this.seq = 0;
    this._opening = null;
    this.openGeneration = 0;
  }

  /** 兼容旧探针脚本的只读别名。 */
  get formFrameId() { return this.formFrame ? String(this.formFrame.frameTreeNodeId || '') : null; }
  get shellFrameId() { return this.shellFrame ? String(this.shellFrame.frameTreeNodeId || '') : null; }
  get formCtx() { return null; }
  get shellCtx() { return null; }

  // ------------------------------------------------------------ CDP（只剩滑块）

  /**
   * CDP 调用的硬超时包装。
   *
   * 只给滑块透传用（`Input.dispatchMouseEvent`）。超时之后把连接掐掉重连，
   * 理由见文件头第 2 条 —— 挂住的命令会把后面所有人堵死。
   */
  _cdp(method, params, timeoutMs = 8000) {
    const dbg = this.dbg;
    if (!dbg || !dbg.isAttached()) return Promise.resolve(null);
    return Promise.race([
      dbg.sendCommand(method, params).catch(() => null),
      new Promise((res) => setTimeout(() => res(null), timeoutMs)),
    ]);
  }

  /** 确保调试器已挂上（只在滑块透传时需要）。 */
  _ensureCdp() {
    const win = this.win;
    if (!win || win.isDestroyed()) return null;
    const dbg = win.webContents.debugger;
    if (!dbg.isAttached()) {
      try { dbg.attach('1.3'); } catch { /* 已挂上或正在关闭 */ }
    }
    this.dbg = dbg.isAttached() ? dbg : null;
    return this.dbg;
  }

  // ------------------------------------------------------------ 打开 / 关闭

  /**
   * 把驱动分区里的登录票据清掉。
   *
   * 踩过的坑（用户 m06247 报「双击 exe 收不到验证码，用启动.bat 就行」）：这个
   * 分区是 `persist:` 的，上一次用官方页面登录成功之后 `MUSIC_U` 就一直留在里面。
   * 带着有效票据去开 `https://music.163.com/#/login`，页面认为自己已经登录了，
   * 会直接跳到 `/discover` 首页 —— 登录弹窗根本不出现，`_resolveFormFrame()`
   * 找满 20 秒也找不到手机号输入框，最后报「官方登录页没有在预期时间内加载出来」。
   * （实测复现：把登录过的 `Network/Cookies` 放进 `data/Partitions/netease-web-drive/`
   * 之后 `open()` 稳定卡 39 秒失败；删掉票据立刻恢复正常。）登录页是拿来登录的，
   * 所以每次开之前先把票据清干净，保证手机号卡片一定会出现。
   */
  async _clearLoginCookies() {
    const ses = session.fromPartition(PARTITION);
    for (const url of ['https://music.163.com/', 'http://music.163.com/']) {
      for (const name of ['MUSIC_U', 'MUSIC_A']) {
        try { await ses.cookies.remove(url, name); } catch { /* 没有就算了 */ }
      }
    }
  }

  /** 打开（或复用）隐藏的驱动窗口。就绪判据是「登录卡片真的画出来了」。 */
  async open(senderWebContents) {
    if (senderWebContents) this.sender = senderWebContents;
    // 启动预热与用户打开登录页可同时发生，共用建窗过程，避免孤儿 renderer。
    if (this._opening) return this._opening;
    const generation = this.openGeneration;
    const task = this._open(generation);
    this._opening = task;
    try {
      return await task;
    } finally {
      if (this._opening === task) this._opening = null;
    }
  }

  async _open(generation) {
    const active = () => generation === this.openGeneration;
    this.lastLoadError = null;

    if (this.win && !this.win.isDestroyed()) {
      // 已经停在手机号表单上：直接回，这条路径是毫秒级。
      const p = await this.probe();
      if (!active()) return { ok: false, cancelled: true };
      if (p && (p.hasPhone || p.hasCode)) return { ok: true, reused: true, fast: true };
      if (this.shellFrame && !this.shellFrame.detached) {
        // 窗口还在、外壳也认到了，但没进表单：交给 ensurePhoneForm 补点，
        // 不重开窗口（重开要重新加载 3 秒起步）。
        if (this._painted || p.shellPainted) return { ok: true, reused: true };
      }
      // 窗口停在上次登录后的首页 / 页面已经导航走：重新走一遍登录页。
      try { this.win.loadURL(LOGIN_URL).catch(() => { /* hash 路由必报 ERR_ABORTED */ }); } catch { /* 窗口没了 */ }
      this._resetFrames();
      this._painted = false;
      this._entered = false;
    }

    if (!this.win || this.win.isDestroyed()) {
      // 驱动会话必须直连。
      //
      // 踩过的坑：Windows 的「系统代理 / PAC」是 Electron 全局生效的。用户机器上
      // 一旦挂着一条连不通的代理（实测 PAC 指向 `PROXY 127.0.0.1:11299`，那个端口
      // 根本没人监听），页面会先吃 `ERR_PROXY_CONNECTION_FAILED`，然后 Chromium 自己
      // 重试 —— `open()` 从 1.8 秒变成 55 秒，最后连 frame 都拿不到，用户看到的就是
      // 「点获取验证码一直转圈」。官方页面本来就在国内，直连最快也最稳。
      const driveSession = session.fromPartition(PARTITION);
      try { await driveSession.setProxy({ mode: 'direct' }); } catch { /* 老版本忽略 */ }
      // 上一次登录留下的票据会让 `#/login` 直接跳首页，登录卡片就不出现了。
      await this._clearLoginCookies();
      if (!active()) return { ok: false, cancelled: true };

      const win = new BrowserWindow({
        width: 1024,
        height: 860,
        show: false,               // 界面在我们自己那儿
        skipTaskbar: true,
        webPreferences: {
          partition: PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      this.win = win;
      win.setMenuBarVisibility(false);
      win.webContents.setUserAgent(UA);
      win.on('closed', () => {
        // A late close event from a replaced window must not clear new-session state.
        if (this.win !== win) return;
        this.win = null;
        this.dbg = null;
        this._resetFrames();
        this._painted = false;
        this._entered = false;
        this._pageEnabled = false;
        this._domEnabled = false;
      });

      // 主文档直接失败（代理不通、DNS 挂掉、被墙）就把错误码留下，好让 UI 说人话。
      // `-3 ERR_ABORTED` 要忽略：`#/login` 是 hash 路由，Chromium 每次都会先报一次
      // 中止再正常渲染，把它当失败会误判成「打不开」。
      win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
        if (isMain && code !== -3) this.lastLoadError = { code, desc, url };
      });
      win.loadURL(LOGIN_URL).catch((e) => {
        const msg = String((e && e.message) || e);
        if (!/ERR_ABORTED/.test(msg)) this.lastLoadError = { code: -1, desc: msg, url: LOGIN_URL };
      });
    }

    // 等「外壳 frame 出现 且 登录卡片画出来」。这段是全流程里唯一必须等的：
    // 实测外壳 frame 480ms 就存在，但正文里要到 2.8 秒才出现「选择其他登录模式」，
    // 早一步点那颗链接必然点空（_probe/probe-fm7.log）。
    const ready = await this._waitShell(9000);
    if (!active()) return { ok: false, cancelled: true };
    if (!ready.ok) {
      const le = this.lastLoadError;
      const why = le
        ? `官方登录页打不开（${le.code} ${le.desc || ''}）`.trim()
        : '官方登录页没有在预期时间内加载出来';
      return { ok: false, framed: false, message: why };
    }
    return { ok: true, framed: true };
  }

  /** 丢掉所有缓存的 frame 引用（导航后它们会 detach）。 */
  _resetFrames() {
    this.formFrame = null;
    this.shellFrame = null;
    this.topFrame = null;
    this._lastResolve = 0;
  }

  /**
   * 同步列出现有的所有 frame（含子 frame）。
   *
   * `framesInSubtree` 是同步属性：不需要往返、不会超时、navigation 之后自己就是新的。
   * 这一条替代了原来那一整串 `Page.getFrameTree` + `Page.createIsolatedWorld`。
   */
  _frames() {
    const win = this.win;
    if (!win || win.isDestroyed()) return [];
    try { return Array.from(win.webContents.mainFrame.framesInSubtree || []); } catch { return []; }
  }

  /** 按 URL 片段挑一个还没 detach 的 frame。 */
  _pick(matcher) {
    for (const f of this._frames()) {
      if (!f || f.detached) continue;
      const u = String(f.url || '');
      if (!/^https?:/.test(u)) continue;
      if (matcher(u)) return f;
    }
    return null;
  }

  /**
   * 在指定角色的 frame 里跑一段驱动脚本。
   *
   * `executeJavaScript` 是**主世界**执行：官方页面自己的变量、框架都还在，
   * 比 isolated world 更接近「用户真的在页面上点」。返回值是 IIFE 的 JSON 字符串。
   */
  async _eval(op, args = {}, timeoutMs = 6000, where = 'form') {
    let frame = this._frameFor(where);
    if (!frame) {
      await this._resolveFrames(2500);
      frame = this._frameFor(where);
    }
    if (!frame) return { ok: false, why: 'no-frame' };

    const js = DRIVER_JS
      .replace('__OP__', JSON.stringify(op))
      .replace('__ARGS__', JSON.stringify(args || {}));

    let raw;
    try {
      raw = await Promise.race([
        frame.executeJavaScript(js, false),
        new Promise((res) => setTimeout(() => res('__TIMEOUT__'), timeoutMs)),
      ]);
    } catch (e) {
      // `executeJavaScript` 会抛：frame 在导航、脚本抛异常、上下文被换掉。
      // 无论哪种，缓存的这个 frame 都不可信了 —— 丢掉，下次自动重认。
      this._dropFrame(where);
      return { ok: false, why: 'exception', message: String((e && e.message) || e) };
    }
    if (raw === '__TIMEOUT__') {
      this._dropFrame(where);
      return { ok: false, why: 'timeout' };
    }
    if (typeof raw !== 'string') return { ok: false, why: 'bad-value', raw: String(raw) };
    try { return JSON.parse(raw); } catch { return { ok: false, why: 'bad-json', raw: raw.slice(0, 200) }; }
  }

  /** 丢掉某个（或全部）缓存的 frame，逼下一次 `_eval()` 重新认。 */
  _dropFrame(where) {
    if (where !== 'shell') this.formFrame = null;
    if (where !== 'form') this.shellFrame = null;
    this._lastResolve = 0;
  }

  /** 取指定角色的 frame；没有就退到任意可用的那个。 */
  _frameFor(where) {
    const ok = (f) => f && !f.detached;
    if (where === 'shell') return ok(this.shellFrame) ? this.shellFrame : (ok(this.formFrame) ? this.formFrame : null);
    if (where === 'top') return ok(this.topFrame) ? this.topFrame : null;
    return ok(this.formFrame) ? this.formFrame : (ok(this.shellFrame) ? this.shellFrame : null);
  }

  /**
   * 等「外壳 frame 存在 + 登录卡片画出来了」。
   *
   * 判据不是「frame 存在」而是「正文里出现『选择其他登录模式』」：实测外壳 frame
   * 480ms 就有了，但那会儿正文还只有页脚，点那颗链接必然点空。
   */
  async _waitShell(maxMs = 9000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      const f = this.shellFrame && !this.shellFrame.detached
        ? this.shellFrame
        : this._pick((u) => u.includes('music.163.com/login'));
      if (f) {
        this.shellFrame = f;
        const p = await this._eval('probe', {}, 2500, 'shell');
        if (p && p.ok !== false && p.shellPainted) {
          this._painted = true;
          // 顺手记一下表单 frame（有时上一次登录留下的 iframe 还在）
          const form = this._pick((u) => u.includes('dl.reg.163.com'));
          if (form) { this.formFrame = form; this._entered = true; }
          return { ok: true, probe: p };
        }
      }
      if (this.lastLoadError) return { ok: false, error: this.lastLoadError };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, timeout: true };
  }

  /**
   * 重认 frame：外壳 = URL 含 `music.163.com/login`；表单 = 正文里有手机号/验证码框。
   *
   * 不能只按 URL 认表单：同屏会挂着好几个 URS frame（每点一次「手机号登录/注册」
   * 就多挂一个，旧的不会销毁），其中一个是初始化失败的壳，正文就是
   * 「服务器内部错误，请您稍后再试」，但它照样有输入框 —— 早先按「第一个有输入框
   * 的 frame」认表单，一半概率认到它身上，于是发码/登录全打在报错的空壳里。
   * 所以这里用 probe 的结果判，并把 broken 的排到最后。
   *
   * @param {number} deadlineMs 最多等多久
   * @param {boolean} wantForm true = 必须等表单 frame 出现才返回（点进手机号表单后
   *        用这个）；false = 认到外壳就够了（普通 probe 用这个）。
   */
  async _resolveFrames(deadlineMs = 4000, wantForm = false) {
    const deadline = Date.now() + deadlineMs;
    let lastShell = null;
    for (;;) {
      const shell = this._pick((u) => u.includes('music.163.com/login') && !u.includes('dl.reg'));
      if (shell) { this.shellFrame = shell; lastShell = shell; }

      let form = null;
      let broken = null;
      const cands = this._frames().filter((f) => {
        if (!f || f.detached) return false;
        const u = String(f.url || '');
        return /^https:/.test(u) && (u.includes('dl.reg.163.com') || u.includes('/webzj/'));
      });
      for (const f of cands) {
        let p = null;
        try {
          const raw = await Promise.race([
            f.executeJavaScript(DRIVER_JS.replace('__OP__', '"probe"').replace('__ARGS__', '{}'), false),
            new Promise((res) => setTimeout(() => res(null), 1200)),
          ]);
          p = raw ? JSON.parse(raw) : null;
        } catch { p = null; }
        if (!p) continue;
        if ((p.hasPhone || p.hasCode) && !p.brokenFrame && !form) form = f;
        if ((p.hasPhone || p.hasCode) && p.brokenFrame && !broken) broken = f;
      }
      // 只剩报错空壳时也得用它（总比没有好，至少能把「服务器内部错误」读出来）。
      if (!form && broken) form = broken;

      if (form) {
        this.formFrame = form;
        this._entered = true;
        return { form, shell: lastShell };
      }
      // 只要外壳的调用方：认到就回，不用等表单
      if (!wantForm && lastShell) return { form: null, shell: lastShell };

      if (Date.now() >= deadline) return lastShell ? { form: null, shell: lastShell } : null;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // ------------------------------------------------------------ 读状态 / 进表单

  /**
   * 读当前状态。表单 frame 优先，它没有就问外壳。
   *
   * probe 已经不需要「先遍历所有 frame 建独立世界」了 —— `framesInSubtree` 是同步的，
   * 认 frame 的成本只剩一次 `executeJavaScript`（几十毫秒），所以这里可以直接问。
   */
  async probe() {
    if (this.formFrame && !this.formFrame.detached) {
      const out = await this._eval('probe', {}, 4000, 'form');
      if (out && out.ok !== false) {
        return { ok: true, ...out, frameUrl: String(out.frame || '') };
      }
      this.formFrame = null;
    }
    // 表单不在（或世界失效）：重新认一次，且 400ms 内不重复认。
    const now = Date.now();
    if (!this._lastResolve || now - this._lastResolve > 400) {
      this._lastResolve = now;
      await this._resolveFrames(2500);
    }
    const where = this.formFrame ? 'form' : 'shell';
    const out = await this._eval('probe', {}, 4000, where);
    if (!out || out.ok === false) {
      this._dropFrame(where);
      return { ok: true, hasPhone: false, hasCode: false, shellPainted: this._painted, frameUrl: '' };
    }
    if (out.shellPainted) this._painted = true;
    return { ok: true, ...out, frameUrl: String(out.frame || '') };
  }

  /**
   * 一步到位：确保停在手机号登录表单。
   *
   * 全程页面内点击（见 `_clickBySelectorSteps`），点完**主动等表单 frame 落地** ——
   * 官方页面点完「手机号登录/注册」之后是新建一个 iframe，实测 500~700ms 才出现在
   * frame 树里。早先点完立刻问一次就下结论，于是界面报「官方页面没找到手机号输入框」。
   */
  async ensurePhoneForm() {
    // 窗口被关掉了（用户切去「备用通道 / 密码登录」时界面会 `driveClose`，
    // 或者上次登录成功后 `close()`）：先重开，否则后面每一次 `_eval` 都只能
    // 拿到 `no-frame`，然后一路等到超时 —— 实测那样重填一个手机号要 48 秒
    // （_probe/stale.out）。这里自己把它补上，主进程的 revive 就只剩兜底。
    if (!this.isOpen()) {
      const r = await this.open();
      if (r && r.ok === false) return { ok: false, stage: 'closed', probe: { ok: false, message: r.message } };
    }

    let p = await this.probe();
    if (p.hasPhone || p.hasCode) return { ok: true, stage: 'form', probe: p };

    // 登录卡片还没画出来（冷启动常见）：先等它，别对着空页面点。
    if (!this._painted) await this._waitShell(8000);

    for (let i = 0; i < 2; i += 1) {
      const done = await this._clickBySelectorSteps();
      // 必须等到**表单 frame 真的出现**才算完：`_resolveFrames(…, true)` 会一直
      // 等到 `hasPhone/hasCode` 成立为止。早先这里用的是默认参数（认到外壳就返回），
      // 于是点完立刻 probe，表单还没插进来 → 判断成「没找到手机号输入框」。
      await this._resolveFrames(3000, true);
      p = await this.probe();
      if (p.hasPhone || p.hasCode) return { ok: true, stage: 'form', probe: p, steps: done };
      if (this._painted === false) await this._waitShell(3000);
    }
    return { ok: !!(p.hasPhone || p.hasCode), stage: p.hasPhone ? 'form' : 'unknown', probe: p };
  }

  /**
   * 走完「切模式 → 勾条款 → 手机号登录」。
   *
   * ⚠️ 这里**不再用真实鼠标点**，改成页面内 `el.click()`。两条实测理由：
   *
   *  1. 真实鼠标按坐标点会点歪。那颗 `<a>选择其他登录模式</a>` 的 computed style
   *     是 `visibility:hidden`（页面故意做成一排灰字，鼠标 hover 才亮），
   *     `elementFromPoint()` 在它中心命中的是盖在上面的 `DIV._16n8NN9l` ——
   *     真点下去等于点了个空，页面停在外面，之后 probe 拿到的是首页/扫码卡正文，
   *     界面就报「官方页面没找到手机号输入框」（_probe/probe-fm4.log、fm7.log）。
   *  2. 慢。一次 `Input.dispatchMouseEvent` 在冷窗口里实测 700~900ms，三步
   *     九次往返就是 2.5~7 秒，全压在用户「发送中…」的转圈上
   *     （_probe/probe-cold-cdp.log：`Input.dispatchMouseEvent n=9 2502ms`）。
   *
   * 而这三步（切换登录方式、勾条款、进入手机号表单）在页面里都只监听普通
   * `click`，`el.click()` 就够 —— `_probe/probe-fm7.log` 实测：两步 397ms / 27ms，
   * 1.1 秒后表单 frame 就位、`hasPhone:true`。
   */
  async _clickBySelectorSteps() {
    const done = [];

    // ① 「选择其他登录模式 / 其他登录方式」—— 允许不可见（它就是 hover 才显形的）
    const mode = await this._eval('openMode', {}, 6000, 'shell');
    done.push(mode && mode.ok ? 'mode' : ('skip:mode:' + ((mode && mode.why) || '?')));
    // 卡片切换有 300ms 左右的淡入，等它再点下一步
    await new Promise((r) => setTimeout(r, 250));

    // ② 勾条款 + ③ 进「手机号登录/注册」—— 后者点完表单 frame 才会被插进来。
    const at = await this._eval('agreeThenMode', {}, 8000, 'shell');
    done.push(at && at.clicked ? 'phone' : 'skip:phone');

    // 点完之后页面结构变了（表单 frame 是新插进来的），probe 的节流必须作废，
    // 否则下一步 probe 还在问旧的外壳，永远看不到表单。
    this._lastResolve = 0;
    return done;
  }

  // ------------------------------------------------------------ 填号 / 发码 / 登录

  /**
   * 选国际区号。
   *
   * 官方表单里那个 `+86 ▾` 是纯前端假下拉：`<div id="mobile-itl-div" data-code="+86-">`
   * 点开之后跳出 `div.j-country.u-country`，里面几百个 `<a data-code="+852-">中国香港 +852</a>`。
   * 所以做法是「点开 → 点目标项 → 回读 data-code 确认」。
   *
   * 只有用户**真的**选了非 +86 才会调到这里（+86 是默认值，不折腾页面）。
   */
  async setCountry(cc) {
    const want = String(cc || '').replace(/[^0-9]/g, '') || '86';
    try {
      const st = await this._eval('countryState', {}, 6000);
      if (!st || !st.ok) return { ok: false, why: (st && st.why) || 'no-itl' };
      if (String(st.code || '') === '+' + want + '-') {
        return { ok: true, code: st.code, changed: false };
      }
      const opened = await this._eval('openCountry', {}, 6000);
      if (!opened || !opened.ok) return { ok: false, why: 'no-open' };
      // 列表是点开时渲染的，给它一拍
      await new Promise((r) => setTimeout(r, 320));
      const got = await this._eval('pickCountry', { cc: want }, 6000);
      const now = String((got && got.code) || '');
      return { ok: now === '+' + want + '-', code: now, changed: !!(got && got.ok) };
    } catch {
      return { ok: false, why: 'err' };
    }
  }

  async fillPhone(phone, cc = '86') {
    const c = String(cc || '86').replace(/[^0-9]/g, '') || '86';

    // 还没进表单就先把表单准备好 —— 这一步以前放在 UI 里，但「点发码」和
    // 「点登录」两条路都要它，放在这儿两边都省一次往返。
    //
    // `ensurePhoneForm()` 现在会先把被关掉的窗口重开（见它自己那段注释），
    // 所以「用户切过页签再切回来」这一路不会再退化成一路等超时。
    if (!this.formFrame || this.formFrame.detached || !this.isOpen()) {
      const ef = await this.ensurePhoneForm();
      if (!ef.ok) {
        return {
          ok: false,
          why: 'no-form',
          out: { why: 'no-form' },
          country: null,
          probe: ef.probe,
          message: (ef.probe && ef.probe.message) || undefined,
        };
      }
    }

    // 每次都对齐一次：一次 `countryState` 只要几十毫秒，但「用户改回 +86、页面还停在
    // +852」这种错位会直接把短信发到别的国家去，不值得省。
    let country = await this.setCountry(c);
    let out = await this._eval('fillPhone', { phone });

    // 表单 frame 被重挂时自愈一次（用户 m13804：卡很久 + 「官方页面没找到手机号输入框」）。
    //
    // 官方页会自己把 `x-URS-iframe` 重挂一遍，我们缓存的 frame 引用就跟着 detach；
    // 这时候一次 `_eval` 只会返回 `no-input`/`no-frame`/`timeout`，然后界面直接
    // 报错 —— 但页面其实好好的，只是我们认错 frame 了。所以这里重认一次再填一遍。
    if (!out || !out.ok) {
      this._dropFrame('form');
      await this._resolveFrames(3000);
      if (!this.formFrame) await this.ensurePhoneForm();
      if (country && country.ok === false) country = await this.setCountry(c);
      const again = await this._eval('fillPhone', { phone });
      if (again && again.ok) out = again;
      else out = { ...(again || {}), retried: true, first: out || null };
    }

    return { ok: !!(out && out.ok), out, country, probe: await this.probe() };
  }

  async sendCode() {
    // 先看一眼：已经发过了就别再点一次 —— 页面会把它当重复请求直接吞掉，我们却要
    // 傻等满 8 秒。判据有三种形态（都实测见过）：
    //   ① 按钮在倒计时：`秒后重发` / `重新获取`
    //   ② 页面切成「切换手机号 / 扫码快速发送」那一屏
    //   ③ 页面改成「为了您的安全，请发送短信进行验证」（风控让用户自己发短信）
    const pre = await this.probe();
    const preText = String((pre && pre.text) || '');
    const preFallback = !!(pre && pre.smsFallback);
    if (/秒后重发|重新获取|切换手机号|请发送短信进行验证|扫码快速发送/.test(preText)) {
      return { ok: true, send: { ok: true, already: true }, captcha: pre.captcha || null, fallback: preFallback };
    }

    // 页面内点击（`el.click()`）。以前这里优先走「真实鼠标」，但那条路在冷窗口里
    // 单次 700~900ms，而且要先算 frame 偏移（又是两三次 CDP 往返），发一次码光
    // 「点一下」就要 2~3 秒 —— 这几秒全显示成「发送中…」。
    const out = await this._eval('sendCode');
    const clicked = out && out.ok ? { ok: true, via: 'js' } : { ok: false, why: (out && out.why) || '?' };

    // 连按钮都找不到（页面已经不在「输手机号 + 获取验证码」那一屏）：立刻返回，
    // 别再空等 8 秒 —— 之前第二次点击就是这么白等了 8184ms。
    if (!clicked.ok) {
      return { ok: true, send: clicked, captcha: (pre && pre.captcha) || null, fallback: preFallback };
    }

    // 点完之后页面**一定会有反应**（发码成功 → 按钮开始倒计时；风控 → 整屏换成
    // 「切换手机号 / 请发送短信进行验证」）。所以判据是：
    //   ① 出现倒计时文字，② 冒出滑块，③ 正文跟点之前不一样了。
    // 只看 ①② 会漏掉「整屏换掉但按钮文字没了」的那种（实测 `sendText` 变空、
    // `text` 变成短信验证提示，我们却傻等满 8 秒）。
    //
    // 轮询间隔也从 120ms 收紧到 80ms：一次 probe 现在只要几十毫秒，早点看到
    // 反应就能早点把「发送中…」换掉。
    const deadline = Date.now() + 6000;
    let p = null;
    let fallback = preFallback;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
      p = await this.probe();
      if (p && p.smsFallback) { fallback = true; break; }
      const sig = String((p && p.sendText) || '') + ' ' + String((p && p.text) || '');
      if (/秒后重发|重新获取|切换手机号|请发送短信进行验证|扫码快速发送/.test(sig)) break;
      if (p && p.captcha) break;
      if (p && String(p.text || '') && String(p.text || '') !== preText) break;
    }
    const cap = await this.captcha();
    if (!p) p = await this.probe();
    return { ok: true, send: clicked, captcha: cap.captcha || p.captcha || null, fallback };
  }

  async fillCode(code) {
    const out = await this._eval('fillCode', { code });
    // 填不进去时多半是页面被风控切到了「自己发短信验证」那一屏（那一屏没有验证码框），
    // 顺手把 probe 带回去，UI 才能说清「要你自己发短信」而不是「页面改版了」。
    const probe = out && out.ok ? null : await this.probe();
    return { ok: !!(out && out.ok), out, probe };
  }

  async login() {
    const out = await this._eval('login');
    const clicked = out && out.ok ? { ok: true, via: 'js' } : { ok: false, why: (out && out.why) || '?' };
    await new Promise((r) => setTimeout(r, 2200));
    const cap = await this.captcha();
    const p = await this.probe();
    return { ok: !!(clicked && clicked.ok), out: clicked, captcha: cap.captcha || p.captcha || null, probe: p };
  }

  // ------------------------------------------------------------ 滑块

  /**
   * 当前 frame 在**窗口视口**里的左上角偏移。
   *
   * 元素坐标是相对**它自己的 frame** 的，鼠标事件要的是窗口坐标。表单嵌在
   * `dl.reg.163.com` 里，那一层又嵌在 `/login` 里，所以要把每一层祖先 iframe
   * 的偏移加起来 —— 现在直接问父 frame 里那个 `<iframe>` 元素的 rect
   * （跨域不影响：那只是父文档里的一个普通元素），不需要 CDP 的
   * `DOM.getFrameOwner` + `DOM.getBoxModel`。
   */
  async _frameOffset(frame) {
    let cur = frame;
    let x = 0;
    let y = 0;
    for (let g = 0; g < 6 && cur; g += 1) {
      let parent = null;
      try { parent = cur.parent; } catch { parent = null; }
      if (!parent) break;
      let url = '';
      try { url = String(cur.url || ''); } catch { url = ''; }
      let host = '';
      try { const u = new URL(url); host = u.host + u.pathname; } catch { host = ''; }
      const expr = `JSON.stringify((function(){
        var host = ${JSON.stringify(host)};
        var list = document.querySelectorAll('iframe');
        var best = null;
        for (var i = 0; i < list.length; i++) {
          var f = list[i];
          var s = f.getAttribute('src') || '';
          if (host && s.indexOf(host) < 0) continue;
          var b = f.getBoundingClientRect();
          if (b.width < 40 || b.height < 40) continue;
          if (!best || b.width * b.height > best.w * best.h) {
            best = { x: Math.round(b.left), y: Math.round(b.top),
                     w: Math.round(b.width), h: Math.round(b.height) };
          }
        }
        return best;
      })())`;
      let box = null;
      try {
        const raw = await Promise.race([
          parent.executeJavaScript(expr, false),
          new Promise((res) => setTimeout(() => res(null), 2000)),
        ]);
        box = raw ? JSON.parse(raw) : null;
      } catch { box = null; }
      if (box) { x = box.x; y = box.y; }
      cur = parent;
    }
    return { x, y };
  }

  /**
   * 滑块是否弹出来；弹出来就返回它在**窗口坐标**里的矩形（UI 据此叠透传区）。
   *
   * 易盾的容器可能挂在外壳 frame，也可能挂在表单 frame（取决于它从哪一步弹出来），
   * 所以两个 frame 都问一遍。返回前把 frame 自身的偏移加上去，UI 拿到的就是
   * 可以直接喂给 `auth:drivePointer` 的坐标。
   */
  async captcha() {
    for (const where of ['form', 'shell']) {
      const r = await this._eval('captcha', {}, 6000, where);
      const box = (r && r.shown) || null;
      if (!box) continue;
      const off = await this._frameOffset(this._frameFor(where));
      // 顺手滚到视野里，免得它落在可视区外、用户拖不到
      await this._eval('scrollToCaptcha', {}, 5000, where);
      const after = await this._eval('captcha', {}, 5000, where);
      const b2 = (after && after.shown) || box;
      return {
        ok: true,
        captcha: { x: b2.x + off.x, y: b2.y + off.y, w: b2.w, h: b2.h, id: b2.id, cls: b2.cls, frame: where },
      };
    }
    return { ok: false, captcha: null };
  }

  /** 让滑块区滚到可见处（UI 调它来对齐坐标）。 */
  async scrollToCaptcha() {
    return this._eval('scrollToCaptcha');
  }

  /**
   * 把滑块的**真实画面**截下来（dataURL），给 UI 当背景图。
   *
   * 这样用户看到的就是易盾自己画的那张拼图 / 那条滑轨，而不是我们画的占位框；
   * 拖动仍然是原样转发真实鼠标事件，所以 `isTrusted` 也满足。
   *
   * @param {{x:number,y:number,w:number,h:number}} box 窗口坐标（`captcha()` 给的）
   */
  async captchaShot(box) {
    const win = this.win;
    if (!win || win.isDestroyed()) return { ok: false };
    if (!box || !box.w || !box.h) return { ok: false };
    const pad = 6;
    const rect = {
      x: Math.max(0, Math.round(box.x) - pad),
      y: Math.max(0, Math.round(box.y) - pad),
      width: Math.round(box.w) + pad * 2,
      height: Math.round(box.h) + pad * 2,
    };
    try {
      const img = await win.webContents.capturePage(rect);
      if (!img || img.isEmpty()) return { ok: false };
      return { ok: true, dataUrl: img.toDataURL(), w: rect.width, h: rect.height };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  }

  /**
   * 把用户的拖拽转发成隐藏窗口里的真实鼠标事件（易盾只认 `isTrusted`）。
   *
   * 这是全流程里唯一还在用 CDP 的地方：`sendInputEvent` 对隐藏窗口不可靠，
   * `Input.dispatchMouseEvent` 才稳。它不与「等页面就绪」串行，所以不会把
   * 上面那些超时问题带回来。
   */
  async pointer(ev) {
    const win = this.win;
    if (!win || win.isDestroyed()) return { ok: false };
    if (!this._ensureCdp()) return { ok: false, why: 'no-cdp' };
    const type = ev && ev.type;
    const x = Math.round((ev && ev.x) || 0);
    const y = Math.round((ev && ev.y) || 0);
    if (type === 'down') {
      // 滑块是「按下 → 连续移动 → 松开」的拖拽，不能按三连点击处理
      await this._cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, 4000);
      await this._cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 1,
      }, 4000);
    } else if (type === 'move') {
      await this._cdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x, y, button: 'left', buttons: 1,
      }, 4000);
    } else if (type === 'up') {
      await this._cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
      }, 4000);
    }
    return { ok: true };
  }

  async close() {
    // Invalidate in-progress open/warm work before destroying its renderer.
    this.openGeneration++;
    this._opening = null;
    try { if (this.dbg && this.dbg.isAttached()) this.dbg.detach(); } catch { /* ignore */ }
    this.dbg = null;
    this._resetFrames();
    this._painted = false;
    this._entered = false;
    this._pageEnabled = false;
    this._domEnabled = false;
    const w = this.win;
    this.win = null;
    if (w && !w.isDestroyed()) {
      try { w.destroy(); } catch { /* ignore */ }
    }
  }

  isOpen() {
    return !!(this.win && !this.win.isDestroyed());
  }

  /** 读驱动会话里的 cookie（登录成功的判据）。 */
  async cookies() {
    const ses = session.fromPartition(PARTITION);
    const list = await ses.cookies.get({ domain: '.music.163.com' });
    const out = {};
    for (const c of list) out[c.name] = c.value;
    return out;
  }
}

module.exports = { WebDriver, WEB_DRIVE_PARTITION: PARTITION };
