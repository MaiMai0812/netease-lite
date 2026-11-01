'use strict';
/**
 * 网页驱动脚本 —— 在每个 frame 的 **document-start** 跑（由 `web-driver.js` 的
 * `preload` + `nodeIntegrationInSubFrames` 保证）。
 *
 * ## 为什么需要它
 *
 * 网易云登录表单在 `https://music.163.com/login` 这个 **iframe** 里，外层页面设了
 * `document.domain`，所以从顶层读 `contentDocument` 会 SecurityError；而
 * `WebFrameMain.executeJavaScript` 在那个 frame 上会挂住不返回（实测）。
 *
 * 但 Chromium 的 **IPC 不受同源策略约束**：`WebFrameMain.send()` 能把消息投进任意
 * frame 的 preload 里。于是这里的思路是「每个 frame 自己装一个遥控器」：
 *   - preload 在 frame 里跑起来，监听 `nl:drv`；
 *   - 主进程用「元素定位」找到表单所在的那个 frame，把命令 `send()` 过去；
 *   - 这个脚本在自己的文档里执行（它就是那个 frame 的上下文，能正常访问 DOM），
 *     再把结果 `ipcRenderer.send('nl:drv:res')` 回来。
 *
 * ## 命令
 *   { id, op: 'probe' }                 读页面结构（在哪个阶段、有哪些元素）
 *   { id, op: 'mode' }                  切到「手机号登录」（切模式 → 勾条款 → 点入口）
 *   { id, op: 'fillPhone', phone }      填手机号
 *   { id, op: 'sendCode' }              点「获取验证码」
 *   { id, op: 'captcha' }               读滑块 / 人机验证的位置与状态
 *   { id, op: 'fillCode', code }        填验证码
 *   { id, op: 'login' }                 点「登录」
 *   { id, op: 'result' }                读登录结果（弹窗关了没有 / 有没有报错）
 *
 * 全部用**元素定位**（placeholder / data-action / 文案 / type），不依赖坐标，
 * 也不依赖混淆过的 class 名（只在实在没有语义属性时才用文案兜底）。
 */
const { ipcRenderer } = require('electron');

/** 这个 frame 是不是登录表单那一帧。 */
function isLoginFrame() {
  try {
    const p = location.pathname || '';
    return /^\/login/.test(p) || /music\.163\.com\/login/.test(location.href);
  } catch {
    return false;
  }
}

function visible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 2 && r.height > 2 && el.offsetParent !== null;
}

/** 按文案找最内层的可点元素。 */
function byText(re, root = document) {
  let best = null;
  const all = root.querySelectorAll('a,button,span,div,li,i');
  for (const n of all) {
    const t = (n.textContent || '').trim();
    if (!t || t.length > 24 || !re.test(t)) continue;
    if (!visible(n)) continue;
    // 取最内层：如果子元素也匹配，用子元素
    if (best && best.contains(n)) best = n;
    else if (!best) best = n;
  }
  return best;
}

function clickEl(el) {
  if (!el) return false;
  const target = (el.closest && el.closest('a')) || el;
  target.click();
  return true;
}

/** 手机号输入框：优先 tel / placeholder。 */
function phoneInput() {
  const all = document.querySelectorAll('input');
  for (const i of all) {
    if (i.type === 'hidden') continue;
    if (i.type === 'tel') return i;
    if (/手机号|手机号码/.test(i.placeholder || '')) return i;
  }
  return null;
}

function codeInput() {
  const all = document.querySelectorAll('input');
  for (const i of all) {
    if (i.type === 'hidden') continue;
    if (/验证码/.test(i.placeholder || '')) return i;
  }
  return null;
}

function sendBtn() {
  const d = document.querySelector('[data-action="send"]');
  if (d && visible(d)) return d;
  return byText(/^获取验证码$/);
}

/** 原生 setter 赋值 —— 直接 `input.value = x` 框架收不到。 */
function setValue(el, v) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
  set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** 找易盾人机验证（滑块 / 点选）当前是否可见，以及它在本 frame 里的位置。 */
function captchaInfo() {
  const cands = document.querySelectorAll(
    '#NECaptchaValidate, [id*="yidun"], [class*="yidun"], [class*="captcha"], [class*="jigsaw"]',
  );
  const out = [];
  for (const n of cands) {
    const r = n.getBoundingClientRect();
    out.push({
      id: n.id || '',
      cls: String(n.className || '').slice(0, 40),
      tag: n.tagName,
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height),
      visible: r.width > 20 && r.height > 20 && n.offsetParent !== null,
    });
  }
  // 只挑「够大、可见」的那个 —— 易盾真正弹出来时是一大块
  const shown = out.filter((o) => o.visible).sort((a, b) => b.w * b.h - a.w * a.h)[0] || null;
  return { nodes: out.slice(0, 8), shown };
}

const OPS = {
  probe() {
    return {
      frame: location.href,
      hasPhone: !!phoneInput(),
      hasCode: !!codeInput(),
      hasSend: !!sendBtn(),
      needMode: !phoneInput() && !codeInput(),
      captcha: captchaInfo(),
      text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 200),
    };
  },

  mode() {
    const steps = [];
    // ① 「选择其他登录模式」（可能已在内层，也可能要点「< 其他登录方式」回去）
    if (!phoneInput() && !codeInput()) {
      let el = byText(/其他登录模式|其他登录方式/);
      if (el) { clickEl(el); steps.push('switch'); }
    }
    return { steps, hasPhone: !!phoneInput() };
  },

  agreeThenMode() {
    // ② 勾条款（不勾点手机号登录只会弹提示）
    let agreed = false;
    const cb = document.querySelector('input[type="checkbox"]');
    if (cb && !cb.checked) { cb.click(); agreed = true; }
    // ③ 点「手机号登录 / 注册」
    let clicked = false;
    const el = byText(/^手机号登录/);
    if (el) clicked = clickEl(el);
    return { agreed, clicked };
  },

  fillPhone({ phone }) {
    const inp = phoneInput();
    if (!inp) return { ok: false, why: 'no-input' };
    inp.focus();
    setValue(inp, String(phone));
    return { ok: true, value: inp.value };
  },

  sendCode() {
    const b = sendBtn();
    if (!b) return { ok: false, why: 'no-button' };
    clickEl(b);
    return { ok: true };
  },

  captcha() {
    return captchaInfo();
  },

  fillCode({ code }) {
    const inp = codeInput();
    if (!inp) return { ok: false, why: 'no-input' };
    inp.focus();
    setValue(inp, String(code));
    return { ok: true, value: inp.value };
  },

  login() {
    // 登录按钮：文案恰好是「登 录」/「登录」，且不是「手机号登录」那种入口
    let el = null;
    const all = document.querySelectorAll('a,button,div,span');
    for (const n of all) {
      const t = (n.textContent || '').replace(/\s+/g, '');
      if (t === '登录' && visible(n)) { el = n; }
    }
    if (!el) return { ok: false, why: 'no-login-btn' };
    clickEl(el);
    return { ok: true };
  },

  /** 登录失败时页面上的那句红字；没有就返回空。 */
  result() {
    let msg = '';
    for (const n of document.querySelectorAll('.u-err, [class*="err"], [class*="error"]')) {
      if (!visible(n)) continue;
      const t = (n.textContent || '').trim();
      if (t) { msg = t.slice(0, 120); break; }
    }
    return { message: msg };
  },

  /** 让易盾弹层滚到视野里（我们的 UI 要用它做定位）。 */
  scrollToCaptcha() {
    const c = captchaInfo();
    if (!c.shown) return { ok: false };
    const el = document.querySelector('#NECaptchaValidate')
      || Array.from(document.querySelectorAll('[id*="yidun"],[class*="yidun"]'))
        .find((n) => { const r = n.getBoundingClientRect(); return r.width > 20 && r.height > 20; });
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
    return { ok: true, shown: captchaInfo().shown };
  },
};

ipcRenderer.on('nl:drv', (_e, msg) => {
  const { id, op, args } = msg || {};
  let out;
  try {
    if (!isLoginFrame() && op !== 'probe') {
      // 不是登录帧：除了 probe 一律不理，避免误动首页元素
      return;
    }
    const fn = OPS[op];
    out = fn ? fn(args || {}) : { ok: false, why: 'unknown-op' };
  } catch (e) {
    out = { ok: false, why: 'throw', message: String((e && e.message) || e) };
  }
  ipcRenderer.send('nl:drv:res', { id, op, out, url: location.href });
});

// 让主进程知道这一帧装好了遥控器
try {
  ipcRenderer.send('nl:drv:ready', { url: location.href, login: isLoginFrame() });
} catch { /* ignore */ }
