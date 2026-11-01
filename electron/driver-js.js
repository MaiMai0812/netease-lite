/* eslint-disable */
'use strict';
/**
 * 官方登录页的驱动脚本库（字符串，不是函数）。
 *
 * 它被 `__OP__` / `__ARGS__` 替换后，交给
 * `webFrameMain#executeJavaScript()` 在**那个 frame 自己的主世界**里跑。
 * 它不带任何 Electron / Node API，也不依赖 CDP 的 isolated world，
 * 所以可以直接用 `node --check` 校验。
 */
module.exports = String.raw`
(function(){
  var op = __OP__, A = __ARGS__;
  var __capEl = null;   // captchaBox() 顺手记下命中的那个元素，供 scrollToCaptcha 用

  function vis(el){
    if (!el) return false;
    var r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && el.offsetParent !== null;
  }
  // 区号下拉那种列表容器的 offsetParent 可能是 null（fixed 定位），
  // 所以单独留一个只看尺寸 + 计算样式的可见性判据。
  function seen(el){
    if (!el) return false;
    var r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return false;
    var st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    return true;
  }
  function byText(re){
    var best = null;
    var all = document.querySelectorAll('a,button,span,div,li,i');
    for (var k = 0; k < all.length; k++) {
      var n = all[k];
      var t = (n.textContent || '').trim();
      if (!t || t.length > 24 || !re.test(t) || !vis(n)) continue;
      if (best && best.contains(n)) best = n;
      else if (!best) best = n;
    }
    return best;
  }
  function clickEl(el){
    if (!el) return false;
    var t = (el.closest && el.closest('a')) || el;
    t.click();
    return true;
  }
  function phoneInput(){
    var all = document.querySelectorAll('input');
    for (var k = 0; k < all.length; k++) {
      var i = all[k];
      if (i.type === 'hidden') continue;
      if (i.type === 'tel') return i;
      if (/手机号|手机号码/.test(i.placeholder || '')) return i;
    }
    return null;
  }
  function codeInput(){
    var all = document.querySelectorAll('input');
    for (var k = 0; k < all.length; k++) {
      var i = all[k];
      if (i.type === 'hidden') continue;
      if (/验证码/.test(i.placeholder || '')) return i;
    }
    return null;
  }
  function sendBtn(){
    var d = document.querySelector('[data-action="send"]');
    if (d && vis(d)) return d;
    return byText(/^获取验证码$/);
  }
  function setValue(el, v){
    var proto = (el.tagName === 'TEXTAREA') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var set = Object.getOwnPropertyDescriptor(proto, 'value').set;
    set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function captchaBox(){
    // 易盾（NECaptcha / Yidun）的容器 id 与 class 前缀有好几种写法，另外它可能
    // 直接用一个 iframe 承载滑块。
    //
    // 关键是**别把表单本体当成滑块**：表单 iframe 自己的 src 就是
    // reg.163.com/webzj/... ，而且它 420×280 铺满整个弹窗，面积最大，早先的
    // 「取面积最大」策略永远选中它。所以这里分两档：
    //   强特征（NECaptcha / yidun / jigsaw / 带 captcha 的 iframe）优先；
    //   弱特征（泛化的 class*=captcha）兜底。
    // 并且排除「包含手机号/验证码输入框」的元素 —— 那是表单，不是滑块。
    var STRONG = '#NECaptchaValidate, [id^="NECaptcha"], [id*="NECaptcha"],' +
                 ' [class*="NECaptcha"], [id*="yidun"], [class*="yidun"],' +
                 ' [class*="jigsaw"], iframe[src*="captcha"], iframe[src*="yidun"]';
    var WEAK = '[class*="captcha"]';

    var tel = phoneInput(), code = codeInput();
    // 整个 frame 的尺寸：占满它的元素是「表单弹窗本体 / 全屏遮罩」，不是滑块。
    var fw = window.innerWidth || 0, fh = window.innerHeight || 0;

    function pick(sel){
      var cands;
      try { cands = document.querySelectorAll(sel); } catch (e) { return null; }
      var best = null;
      for (var k = 0; k < cands.length; k++) {
        var n = cands[k];
        // 表单本体（含输入框的那个容器 / iframe）不算滑块
        if (tel && n.contains && n.contains(tel)) continue;
        if (code && n.contains && n.contains(code)) continue;
        if (n.tagName === 'BODY' || n.tagName === 'HTML') continue;
        if (n.tagName === 'IFRAME') {
          var s = String(n.getAttribute('src') || '');
          // dl.reg.163.com 的那个 iframe 就是「手机号登录」弹窗本身（外壳里叫
          // x-URS-iframe...），webzj / index_dl2_new 是它的路径片段。
          if (s.indexOf('dl.reg.163.com') >= 0) continue;
          if (s.indexOf('webzj') >= 0 || s.indexOf('index_dl2_new') >= 0) continue;
        }
        var r = n.getBoundingClientRect();
        if (r.width < 80 || r.height < 30) continue;
        // 铺满整个 frame 的也不是滑块（滑块是一条 300×50 左右的轨 + 一张图）。
        if (fw > 0 && fh > 0 && r.width >= fw * 0.95 && r.height >= fh * 0.95) continue;
        // 用 rect 判断可见性：滑块常常是 position:fixed，offsetParent 为 null，
        // 不能用 vis()。
        var st = null;
        try { st = window.getComputedStyle(n); } catch (e) {}
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) continue;
        var area = r.width * r.height;
        if (!best || area > best.area) {
          best = { area: area, x: Math.round(r.left), y: Math.round(r.top),
                   w: Math.round(r.width), h: Math.round(r.height),
                   id: n.id || '', cls: String(n.className || '').slice(0, 40), el: n };
        }
      }
      return best;
    }

    var hit = pick(STRONG) || pick(WEAK);
    __capEl = hit ? hit.el : null;
    if (!hit) return null;
    return { x: hit.x, y: hit.y, w: hit.w, h: hit.h, id: hit.id, cls: hit.cls };
  }

  if (op === 'probe') {
    var sb = sendBtn();
    var bodyText = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ');
    return JSON.stringify({
      frame: location.href,
      hasPhone: !!phoneInput(),
      hasCode: !!codeInput(),
      hasSend: !!sb,
      sendText: sb ? (sb.textContent || '').replace(/\s+/g, '') : '',
      needMode: !phoneInput() && !codeInput(),
      // 外壳 frame 的「登录卡片画出来了」判据。驱动等它才动手点 —— 实测外壳 frame
      // 480ms 就存在，但正文里要到 2.8 秒才出现这颗链接，早一步点必然点空
      // （_probe/probe-fm7.log）。
      shellPainted: /选择其他登录模式|其他登录方式|手机号登录/.test(bodyText),
      // 同屏会挂着好几个 URS frame（每点一次「手机号登录/注册」就多挂一个，旧的
      // 不会销毁）。其中一个是初始化失败的壳，正文是「服务器内部错误，请您稍后再试」，
      // 但它照样有手机号框和验证码框 —— 按「第一个有输入框的 frame」认表单会认到
      // 它身上，发码/登录就全打在空壳里。这里把这类 frame 标出来，选表单时跳过。
      brokenFrame: /服务器内部错误|系统繁忙|请稍后再试/.test(bodyText),
      // 风控没直接发码、把表单换成「让你自己发短信验证」那一屏时，页面里根本没有
      // 验证码框（实测只剩 #phoneipt 手机号框），码不会到。界面必须据此换文案，
      // 否则会显示「验证码已发送」，用户一直等一条永远不来的短信。
      smsFallback: /请发送短信进行验证|我已发送/.test(bodyText),
      captcha: captchaBox(),
      text: bodyText.slice(0, 180)
    });
  }
  if (op === 'mode') {
    var el0 = byText(/其他登录模式|其他登录方式/);
    return JSON.stringify({ clicked: clickEl(el0) });
  }
  if (op === 'openMode') {
    // 与 mode 的区别：**不要求可见**。
    //
    // 实测那颗 <a>「选择其他登录模式」的 computed style 是 visibility:hidden，
    // 要靠鼠标 hover 才显形（页面故意做成一排灰字，指到才亮）。旧的 mode 走
    // byText() + vis()，而 vis() 还要 offsetParent !== null，实测直接返回
    // clicked:false。这里只按「文本精确 + 有尺寸」选，再点它。
    var mbtn = null;
    var mans = document.querySelectorAll('a,span,div,li');
    for (var mi = 0; mi < mans.length; mi++) {
      var mn = mans[mi];
      var mt = (mn.textContent || '').trim();
      if (mt !== '选择其他登录模式' && mt !== '其他登录方式') continue;
      var mr = mn.getBoundingClientRect();
      if (mr.width < 2 || mr.height < 2) continue;
      var ms = null;
      try { ms = getComputedStyle(mn); } catch (me) {}
      if (ms && ms.display === 'none') continue;
      if (mbtn && mbtn.contains(mn)) mbtn = mn; else if (!mbtn) mbtn = mn;
    }
    if (!mbtn) return JSON.stringify({ ok: false, why: 'no-mode-entry' });
    try { mbtn.click(); } catch (me2) {}
    return JSON.stringify({ ok: true, tag: mbtn.tagName });
  }
  if (op === 'agreeThenMode') {
    // 条款勾选框：页面上有一个 13x13 的原生 checkbox（实测可选中），
    // 但它的 click() 不会让页面「同意」——真正的开关是它旁边那个 styled span。
    // 两处都点一下最省事，反正都是幂等操作。
    var agreed = false, how = [];
    var boxes = document.querySelectorAll('input[type="checkbox"]');
    for (var bi = 0; bi < boxes.length; bi++) {
      var c = boxes[bi];
      if (!c.checked) { try { c.click(); } catch (e) {} }
      how.push('input' + bi + '=' + c.checked);
    }
    // 文本「同意」附近的 styled 方框
    var all = document.querySelectorAll('span,div,label,i');
    for (var k3 = 0; k3 < all.length; k3++) {
      var n3 = all[k3];
      var t3 = (n3.textContent || '').trim();
      if (t3.length > 60 || !/服务条款/.test(t3)) continue;
      var par = n3.parentElement;
      if (!par) break;
      var kids = par.children;
      for (var j3 = 0; j3 < kids.length; j3++) {
        var kid = kids[j3];
        if (kid === n3) continue;
        if (kid.tagName === 'A' || kid.tagName === 'INPUT') continue;
        var rr = kid.getBoundingClientRect();
        // 那个小方框大约 12~20px
        if (rr.width >= 8 && rr.width <= 24 && rr.height >= 8 && rr.height <= 24) {
          try { kid.click(); agreed = true; how.push('box'); } catch (e) {}
        }
        break;
      }
      break;
    }

    // 「手机号登录/注册」：精确匹配，别用宽松正则扫全页（会拖住求值）
    var btn = null;
    var as = document.querySelectorAll('a');
    for (var ai = 0; ai < as.length; ai++) {
      var at = (as[ai].textContent || '').trim();
      if (at === '手机号登录/注册' || at === '手机号登录') { btn = as[ai]; break; }
    }
    if (!btn) {
      // 退化：按「包含手机号登录且很短」找
      for (var ai2 = 0; ai2 < as.length; ai2++) {
        var at2 = (as[ai2].textContent || '').trim();
        if (/手机号登录/.test(at2) && at2.length < 16) { btn = as[ai2]; break; }
      }
    }
    if (btn) { try { btn.click(); } catch (e) {} }

    return JSON.stringify({
      agreed: agreed, how: how.join(','), clicked: !!btn,
      btnText: btn ? (btn.textContent || '').trim().slice(0, 20) : '',
      hasInput: !!phoneInput(),
    });
  }
  if (op === 'fillPhone') {
    var inp = phoneInput();
    if (!inp) return JSON.stringify({ ok: false, why: 'no-input' });
    inp.focus();
    setValue(inp, String(A.phone || ''));
    return JSON.stringify({ ok: true, value: inp.value });
  }
  // ---- 区号（+86 那个假下拉）----
  // 官方表单里它是纯前端假下拉：id=mobile-itl-div、data-code=+86-，
  // 点开之后跳出 div.j-country.u-country，里面是几百个
  // a[data-code="+852-"]。所以「选区号」= 先点开、再点那一项。
  // 注意这里在 DRIVER_JS 的模板字符串里，注释不能出现反引号。
  if (op === 'countryState') {
    var cc0 = document.getElementById('mobile-itl-div');
    if (!cc0) return JSON.stringify({ ok: false, why: 'no-itl' });
    return JSON.stringify({
      ok: true,
      code: String(cc0.getAttribute('data-code') || ''),
      label: (cc0.textContent || '').trim(),
    });
  }
  if (op === 'openCountry') {
    var cc1 = document.getElementById('mobile-itl-div');
    if (!cc1) return JSON.stringify({ ok: false, why: 'no-itl' });
    clickEl(cc1);
    return JSON.stringify({ ok: true });
  }
  if (op === 'pickCountry') {
    var want = '+' + String(A.cc || '').replace(/[^0-9]/g, '') + '-';
    var list = document.querySelectorAll('a[data-code]');
    var hit = null;
    for (var q = 0; q < list.length; q++) {
      if (String(list[q].getAttribute('data-code') || '') !== want) continue;
      if (!seen(list[q])) continue;
      hit = list[q];
      break;
    }
    if (!hit) return JSON.stringify({ ok: false, why: 'no-option' });
    clickEl(hit);
    var cc2 = document.getElementById('mobile-itl-div');
    return JSON.stringify({ ok: true, code: String(cc2 ? cc2.getAttribute('data-code') : '') });
  }
  if (op === 'sendCode') {
    var b = sendBtn();
    if (!b) return JSON.stringify({ ok: false, why: 'no-button' });
    clickEl(b);
    return JSON.stringify({ ok: true });
  }
  if (op === 'captcha') {
    return JSON.stringify({ shown: captchaBox() });
  }
  if (op === 'scrollToCaptcha') {
    var box = captchaBox();
    if (!box) return JSON.stringify({ ok: false });
    var t = __capEl || document.querySelector('#NECaptchaValidate');
    if (t && t.scrollIntoView) t.scrollIntoView({ block: 'center', inline: 'center' });
    return JSON.stringify({ ok: true, shown: captchaBox() });
  }
  if (op === 'fillCode') {
    var ci = codeInput();
    if (!ci) return JSON.stringify({ ok: false, why: 'no-input' });
    ci.focus();
    setValue(ci, String(A.code || ''));
    return JSON.stringify({ ok: true, value: ci.value });
  }
  if (op === 'login') {
    var btn = null;
    var all2 = document.querySelectorAll('a,button,div,span');
    for (var k2 = 0; k2 < all2.length; k2++) {
      var n2 = all2[k2];
      var t2 = (n2.textContent || '').replace(/\s+/g, '');
      if (t2 === '登录' && vis(n2)) btn = n2;
    }
    if (!btn) return JSON.stringify({ ok: false, why: 'no-login-btn' });
    clickEl(btn);
    return JSON.stringify({ ok: true });
  }
  if (op === 'pageText') {
    return JSON.stringify({ text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 240) });
  }
  return JSON.stringify({ ok: false, why: 'unknown-op:' + op });
})()
`;
