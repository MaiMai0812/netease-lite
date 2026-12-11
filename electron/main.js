'use strict';
/**
 * Main process: window, IPC bridge to the NetEase API, image proxy, config store.
 *
 * The renderer is sandboxed with contextIsolation and talks to us only through
 * `window.ne` (see preload.js). No Node APIs leak into the page.
 */
const { app, BrowserWindow, ipcMain, protocol, shell, net, screen, dialog, Notification, session, Tray, Menu, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');

const { Netease, QUALITY } = require('./api/endpoints.js');
const { WebSession } = require('./web-session.js');
const { WebLoginWindow } = require('./web-login.js');
const { WebDriver } = require('./web-driver.js');
const { Downloader } = require('./download.js');
const { LocalIndex } = require('./local.js');
const { uploadFilesSkippingDupes, CLOUD_EXT } = require('./cloud-upload.js');
// 换源渠道列表（1.2.5）：用户可在 设置 →「歌曲源」里增删/停用，主进程负责把它同步给
// electron/api/unblock.js 的运行时列表（那边不再写死三条源）。
const unblockApi = require('./api/unblock.js');

// ---------------------------------------------------------------- profile dir
//
// Where the login and settings live. The portable build keeps them inside the
// folder (resources/app/data) so the whole thing stays copyable; that is the
// first candidate and the one that always wins in practice.
//
// This used to be described as "the launcher creates the directory because
// Chromium aborts with 0xC0000005 if it cannot create its own profile dir".
// That turned out not to be the case here: mkdirSync below runs before any
// window is created and is enough on its own, which was confirmed by launching
// the packaged exe with no arguments at all and watching it create
// resources/app/data and come up logged in. The fallback candidates only matter
// if the app folder itself is read-only.
//
// `app.getPath('userData')` is only safe once that directory exists; if it does
// not, calling it would take the process down, so it is wrapped.
function resolveUserDataDir() {
  const appRoot = path.join(__dirname, '..');
  const candidates = [
    path.join(appRoot, 'data'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'NeteaseLite'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'NeteaseLite'),
    path.join(require('node:os').tmpdir(), 'NeteaseLite'),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch { /* try the next candidate */ }
  }
  return null;
}

const userDataDir = resolveUserDataDir();
if (userDataDir) {
  try {
    app.setPath('userData', userDataDir);
    app.setPath('sessionData', userDataDir);
  } catch { /* already set by an explicit --user-data-dir */ }
} else {
  console.error('[main] 找不到可写的用户数据目录，登录状态将无法保存');
}

// `neimg://` lets the page show NetEase CDN art without ever hitting a
// referer/CORS wall: we fetch in the main process and stream bytes back.
protocol.registerSchemesAsPrivileged([
  { scheme: 'neimg', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true, stream: true } },
]);

const ne = new Netease();

/**
 * 网页会话桥（`electron/web-session.js`）：一个隐藏的 Chromium 窗口，加载
 * music.163.com 后由**页面自己**发验证码 / 验证码登录那两条请求。
 *
 * 为什么非要绕这一圈：服务端按「这次请求处在什么会话」决定短信验证码发几位。
 * 主进程再怎么拼 cookie / Referer / UA，`sDeviceId`、`ntes_utid`、`WM_NI`、
 * `WM_NIKE` 这些由页面 JS 生成的指纹都补不出来，TLS 指纹也不一样 —— 于是拿到的
 * 一直是 4 位码（见 `api/endpoints.js` 的 `sendCaptcha`）。
 *
 * 只在备用通道发码 / 验证码登录时创建窗口，确认登录后释放。
 */
const webSession = new WebSession();
ne.attachWebSession(webSession);

/**
 * 网页登录窗口：加载网易云官方登录页，用户在上面点「获取验证码」（6 位通道，
 * 带易盾滑块），登录成功后 cookie 从这里回到主进程。
 */
const webLogin = new WebLoginWindow({
  onCookie: async (cookieStr) => {
    // 复用「粘贴 Cookie 登录」那条已经验证过的路径：先问 account 接口确认
    // 这份 cookie 真的能换来账号信息，再落盘 —— 免得把一份没登录成功的 cookie
    // 存进配置，下次启动又是一个「看起来登录了其实没有」的状态。
    const r = await applyCookieLogin(cookieStr);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auth:webLoginResult', r);
    }
  },
});

/**
 * 驱动登录（B 方案）：隐藏窗口里跑官方登录页，界面画在我们自己的登录弹窗里。
 *
 * 与上面的 `webLogin` 的区别：那个是「整个官方页面给用户看」，这个是
 * 「官方页面在后台跑，用户只看到我们画的手机号/验证码/滑块」。
 */
const webDriver = new WebDriver();

/** 轮询驱动会话里的 MUSIC_U，登录成功后把整段 cookie 交给主进程。 */
let drivePoll = null;
let drivePollGeneration = 0;
function startDrivePoll() {
  stopDrivePoll();
  const generation = drivePollGeneration;
  drivePoll = setInterval(async () => {
    try {
      const ck = await webDriver.cookies();
      if (generation !== drivePollGeneration) return;
      if (ck && ck.MUSIC_U) {
        stopDrivePoll();
        const str = Object.entries(ck).map(([k, v]) => `${k}=${v}`).join('; ');
        const r = await applyCookieLogin(str);
        if (r.ok) closeDrive().catch(() => {});
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('auth:webLoginResult', r);
        }
      }
    } catch { /* 窗口关掉了就算了 */ }
  }, 1200);
}
function stopDrivePoll() {
  drivePollGeneration++;
  if (drivePoll) { clearInterval(drivePoll); drivePoll = null; }
}

// A close waits only for work that had already started. A new open waits for
// that close, rather than queuing behind unrelated warm-up work. Capture the
// previous close promise by value to keep rapid close/open/close acyclic.
let driveLifecycleGeneration = 0;
let driveClosePromise = Promise.resolve();
let driveWarm = null;
const driveTasks = new Set();
const DRIVE_CANCELLED = { ok: false, cancelled: true, message: '登录窗口已关闭' };
function runDriveTask(work) {
  const generation = driveLifecycleGeneration;
  const closing = driveClosePromise;
  const active = () => generation === driveLifecycleGeneration;
  const task = (async () => {
    await closing;
    if (!active()) return DRIVE_CANCELLED;
    const result = await work(active);
    return active() ? result : DRIVE_CANCELLED;
  })();
  driveTasks.add(task);
  const settled = () => { driveTasks.delete(task); };
  task.then(settled, settled);
  return task;
}
function closeDrive() {
  stopDrivePoll();
  driveLifecycleGeneration++;
  driveWarm = null;
  const closing = driveClosePromise;
  const pending = [...driveTasks];
  driveClosePromise = Promise.allSettled([closing, ...pending]).then(() => webDriver.close());
  return driveClosePromise;
}

/** 未登录启动和打开登录页签时预热，保留原有的快速发码路径。 */
function warmDrive() {
  if (driveWarm) return driveWarm;
  const task = runDriveTask(async (active) => {
    try {
      const r = await webDriver.open();
      if (!active()) return DRIVE_CANCELLED;
      if (r && r.ok === false) return r;
      const form = await webDriver.ensurePhoneForm();
      return form && form.ok === false ? form : { ok: true };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  });
  driveWarm = task;
  task.then((result) => {
    if (driveWarm === task && !result.ok) driveWarm = null;
  });
  return task;
}

// 皮肤 id → 窗口首帧底色。加皮肤时这里要跟着加，否则冷启动会闪一下经典黑的深灰。
// 取值与 skins.css / mini.css 里各皮肤的 --bg-0 对齐。
const SKIN_BG = {
  classic: '#1a1a1c',
  light: '#f6f7f9',
  swiss: '#f5f2eb',
  sunset: '#121010',
  arcade: '#f7f8f3',
};
const SKIN_IDS = Object.keys(SKIN_BG);

let mainWindow = null;
let config = {
  cookie: '',
  quality: 'exhigh',
  volume: 0.7,
  muted: false,
  // 皮肤：'classic'（经典黑，默认）| 'light'（现代白）| 'swiss'（瑞士风）
  //      | 'sunset'（落日余晖）| 'arcade'（街机风）
  skin: 'classic',
  // 设置页里那些开关，见 renderer/js/settings.js 的 DEFAULTS
  // 其中 `settings.unblockVip`（会员曲目换源，1.2.0）**默认开**。它会把音频换成
  // 第三方来源的字节，属于「听到的东西变了」的功能；但把它默认关掉的后果是
  // 「下了会员曲还是报没版权，而且没人知道要去设置里拨一下」—— 1.2.0 首版就
  // 是这么翻车的。想只听网易源的人自己去关。
  // 原理、限制和实测记录都在 electron/api/unblock.js 顶部。
  settings: {},
  // 左侧栏个性化：被隐藏的 data-side 键名
  sideHidden: [],
  // 缓存目录（第 13 点）。空串 = 跟随 Electron 默认位置（userData 下的 Cache）。
  // 它必须在 app ready 之前交给 app.setPath('cache')，所以是在模块加载阶段读的，
  // 不能等到 whenReady 里的 loadConfig()。
  cacheDir: '',
  // 下载（第 5 点）：{ dir, quality, organize, template }
  // dir 空串 = 系统的「音乐」文件夹；organize: none | artist | album
  download: {},
};
let configPath = userDataDir ? path.join(userDataDir, 'config.json') : '';

// ---------------------------------------------------------------- config

/**
 * 换源开关的默认值。**必须和 renderer/js/settings.js 的 DEFAULTS.unblockVip 一致**：
 * 渲染层管显示、主进程管执行，两边默认值不同的话开关会「显示一个值、按另一个值跑」。
 */
const UNBLOCK_VIP_DEFAULT = true;

/**
 * 从配置里读换源开关，缺键时用默认值。
 *
 * 单独抽出来是因为有三处要读（启动时 / `config:get` / `config:set`），口径必须
 * 一致。主进程看不到渲染层那份 DEFAULTS，所以默认值在这里硬编码一份。
 *
 * ⚠️ 缺键不能简单 `!!`：老用户的 config.json 里根本没有这个键，`!!undefined`
 * 是 `false`，「默认开」在已有配置上就完全不生效 —— 1.2.0 首版正是这么翻车的
 * （用户升级后下会员曲依旧报「暂无版权」）。
 */
function readUnblockVip(cfg) {
  const v = cfg && cfg.settings ? cfg.settings.unblockVip : undefined;
  return v === undefined ? UNBLOCK_VIP_DEFAULT : !!v;
}

/**
 * 换源渠道列表（1.2.5）。存在 `config.settings.songSources`，缺键 / 非法时用内置三源。
 *
 * 渲染层另有一份内置定义（`settings.js` 的 defaultSources）用于首次显示，改内置源时
 * 两处要一起改；真正执行的是这里同步给 `unblockApi` 的那份。
 */
function defaultSongSources() {
  return unblockApi.BUILTIN_SOURCES.map((s) => ({ ...s, enabled: true }));
}

function readSongSources(cfg) {
  const v = cfg && cfg.settings ? cfg.settings.songSources : undefined;
  return Array.isArray(v) && v.length ? v : null;
}

// ---------------------------------------------------------------- 托盘（1.2.5）

/**
 * 「关闭窗口时显示托盘图标」开关（`config.settings.trayOnClose`，默认关）。
 *
 * 只在用户主动关掉主窗口时生效：窗口关掉后进程留在后台、任务栏托盘出现图标；
 * 托盘图标**平时不显示**，窗口一打开就撤掉。开关关着时行为完全不变 —— 关窗口
 * 就是退出，不留任何后台图标。
 */
const TRAY_ON_CLOSE_DEFAULT = false;

function readTrayOnClose(cfg) {
  const v = cfg && cfg.settings ? cfg.settings.trayOnClose : undefined;
  return v === undefined ? TRAY_ON_CLOSE_DEFAULT : !!v;
}

let tray = null;
/** 真正退出（托盘菜单「退出」/ 系统关机）时置 true，放行窗口的 close 事件。 */
let quitting = false;

function trayIconPath() {
  return path.join(__dirname, '..', 'renderer', 'assets', 'icon.ico');
}

function hideTray() {
  if (tray && !tray.isDestroyed()) {
    try { tray.destroy(); } catch { /* 已经没了 */ }
  }
  tray = null;
}

/** 从托盘回到主窗口：窗口还在就显示、没了就重建；同时撤掉托盘图标。 */
function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
  hideTray();
}

/** 关掉主窗口后把图标放进任务栏托盘（只在这一刻出现）。 */
function showTray() {
  if (tray && !tray.isDestroyed()) return;
  const img = nativeImage.createFromPath(trayIconPath());
  if (img.isEmpty()) return; // 图标读不出来就别放一个空白托盘
  tray = new Tray(img);
  tray.setToolTip('网易云音乐 Lite');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

// ---------------------------------------------------------------- 检查更新（1.2.5）

const UPDATE_REPO = 'MaiMai0812/netease-lite';

function versionParts(v) {
  return String(v || '').replace(/^v/i, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
}

/** a>b 返回 1，相等 0，a<b -1。 */
function compareVersion(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 问 GitHub 要 latest release（不带登录态，公共接口）。 */
async function checkUpdate() {
  const current = app.getVersion();
  try {
    const res = await net.fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'netease-lite-update', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return { ok: false, current, error: `GitHub 返回 HTTP ${res.status}` };
    const j = await res.json();
    const tag = String(j.tag_name || '');
    const latest = tag.replace(/^v/i, '');
    return {
      ok: true,
      current,
      latest,
      tag,
      newer: compareVersion(latest, current) > 0,
      notes: typeof j.body === 'string' ? j.body : '',
      url: j.html_url || '',
    };
  } catch (e) {
    return { ok: false, current, error: e && e.message ? e.message : '网络请求失败' };
  }
}

/** 递归覆盖拷贝（不删除目标里多出来的旧文件；app 目录只增改不删）。 */
function copyDirOver(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirOver(s, d);
    else {
      try { fs.copyFileSync(s, d); } catch (e) { console.error('[update] copy failed', d, e.message); }
    }
  }
}

function runTar(args) {
  return new Promise((resolve, reject) => {
    execFile('tar.exe', args, { windowsHide: true }, (err, _so, se) => {
      if (err) reject(new Error(String(se || err.message || err)));
      else resolve();
    });
  });
}

/**
 * 增量更新：只下这个 tag 的**源码包**（几 MB），解压后覆盖 `resources/app` 里的
 * electron / renderer / scripts / package.json；`data`（登录态、索引、下载历史）
 * 原样保留，不动 180MB 的 Electron 运行时和 exe。最后自动重启。
 */
async function downloadAndApply(tag) {
  const ver = String(tag || '').replace(/^v/i, '');
  if (!/^[0-9A-Za-z._-]+$/.test(ver)) return { ok: false, error: '非法版本号' };
  const send = (payload) => {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:progress', payload); } catch { /* 忽略 */ }
  };
  const zipUrl = `https://github.com/${UPDATE_REPO}/archive/refs/tags/${encodeURIComponent(tag)}.zip`;
  const tmpZip = path.join(app.getPath('temp'), `netease-lite-update-${ver}.zip`);
  const tmpDir = path.join(app.getPath('temp'), `netease-lite-update-${ver}`);
  try {
    send({ phase: 'download', received: 0, total: 0 });
    const res = await net.fetch(zipUrl, { headers: { 'User-Agent': 'netease-lite-update' } });
    if (!res.ok) return { ok: false, error: `下载失败 HTTP ${res.status}` };
    const total = Number(res.headers.get('content-length')) || 0;
    const out = fs.createWriteStream(tmpZip);
    const reader = res.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.write(Buffer.from(value));
      received += value.length;
      send({ phase: 'download', received, total });
    }
    await new Promise((resolve) => out.end(resolve));

    send({ phase: 'extract', received, total });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    await runTar(['-xf', tmpZip, '-C', tmpDir]);

    const dirs = fs.readdirSync(tmpDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    const root = dirs.length ? path.join(tmpDir, dirs[0].name) : tmpDir;
    const appDir = app.getAppPath(); // ...\resources\app
    for (const dir of ['electron', 'renderer', 'scripts']) {
      copyDirOver(path.join(root, dir), path.join(appDir, dir));
    }
    fs.copyFileSync(path.join(root, 'package.json'), path.join(appDir, 'package.json'));

    send({ phase: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 500)); // 让进度条把 100% 画出来
    app.relaunch();
    app.exit(0);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : '更新失败' };
  } finally {
    try { fs.rmSync(tmpZip, { force: true }); } catch { /* 忽略 */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

function loadConfig() {
  try {
    let raw = fs.readFileSync(configPath, 'utf8');
    // 外部编辑器 / PowerShell 的 Set-Content 会写 UTF-8 BOM，JSON.parse 会直接抛错，
    // 而这里的 catch 是「首次运行」用的，会把损坏的配置静默当成空配置（丢失登录态）。
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    Object.assign(config, JSON.parse(raw));
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.error('[config] load failed:', e.message);
  }
  if (config.cookie) ne.setCookieString(config.cookie);
  // 访客指纹（`_ntes_nnid` / `_ntes_nuid`）单独存：它们是匿名态下也需要的
  // 「浏览器会话」凭据，跟着 config.cookie 走会被「未登录时清空」带走。
  if (config.visitor) ne.setVisitor(config.visitor.nnid, config.visitor.nuid);
  // 换源开关存在 config.settings.unblockVip（和设置页其余开关一个地方），
  // 必须在任何一次 songUrl 之前同步过去，否则冷启动第一首歌按旧设置走。
  //
  // ⚠️ 这里**不能**写 `!!(config.settings && config.settings.unblockVip)`：
  // 老用户的 config.json 里根本没有这个键，`!!undefined` 是 `false`，于是
  // 「默认开」在已有配置上完全不生效 —— 1.2.0 首版就是这个坑，用户升级后
  // 下了会员曲依然报「暂无版权」。缺键时必须回落到 DEFAULTS 的 `true`。
  ne.setUnblockVip(readUnblockVip(config));
  // 换源渠道列表同理：冷启动第一次取流之前就得同步好，否则第一首歌还按旧的
  // 内置三源走（用户在设置里加的渠道要下一首才生效）。
  unblockApi.setSources(readSongSources(config));
}

let saveTimer = null;

/** 真正落盘的那一步，`saveConfig` 的定时器和退出前的 flush 都走它。 */
function writeConfigNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (e) {
    console.error('[config] save failed:', e.message);
  }
}

function saveConfig() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeConfigNow, 250);
}

/**
 * 退出前把还没落盘的那次改动写完。
 *
 * `saveConfig()` 有 250ms 防抖：清掉登录态之后 250ms 内关掉应用，config.json
 * 里留着的还是那条旧 Cookie，下次启动又得重走一遍自检才能清干净。
 */
function flushConfig() {
  if (saveTimer) writeConfigNow();
}

/** 只属于「当前账号」的那几个 cookie，清登录态时删掉它们，别的一概不动。 */
const AUTH_COOKIES = ['MUSIC_U', '__csrf'];

/**
 * 清掉登录凭据和缓存资料，其他设置、本地索引与下载记录保持原样。
 *
 * ⚠️ 这里**不能** `ne.cookies.clear()`。jar 里除了登录票据还躺着访客指纹
 * `_ntes_nnid` / `_ntes_nuid`，`client.js` 的 `ensureVisitor()` 明确写过
 * 「每次重新生成等于每次都是新访客，风控反而更差」：账号过期这种最常见的
 * 场景清掉它，等于让每个过期账号下次请求都换一张新面孔，反而更容易被风控
 * 盯上。所以只摘掉登录票据，指纹留着（config.visitor 里也另存了一份）。
 */
function clearAuthState() {
  for (const k of AUTH_COOKIES) ne.cookies.delete(k);
  ne.profile = null;
  config.cookie = '';
  config.profile = null;
  saveConfig();
}

// 主窗口与小窗同时查询状态时，同一账号只发一次自检请求。
let authCheck = null;

/**
 * 对 `token` 这份登录票据做一次自检。
 *
 * 同一份票据的并发调用共用同一个 promise —— 启动时主窗口、小窗、迷你窗
 * 会各问一次 `auth:state`，没有合流的话同一秒里会发三份一模一样的请求，
 * 风控看着就像异常流量。
 */
function ensureAccountCheck(token) {
  if (authCheck && authCheck.token === token) return authCheck.promise;
  const check = { token };
  check.promise = (async () => {
    try {
      // `account()` 默认不收 Set-Cookie：一次慢了几秒的探测不能拿响应里的
      // 旧票据去覆盖这期间刚登录进来的新会话。
      //
      // 4 秒而不是默认的 8 秒：这条请求就排在首帧前面（渲染层 `init()` 是
      // `await refreshAuth()` 之后才进首页），网通的时候 300ms 就回来了，真
      // 卡住的只会是断网 / 被风控 —— 那种情况下用户宁可看到界面，也不愿意
      // 对着空窗口等满 8 秒。
      const acct = await ne.account({ timeoutMs: 4000 });
      // 检查期间换了账号，这份结果属于上一个账号，直接丢弃。
      if (ne.cookies.get('MUSIC_U') !== token) return;
      // 服务端明确答「这份票据没有账号」，才把本地登录态清掉。
      if (!acct.loggedIn) clearAuthState();
    } catch { /* 网络 / 超时 / 风控异常：保留 Cookie 与上次资料，下次可重试 */ }
  })().finally(() => {
    if (authCheck === check) authCheck = null;
  });
  authCheck = check;
  return check.promise;
}

/**
 * 自检当前账号，必要时跟着换号重来。
 *
 * 一轮检查跑着的时候用户可能刚登上另一个号（浏览器登录、粘贴 Cookie、
 * 二维码），此时那份结果已经作废。这里循环到「检查过的票据就是当下手里
 * 这份」为止，最多三轮，避免有人在登录弹窗里反复切换时把主进程拖住。
 */
async function verifyCurrentAccount() {
  for (let round = 0; round < 3; round++) {
    if (!ne.isLoggedIn) return;
    const token = ne.cookies.get('MUSIC_U');
    // 刚登录完的那份资料就是当前账号的，不用再问一次。
    if (ne.profile) return;
    await ensureAccountCheck(token);
    if (ne.cookies.get('MUSIC_U') !== token && ne.isLoggedIn) continue;
    return;
  }
}

/**
 * 用一串 Cookie 登录，成功才落盘。
 *
 * `isLoggedIn` 只看 jar 里**有没有** MUSIC_U，伪造或过期的值一样能过；真正
 * 能证明这串 Cookie 有用的是 `/api/nuser/account/get` 回了 profile，所以必须
 * 先验一次才允许写进 config.json。
 *
 * 「粘贴 Cookie」和「网页版登录」两条路共用这里（用户 m46953：网页版能收到
 * 6 位验证码，让它拿 Cookie 再登进来）。
 */
async function applyCookieLogin(cookieStr) {
  ne.setCookieString(cookieStr);
  let verified = false;
  try {
    // 这条路径要收 Set-Cookie：服务端会顺带刷新 MUSIC_U / NMTID，登录后得留着。
    const acct = await ne.account({ absorb: true });
    verified = !!(acct && acct.profile);
  } catch { /* unverified — treated as a failed login below */ }
  const ok = verified && ne.isLoggedIn;
  if (ok) {
    config.cookie = ne.exportCookie();
    config.profile = ne.profile;
    saveConfig();
  } else {
    clearAuthState();
  }
  return {
    ok,
    loggedIn: ok,
    hasCookie: !!config.cookie,
    profile: ne.profile,
    uid: ne.profile ? ne.profile.userId : null,
  };
}

// ---------------------------------------------------------------- 缓存目录（第 13 点）
//
// Chromium 的缓存目录必须在 app ready 之前定好，`app.setPath('cache')` 之后
// 再改是无效的（缓存已经建好了）。而配置文件又只有我们知道在哪，所以这里在
// 模块加载阶段直接同步读一次 config.json，只取 cacheDir 一个字段 ——
// loadConfig() 到 whenReady 才跑，那时已经太晚。
//
// 默认留空：跟随 Electron 自己的 userData/Cache。用户在设置页改完之后
// 重启生效，这一点在设置页里写明了。
function earlyCacheDir() {
  if (!configPath) return '';
  try {
    let raw = fs.readFileSync(configPath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const j = JSON.parse(raw);
    return typeof j.cacheDir === 'string' ? j.cacheDir.trim() : '';
  } catch { return ''; }
}

// 实际生效的自定义目录。用户配了但目录不可用时会被清空 —— 这样 cache:get
// 报给设置页的状态跟真实情况一致，不会显示一个其实没用上的路径。
let cacheDir = earlyCacheDir();
if (cacheDir) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.accessSync(cacheDir, fs.constants.W_OK);
    app.setPath('cache', cacheDir);
  } catch (e) {
    console.error('[cache] 缓存目录不可用，回退到默认位置：', cacheDir, e.message);
    cacheDir = '';
  }
}

// ---------------------------------------------------------------- 下载（第 5 点）

/** 给所有活着的窗口广播一个事件（下载进度、本地索引变化都走它）。 */
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

/**
 * 本地扫描索引（m35069 第 2 点）。索引文件跟 config.json 同目录，但它单独
 * 一份 —— 几千条记录不能塞进每次改设置都要整份重写的 config.json。
 */
const localIndex = new LocalIndex({
  getIndexPath: () => (userDataDir ? path.join(userDataDir, 'local-index.json') : ''),
});

/**
 * 下载队列住在主进程（见 download.js 顶部的理由）。这里只负责接线：
 * 直链用 v1 方言（能指定 MP3 / FLAC 容器），事件广播给所有窗口，
 * 下载完弹一次系统通知。
 */
const downloader = new Downloader({
  getConfig: () => config,
  saveConfig,
  songUrl: (id, quality, encodeType) => ne.songUrlV1(id, quality, encodeType),
  // 下载时补音轨号 / 碟号（每日推荐等接口不回 no/cd），见 download.js 的
  // _fillTrackNumbers。
  songDetail: (ids) => ne.songDetail(ids),
  // 下载记录跟配置、本地索引放在同一个 userData 目录里：换 --user-data-dir
  // 跑 dev / 打包两套实例时，历史不会串到一起。
  historyPath: userDataDir ? path.join(userDataDir, 'download-history.json') : '',
  /**
   * 「这批歌里哪些本机已经有了」（m02599 第①点）。
   *
   * 判断必须走 `LocalIndex.resolve()` 而不是 `ids()`：前者会顺手 `existsSync`
   * 一次（用户在资源管理器里删掉的文件不会再算「有」），而且带音质比较 ——
   * 本地是 128k、用户这次要无损时返回 `satisfied: false`，那就该老实去下；
   * 本地无损、这次只要 320k 时算够，直接用本地的就行。
   */
  isLocal: (id, quality) => {
    const hit = localIndex.resolve(id, quality);
    return !!(hit && hit.satisfied);
  },
  /**
   * 把一条「确实下过、文件还在」的记录补回本地索引（用户 m05827）。
   *
   * 索引和下载记录本来该说同一件事，但索引出过漏记：文件下好了、记录也在，
   * 索引里却没有这一条 —— 界面上「已下载音乐」少一首，点下载又说「已有」。
   * 补进去之后两边一致，用户看得到也点得明白。
   */
  adopt: (id, file, quality) => {
    if (!localIndex.add(id, file, quality)) return false;
    broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
    return true;
  },
  /**
   * 下载失败时的措辞要跟着换源开关走。
   *
   * 换源开着却仍然失败 = 两条路都试过了；换源关着 = 压根没试。
   * 用户对这两种情况该做什么判断完全不同，所以不能都报同一句话。
   */
  unblockEnabled: () => !!ne.unblockVip,
  vipHint: (base) => (ne.unblockVip
    ? `${base}（换源也试过了，没找到这首歌的可用音频）`
    : `${base} —— 可在 设置 → 播放 → 「会员曲目换源播放」里打开换源`),
  emit: broadcast,
  onTaskDone: (task) => {
    // 下载完成 = 本机确实有这个文件了，顺手登记进本地索引：歌曲行上的「√」
    // 立刻亮起来，下次播这首歌也直接走本地文件，不必再请求一次直链。
    // 放在通知之前 —— 通知弹不出来（系统关了通知）不该连带索引也丢。
    if (task.state === 'done' && task.file) {
      // 档位一起登记（用户 m11461 第③点）：切音质时要靠它判断「本地这份够不够」，
      // 不记的话切到无损还是放同一个 320k 文件，听起来毫无变化。
      localIndex.add(task.songId, task.file, task.quality);
      broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
    }
    // 通知只在主窗口开着的时候弹；用户关了窗口还在下（进程还活着）也不打扰
    try {
      if (Notification.isSupported()) {
        new Notification({
          title: '下载完成',
          body: path.basename(task.file || ''),
          silent: true,
        }).show();
      }
    } catch { /* 通知失败不影响下载本身 */ }
  },
});

/**
 * 开机对账：下载记录里「done、文件确实还在」、索引里却没有的歌，补回索引（用户 m05827）。
 *
 * 以前 `LocalIndex.add()` 只改内存不落盘，一批歌下完之后进程一退，这几条索引
 * 就永久丢了 —— 文件在、「已下载音乐」少几首、点下载又说「已有」。这里每次启动
 * 对一遍账，存量数据自愈；`add()` 现在也自己落盘，不会再有新的漏记。
 */
try {
  const fixed = localIndex.reconcile(downloader.tasks);
  if (fixed.added) console.log(`[local] 补齐索引 ${fixed.added} 条，现共 ${fixed.total} 条`);
} catch (e) {
  console.error('[local] 索引对账失败', e);
}

// ---------------------------------------------------------------- window

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1000,
    minHeight: 640,
    show: false,
    frame: false,
    // 首帧底色跟着皮肤走，否则冷启动会先闪一下别的颜色再变过来。
    // 浅底皮肤共用一个近白底：它们之间差的是纸白/米色，冷启动那一帧看不出来，
    // 但要是用经典黑的深灰就会明显闪一下。
    backgroundColor: SKIN_BG[config.skin] || SKIN_BG.classic,
    titleBarStyle: 'hidden',
    // Taskbar / alt-tab / window icon. Points at the source tree copy so it works
    // both from `npm start` and from the packaged resources/app layout.
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      backgroundThrottling: false,
      // 首屏皮肤：preload 把它交给 boot.js，在样式表之前打到 <html data-skin>，
      // 否则切到「现代白」时会先闪一下黑底。
      // 版本号同理：`app.getVersion()` 只在主进程有，「关于」页要显示它。
      additionalArguments: ['--boot-skin=' + (config.skin || 'classic'), '--app-version=' + app.getVersion()],
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Surface renderer errors on the terminal so a broken page is not silent.
  const devMode = process.argv.includes('--dev');
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const tag = ['LOG', 'WARN', 'ERROR', 'DEBUG'][level] || 'LOG';
    if (!devMode && tag === 'LOG') return;
    console.log(`[renderer:${tag}] ${message}  (${(sourceId || '').split(/[\\/]/).pop()}:${line})`);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer] gone:', details.reason, details.exitCode);
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[renderer] did-fail-load', code, desc, url);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (devMode) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  const emit = (evt) => () => mainWindow && mainWindow.webContents.send('window:state', { event: evt, maximized: mainWindow.isMaximized() });
  mainWindow.on('maximize', emit('maximize'));
  mainWindow.on('unmaximize', emit('unmaximize'));
  mainWindow.on('enter-full-screen', emit('enter-full-screen'));
  mainWindow.on('leave-full-screen', emit('leave-full-screen'));

  // External links open in the real browser, never in-app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  // 关闭按钮：开了「关闭窗口时显示托盘图标」就把窗口收起来、托盘出现图标；
  // 关着开关就照旧真的关掉（下面 `closed` 里退出）。
  mainWindow.on('close', (e) => {
    if (quitting) return;
    if (!readTrayOnClose(config)) return;
    e.preventDefault();
    mainWindow.hide();
    showTray();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    closeMini(true);
    // 网页会话是一个隐藏窗口。它在的时候 `window-all-closed` 永远不会触发
    // （最后一个可见窗口关掉了，但隐藏窗口还活着），进程就会带着一个看不见的
    // Chromium 窗口留在后台。所以主窗口一关就把它一起收掉；收完若已没有可见
    // 窗口，直接退出 —— 不依赖 `window-all-closed` 的触发时序。
    webSession.destroy();
    const visible = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
    if (!visible.length) app.quit();
  });
}

// ---------------------------------------------------------------- image proxy

const imgCache = new Map(); // url -> { type, data }
// Image size varies from tiny 40 KB avatars to multi-megabyte covers. Keep an LRU
// by actual payload bytes rather than a count so a few large images cannot quietly
// pin hundreds of MB in the main process. Oversized images still return normally;
// they simply bypass this opportunistic cache.
const IMG_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const IMG_CACHE_MAX_ENTRIES = 400;
let imgCacheBytes = 0;
const imgInflight = new Map();

function cacheImage(url, entry) {
  const bytes = entry.data.byteLength;
  if (bytes > IMG_CACHE_MAX_BYTES) return;
  const previous = imgCache.get(url);
  if (previous) {
    imgCache.delete(url);
    imgCacheBytes -= previous.data.byteLength;
  }
  while (imgCache.size && (imgCache.size >= IMG_CACHE_MAX_ENTRIES || imgCacheBytes + bytes > IMG_CACHE_MAX_BYTES)) {
    const oldest = imgCache.keys().next().value;
    const removed = imgCache.get(oldest);
    imgCache.delete(oldest);
    imgCacheBytes -= removed.data.byteLength;
  }
  imgCache.set(url, entry);
  imgCacheBytes += bytes;
}

async function fetchImage(rawUrl) {
  // The API hands back a mix of http:// and https:// CDN URLs. Electron's
  // net.fetch fails on the plain-http ones (502), while the same asset over
  // https loads fine, so normalise the scheme before hitting the network.
  const url = rawUrl.replace(/^http:\/\//i, 'https://');
  if (imgCache.has(url)) {
    const hit = imgCache.get(url);
    imgCache.delete(url);
    imgCache.set(url, hit); // LRU bump; byte accounting unchanged
    return hit;
  }
  // A grid can request the same avatar/cover in adjacent frames. Share the
  // in-flight network fetch so concurrent misses don't briefly multiply buffers.
  const pending = imgInflight.get(url);
  if (pending) return pending;
  const task = (async () => {
    const res = await net.fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://music.163.com/',
      },
    });
    if (!res.ok) throw new Error('image HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    const entry = { type: res.headers.get('content-type') || 'image/jpeg', data: buf };
    cacheImage(url, entry);
    return entry;
  })();
  imgInflight.set(url, task);
  try {
    return await task;
  } finally {
    if (imgInflight.get(url) === task) imgInflight.delete(url);
  }
}

function registerImageProtocol() {
  protocol.handle('neimg', async (request) => {
    try {
      const target = new URL(request.url).searchParams.get('u');
      if (!target) return new Response('missing u', { status: 400 });
      const { type, data } = await fetchImage(target);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': type,
          'Cache-Control': 'public, max-age=86400, immutable',
        },
      });
    } catch (e) {
      return new Response('', { status: 502 });
    }
  });
}

// ---------------------------------------------------------------- 悬浮小窗
//
// 第 6 / 7 点：把主窗口收成一个悬浮小窗。小窗是独立的 BrowserWindow —— 音频仍然
// 只由主窗口里的那一个 <audio> 播放，小窗只负责显示状态、把操作转发回主窗口
// （见 renderer/js/mini.js）。
//
// 两个难点都在主进程解决：
//   1. 拖动。渲染进程拿不到窗口外的鼠标位置，所以拖动期间由这里轮询
//      screen.getCursorScreenPoint()，按位移移动窗口。
//   2. 贴边吸附 + 缩进屏幕。吸附后窗口大部分移出屏幕只留一条边，之后同样靠轮询
//      光标位置决定"滑进来"还是"滑出去"。透明无边框窗口只有卡片本身覆盖的区域
//      才会派发 mouseenter/mouseleave，靠事件判断会漏掉从屏幕外划入的那一段。

const MINI_SIZE = { v: { width: 320, height: 470 }, h: { width: 420, height: 96 } };
const MINI_SNAP = 56;          // 窗口边缘距屏幕边缘多少像素以内算"拖到边缘了"
const MINI_PEEK = 6;           // 缩进屏幕后仍留在屏幕内的宽度
const MINI_HOVER_PAD = 4;      // 判定"鼠标在小窗上"的容差
const MINI_HIDE_DELAY = 420;   // 鼠标移开后延迟多久缩回去，避免手抖闪烁
const MINI_SLIDE_MS = 190;     // 滑入 / 滑出动画时长

const mini = {
  win: null,
  mode: 'v',
  dock: null,        // 'left' | 'right' | 'top' | 'bottom' | null
  hidden: false,     // 是否已缩进屏幕
  shownBounds: null, // 吸附状态下完全显示时的位置
  hiddenBounds: null,
  drag: null,        // { cursor, origin, timer }
  poll: null,        // 吸附后的光标轮询
  hideTimer: null,
  slide: null,
};

function miniSend(channel, payload) {
  if (mini.win && !mini.win.isDestroyed()) mini.win.webContents.send(channel, payload);
}
function mainSend(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/**
 * 小窗是主窗口「收起来」的形态。关掉小窗 / 从小窗跳回主界面时，主窗口如果直接
 * show() 会硬生生弹出来，和收起时的过渡不对称。这里让渲染进程先给 <body> 挂上
 * `.main-in` 类（入场动画的起始状态），收到它的回执后再显示窗口。
 *
 * 顺序不能反：先 show() 再挂类会先闪一帧完全不透明的界面，然后跳回透明重新
 * 淡入，看起来像闪屏。所以这里是「通知渲染进程 → 等回执 → show」，并带一个
 * 兜底定时器 —— 万一页面还没监听到（或渲染进程卡住），窗口不能一直不显示。
 */
let appearTimer = null;
function mainAppear() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('window:appear');
  clearTimeout(appearTimer);
  appearTimer = setTimeout(showMainNow, 400);
}

function showMainNow() {
  clearTimeout(appearTimer);
  appearTimer = null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
}

function workAreaFor(win) {
  const b = win.getBounds();
  const pt = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  return screen.getDisplayNearestPoint(pt).workArea;
}

function clampToWorkArea(b, work) {
  return {
    x: Math.min(Math.max(b.x, work.x), work.x + work.width - b.width),
    y: Math.min(Math.max(b.y, work.y), work.y + work.height - b.height),
  };
}

/** 某个方向吸附后，"完全显示"和"缩进屏幕"两种位置的坐标。 */
function dockPositions(edge, work, size) {
  const w = size.width;
  const h = size.height;
  switch (edge) {
    case 'left':
      return {
        shown: { x: work.x, y: work.y },
        hidden: { x: work.x - w + MINI_PEEK, y: work.y },
      };
    case 'right':
      return {
        shown: { x: work.x + work.width - w, y: work.y },
        hidden: { x: work.x + work.width - MINI_PEEK, y: work.y },
      };
    case 'top':
      return {
        shown: { x: work.x + Math.round((work.width - w) / 2), y: work.y },
        hidden: { x: work.x + Math.round((work.width - w) / 2), y: work.y - h + MINI_PEEK },
      };
    default: // bottom
      return {
        shown: { x: work.x + Math.round((work.width - w) / 2), y: work.y + work.height - h },
        hidden: { x: work.x + Math.round((work.width - w) / 2), y: work.y + work.height - MINI_PEEK },
      };
  }
}

/**
 * 主进程没有动画版 setBounds，自己按显示器刷新率步进做一次缓出滑动。
 *
 * 第 15 点（移出 / 移入卡顿）沿用拖动那套做法，原来的实现有三个毛病：
 *  1) `setInterval(…, 16)` 节拍是死的，和显示器刷新率对不上 —— 60Hz 下每帧会
 *     多跑或少跑一次，144Hz 上更明显，滑动看起来一顿一顿的。现在改成自调度的
 *     `setTimeout`，间隔按当前显示器刷新率算（`miniDragInterval()`，取不到就 60Hz）。
 *  2) 每帧都在无条件下发 `setPosition`，哪怕这一帧算出来的坐标和上一帧一模一样。
 *     缓出曲线在两端变化极小，头尾好几帧坐标是重复的，空调用白白吃掉合成时间。
 *     现在先比坐标，真变了才动窗口。
 *  3) 透明窗口滑动时，渲染进程那边歌词的 mask-image 和高亮发光都要按新尺寸重算，
 *     这在滑动途中是纯浪费，而且会让窗口边缘出现撕裂感。滑动期间给渲染进程发
 *     `mini:sliding`，让 <body> 挂上 `.is-sliding` 把这两项昂贵合成临时关掉
 *     （同 `.is-dragging`，见 mini.css），滑完再恢复。
 */
function slideMini(target, done) {
  if (!mini.win || mini.win.isDestroyed()) return;
  // 顶掉上一次滑动时必须用 stopMiniSlide()，它会顺手把 `.is-sliding` 摘掉。
  // 这里不能只 clearTimeout：滑出滑入会被轮询互相打断（鼠标一直停在窗口上，
  // miniShow 会在 miniHide 刚开始时把窗口又拉回来），而这次新的滑动如果算出来
  // 「已经在目标位置」，下面就会提前 return，那个 true 就再也没人收回 ——
  // 歌词的 mask 和发光会一直关着，比卡顿更糟。
  stopMiniSlide();
  const from = mini.win.getBounds();
  const dx = target.x - from.x;
  const dy = target.y - from.y;
  if (!dx && !dy) { if (done) done(); return; }

  const state = { timer: null, x: from.x, y: from.y };
  mini.slide = state;
  const interval = miniDragInterval();
  const t0 = Date.now();
  // 滑动期间关掉昂贵的合成；结束（含窗口被销毁、被新滑动顶掉）时一定要恢复
  miniSend('mini:sliding', true);
  let announced = true;
  const finish = () => {
    if (announced) { announced = false; miniSend('mini:sliding', false); }
  };

  const step = () => {
    if (mini.slide !== state) { finish(); return; }
    if (!mini.win || mini.win.isDestroyed()) { mini.slide = null; finish(); return; }
    const p = Math.min(1, (Date.now() - t0) / MINI_SLIDE_MS);
    const e = 1 - Math.pow(1 - p, 3); // ease-out cubic
    const nx = Math.round(from.x + dx * e);
    const ny = Math.round(from.y + dy * e);
    if (nx !== state.x || ny !== state.y) {
      state.x = nx;
      state.y = ny;
      mini.win.setPosition(nx, ny);
    }
    if (p >= 1) {
      mini.slide = null;
      finish();
      if (done) done();
      return;
    }
    state.timer = setTimeout(step, interval);
  };
  step();
}

/** 光标是否落在小窗（或它露在屏幕内那一条边）上。 */
function cursorOnMini() {
  if (!mini.win || mini.win.isDestroyed()) return false;
  const b = mini.win.getBounds();
  const p = screen.getCursorScreenPoint();
  let rect;
  if (mini.hidden) {
    const work = workAreaFor(mini.win);
    switch (mini.dock) {
      case 'left': rect = { x: work.x, y: b.y, width: MINI_PEEK + MINI_HOVER_PAD * 2, height: b.height }; break;
      case 'right': rect = { x: work.x + work.width - MINI_PEEK - MINI_HOVER_PAD * 2, y: b.y, width: MINI_PEEK + MINI_HOVER_PAD * 2, height: b.height }; break;
      case 'top': rect = { x: b.x, y: work.y, width: b.width, height: MINI_PEEK + MINI_HOVER_PAD * 2 }; break;
      default: rect = { x: b.x, y: work.y + work.height - MINI_PEEK - MINI_HOVER_PAD * 2, width: b.width, height: MINI_PEEK + MINI_HOVER_PAD * 2 };
    }
  } else {
    rect = { x: b.x - MINI_HOVER_PAD, y: b.y - MINI_HOVER_PAD, width: b.width + MINI_HOVER_PAD * 2, height: b.height + MINI_HOVER_PAD * 2 };
  }
  return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
}

function miniShow() {
  if (!mini.win) return;
  // 先撤掉待执行的缩回定时器：鼠标只要回到窗口上，之前那次「移出」就不算数了。
  // 这一句必须放在下面的提前 return 之前 —— 窗口还没缩回去时 mini.hidden 仍是
  // false，会被提前 return 挡掉，定时器留着照样把窗口收走，表现就是
  // 「鼠标刚移回来窗口还是缩了」。
  clearTimeout(mini.hideTimer);
  mini.hideTimer = null;
  if (!mini.hidden) return;
  mini.hidden = false;
  slideMini(mini.shownBounds);
}

function miniHide() {
  if (mini.hidden || !mini.win || !mini.dock) return;
  // 缩回前再看一眼光标。轮询是 80ms 一跳，而宽限定时器可能正好在两次轮询之间
  // 到点 —— 用户在这个缝里把鼠标挪回窗口上时，miniShow() 还没来得及清定时器，
  // 窗口就被收走了。用户要的是「只要鼠标在窗口内就不缩回」，所以这里补最后一道
  // 判定：光标还在窗口上，就当这次「移出」没发生过，直接放弃缩回。
  if (cursorOnMini()) return;
  mini.hidden = true;
  slideMini(mini.hiddenBounds);
}

function startMiniPoll() {
  stopMiniPoll();
  mini.poll = setInterval(() => {
    if (!mini.win || mini.win.isDestroyed()) { stopMiniPoll(); return; }
    if (mini.drag) return; // 拖动时不动
    if (cursorOnMini()) {
      miniShow();
    } else if (!mini.hidden) {
      // 先给一点宽限时间，鼠标短暂移出去（比如去点别处）不立刻缩回
      if (!mini.hideTimer) mini.hideTimer = setTimeout(() => { mini.hideTimer = null; miniHide(); }, MINI_HIDE_DELAY);
    }
  }, 80);
}

function stopMiniPoll() {
  if (mini.poll) { clearInterval(mini.poll); mini.poll = null; }
  clearTimeout(mini.hideTimer);
  mini.hideTimer = null;
}

function undockMini() {
  stopMiniPoll();
  mini.dock = null;
  mini.hidden = false;
  mini.shownBounds = null;
  mini.hiddenBounds = null;
}

function createMiniWindow(mode) {
  const size = MINI_SIZE[mode] || MINI_SIZE.v;
  const work = screen.getPrimaryDisplay().workArea;
  // 设置里的「悬浮小窗始终置顶」，默认开
  const onTop = !(config.settings && config.settings.miniOnTop === false);
  const win = new BrowserWindow({
    width: size.width,
    height: size.height,
    x: work.x + work.width - size.width - 24,
    y: work.y + work.height - size.height - 24,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: onTop,
    title: '网易云音乐 Lite',
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      backgroundThrottling: false,
      additionalArguments: ['--mini-mode=' + mode, '--boot-skin=' + (config.skin || 'classic'), '--app-version=' + app.getVersion()],
    },
  });
  if (onTop) win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(__dirname, '..', 'renderer', 'mini.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    // 让主窗口把当前播放状态推过来
    mainSend('mini:opened', { mode });
  });
  win.on('closed', () => {
    stopMiniPoll();
    if (mini.slide) { clearTimeout(mini.slide.timer); mini.slide = null; }
    if (mini.drag && mini.drag.timer) clearTimeout(mini.drag.timer);
    mini.win = null;
    mini.dock = null;
    mini.hidden = false;
    mini.drag = null;
    // 小窗是主窗口"收起来"的形态，关掉它就该把主窗口放回来 —— 带一次浮现动效
    if (mainWindow && !mainWindow.isDestroyed()) mainAppear();
  });
  return win;
}

function openMini(mode) {
  const want = MINI_SIZE[mode] ? mode : 'v';
  if (mini.win && !mini.win.isDestroyed()) {
    if (mini.mode !== want) {
      // 换一种形态：直接重建，省得两套布局互相打架
      const old = mini.win;
      mini.win = null;
      old.destroy();
    } else {
      undockMini();
      mini.win.showInactive();
      mainSend('mini:opened', { mode: want });
      return { ok: true, mode: want };
    }
  }
  mini.mode = want;
  mini.win = createMiniWindow(want);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  return { ok: true, mode: want };
}

function closeMini() {
  if (mini.win && !mini.win.isDestroyed()) mini.win.close();
  return { ok: true };
}

/** 拖动结束：判断是否拖到了屏幕边缘，是就吸附并缩进屏幕。 */
function finishMiniDrag() {
  if (!mini.win || mini.win.isDestroyed()) return;
  const work = workAreaFor(mini.win);
  const b = mini.win.getBounds();
  const size = { width: b.width, height: b.height };
  const dist = {
    left: b.x - work.x,
    right: (work.x + work.width) - (b.x + b.width),
    top: b.y - work.y,
    bottom: (work.y + work.height) - (b.y + b.height),
  };
  let edge = null;
  let best = MINI_SNAP;
  for (const k of ['left', 'right', 'top', 'bottom']) {
    if (dist[k] < best) { best = dist[k]; edge = k; }
  }
  if (!edge) {
    undockMini();
    const p = clampToWorkArea(b, work);
    mini.win.setPosition(p.x, p.y);
    return;
  }
  const pos = dockPositions(edge, work, size);
  // 垂直于吸附方向的位置保留用户拖到的地方，别硬拽回中间
  if (edge === 'left' || edge === 'right') {
    pos.shown.y = Math.min(Math.max(b.y, work.y), work.y + work.height - size.height);
    pos.hidden.y = pos.shown.y;
  } else {
    pos.shown.x = Math.min(Math.max(b.x, work.x), work.x + work.width - size.width);
    pos.hidden.x = pos.shown.x;
  }
  mini.dock = edge;
  mini.shownBounds = pos.shown;
  mini.hiddenBounds = pos.hidden;
  mini.hidden = false;
  // 先完整露一下再缩进屏幕，用户才看得见"吸住了"
  slideMini(pos.shown, () => {
    clearTimeout(mini.hideTimer);
    mini.hideTimer = setTimeout(() => { mini.hideTimer = null; miniHide(); }, 700);
  });
  startMiniPoll();
}

/**
 * 拖动。渲染进程只负责"按下 / 松开"，真正的位置由主进程轮询系统光标算出来：
 * 窗口跟着光标走，指针在窗口里的相对位置保持不变，所以缩放比、跨屏 DPI 都不会
 * 造成偏移。窗口一边动一边发 IPC 会在高刷屏上抖，轮询没有这个问题。
 *
 * 第 14 点（拖动卡顿）优化了两处：
 *  1) 原来用 `setInterval(…, 16)`，节拍是死的，和显示器刷新率对不上 —— 60Hz 下
 *     每帧会多跑或少跑一次，高刷屏上更明显，窗口一顿一顿地追光标。现在改成
 *     自调度的 `setTimeout`，间隔按当前显示器的刷新率算（取不到就退回 60Hz）。
 *  2) 光标没动时也在调 `setPosition`。透明窗口每移动一次都要把整个表面重新合成
 *     一遍，空调用白白吃掉一帧合成时间。现在先比坐标，真变了才动窗口。
 * 渲染进程那边同时会给 <body> 挂 `.is-dragging`，把歌词 mask / 发光这类昂贵的
 * 合成开销临时关掉（见 mini.css）。
 */
function miniDragStep() {
  if (!mini.win || mini.win.isDestroyed() || !mini.drag) return;
  const d = mini.drag;
  const p = screen.getCursorScreenPoint();
  const nx = Math.round(p.x - d.ox);
  const ny = Math.round(p.y - d.oy);
  if (nx !== d.x || ny !== d.y) {
    d.x = nx;
    d.y = ny;
    mini.win.setPosition(nx, ny);
  }
  d.timer = setTimeout(miniDragStep, d.interval);
}

/** 拖动循环的节拍：跟随显示器刷新率，夹在 4~16ms 之间。 */
function miniDragInterval() {
  let hz = 0;
  try {
    const b = mini.win && !mini.win.isDestroyed() ? mini.win.getBounds() : null;
    const pt = b ? { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) } : screen.getCursorScreenPoint();
    const d = screen.getDisplayNearestPoint(pt);
    // displayFrequency 只有 Windows 上有，取不到就当 60Hz
    hz = Number(d && d.displayFrequency) || 0;
  } catch { hz = 0; }
  if (!(hz >= 30 && hz <= 360)) hz = 60;
  return Math.min(16, Math.max(4, Math.round(1000 / hz)));
}

/**
 * 中止正在进行的滑动（新滑动顶掉旧的、开始拖动、窗口关闭都走这里）。
 * 必须顺手把渲染进程的 `.is-sliding` 摘掉 —— 否则中途被打断时歌词的
 * mask / 发光就永远关着了，那比卡顿更糟。
 */
function stopMiniSlide() {
  if (!mini.slide) return;
  clearTimeout(mini.slide.timer);
  mini.slide = null;
  miniSend('mini:sliding', false);
}

function startMiniDrag() {
  if (!mini.win || mini.win.isDestroyed()) return;
  stopMiniSlide();
  clearTimeout(mini.hideTimer);
  mini.hideTimer = null;
  const b = mini.win.getBounds();
  const cur = screen.getCursorScreenPoint();
  mini.drag = {
    ox: cur.x - b.x,
    oy: cur.y - b.y,
    w: b.width,
    h: b.height,
    // 上一次真正下发的窗口坐标，用来跳过重复的 setPosition
    x: b.x,
    y: b.y,
    interval: 16,
    timer: null,
  };
  // 拖动期间不再吸附，也不做滑入滑出，否则会跟光标抢窗口
  mini.dock = null;
  mini.hidden = false;
  stopMiniPoll();
  mini.drag.interval = miniDragInterval();
  mini.drag.timer = setTimeout(miniDragStep, mini.drag.interval);
}

function endMiniDrag() {
  if (!mini.drag) return;
  clearTimeout(mini.drag.timer);
  mini.drag = null;
  finishMiniDrag();
}

// ---------------------------------------------------------------- IPC

/** Every renderer call lands here; method names map 1:1 onto Netease methods. */
const ALLOWED = new Set([
  // 用户 m47944：验证码登录回到应用内（接口打的仍是网页端那条），所以
  // 'sendCaptcha' / 'loginCaptcha' 回到白名单。
  'account', 'qrCreate', 'qrPoll', 'loginPhone', 'sendCaptcha', 'loginCaptcha', 'logout',
  'userPlaylists', 'playlistDetail', 'playlistTracks', 'dailyRecommend', 'recommendPlaylists',
  // songUrlV1 与 songUrl 是同一个操作的两个方言（v1 多一个 encodeType 参数，
  // 能指定拿 mp3 还是 flac）。下载队列在主进程里直接用它，渲染层要它是因为
  // 「这首歌到底能不能下成 MP3」要在菜单里提前算出来。
  'songDetail', 'songUrl', 'songUrlV1', 'songUrls', 'lyrics', 'comments', 'commentLike', 'likedIds',
  'playlistAdd', 'playlistRemove', 'playlistCreate', 'playlistDelete', 'playlistUpdate',
  'like', 'subscribePlaylist', 'scrobble', 'search', 'artistSongs', 'artistAllSongs', 'album',
  'userDetail', 'playRecord', 'dailyTask', 'userLevel', 'follows', 'followeds',
  'artistDetail', 'artistAlbums', 'artistDesc', 'artistSub', 'userFollow',
  'riskQr', 'riskQrStatus',
  // 榜单 / 播客（左侧栏新增的两个入口）
  'toplists', 'podcasts', 'podcastDetail', 'podcastPrograms',
  // 音乐云盘（m05071 第④点）
  'cloudSongs',
]);

function registerIpc() {
  ipcMain.handle('api', async (_e, { method, args = [] }) => {
    if (!ALLOWED.has(method)) return { ok: false, error: { code: -2, message: 'blocked method ' + method } };
    try {
      const result = await ne[method](...args);
      // A login can change the cookie jar; persist it.
      if (method === 'loginPhone' || method === 'loginCaptcha' || method === 'qrPoll' || method === 'logout') {
        config.cookie = ne.isLoggedIn ? ne.exportCookie() : '';
        saveConfig();
      }
      // 发码前会补访客指纹（见 client.ensureVisitor），顺手存下来，
      // 让下次启动还是同一个「浏览器会话」，而不是每次都是新访客。
      // 网页会话那条路（web-session.js）用的是自己的 persist: 分区，登录态由它自己
      // 维护；这里存的是主 jar 的访客指纹，用于网页会话起不来时的回落请求。
      if (method === 'sendCaptcha' || method === 'loginCaptcha') {
        config.visitor = ne.getVisitor();
        saveConfig();
      }
      return { ok: true, result };
    } catch (e) {
      return {
        ok: false,
        error: {
          code: e.code ?? -1,
          message: e.message || String(e),
          // 301 while logged out is the single most common failure.
          // -462 is NOT a login problem: the user is logged in and Netease is
          // asking for SMS verification before it allows the write. Marking it
          // needLogin made api.explain() answer "请先登录网易云账号", which is
          // both wrong and unactionable.
          needLogin: e.code === 301,
        },
      };
    }
  });

  // 启动恢复 Cookie 后先验证账号，再把状态交给界面加载歌单和自动签到。
  // 仅查询 account；断网、超时、风控或服务异常时保留现有登录态。
  ipcMain.handle('auth:state', async () => {
    await verifyCurrentAccount();
    if (!ne.isLoggedIn && (config.cookie || config.profile || ne.profile)) clearAuthState();
    if (ne.isLoggedIn && ne.profile) {
      if (JSON.stringify(ne.profile) !== JSON.stringify(config.profile)) {
        config.profile = ne.profile;
        saveConfig();
      }
    }
    // 离线时使用上次资料展示，但不回填 ne.profile，以便下次再验证。
    const profile = ne.isLoggedIn ? (ne.profile || config.profile || null) : null;
    // QR 和手机登录会更新 Cookie，状态查询时同步持久化。
    if (ne.isLoggedIn) {
      const fresh = ne.exportCookie();
      if (fresh && fresh !== config.cookie) { config.cookie = fresh; saveConfig(); }
    }
    return {
      loggedIn: ne.isLoggedIn,
      hasCookie: !!config.cookie,
      profile,
      uid: profile ? profile.userId : null,
    };
  });

  // Verifies the pasted cookie against the account endpoint before we keep it,
  // so the UI can say "invalid" instead of silently staying logged out.
  ipcMain.handle('auth:setCookie', async (_e, cookieStr) => applyCookieLogin(cookieStr));

  ipcMain.handle('auth:clearCookie', () => {
    clearAuthState();
    return { ok: true };
  });

  // ---- 网页登录（用户 m51012：直接把网页端登录页搬进软件）----
  //
  // 为什么不是再拼一次请求：用户实测 4 位码那条通道（客户端自己发）会 406，
  // 而网页登录页那条 6 位通道不会 —— 差别在于网页发码前会先跑一遍易盾人机
  // 验证（滑块），那个凭据拼参数复刻不出来。所以这里开真浏览器窗口加载官方
  // 登录页，滑块由用户自己拖（见 electron/web-login.js）。
  ipcMain.handle('auth:webLoginOpen', () => {
    webLogin.open();
    return { ok: true };
  });
  ipcMain.handle('auth:webLoginConfirm', () => webLogin.confirmManually());
  ipcMain.handle('auth:webLoginReset', () => webLogin.reset());
  ipcMain.handle('auth:webLoginClose', () => {
    webLogin.close();
    return { ok: true };
  });

  // ---- 驱动登录（B 方案）：官方页面在后台跑，界面我们画 ----
  ipcMain.handle('auth:driveOpen', () => runDriveTask(async (active) => {
    try {
      // 不排在预热后面，只等待上一次窗口销毁；现有窗口仍然毫秒级复用。
      const r = await webDriver.open();
      if (!active()) return DRIVE_CANCELLED;
      if (r && r.ok === false) return { ok: false, message: r.message || '官方登录页打不开' };
      startDrivePoll();
      const ef = await webDriver.ensurePhoneForm();
      return { ok: ef.ok, probe: ef.probe, steps: ef.steps };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  }));
  // 登录弹窗一打开就调它：只热身，不阻塞 UI，也不管成不成功。
  ipcMain.handle('auth:driveWarm', () => {
    warmDrive();
    return { ok: true };
  });
  ipcMain.handle('auth:driveProbe', () => webDriver.probe());
  // 填手机号带一次自愈（用户 m13804：点获取验证码卡很久，最后说「官方页面没找到
  // 手机号输入框」）。两种真实成因：
  //   ① 官方页把 `x-URS-iframe` 自己重挂了一遍，我们缓存的 frame 引用 detach 了
  //      → `fillPhone()` 内部会重认 frame 再填（见 web-driver.js）；
  //   ② 界面缓存了「驱动已就绪」，其实用户切过页签、窗口已经被 `driveClose` 关掉
  //      → 这里发现窗口没了就重新开一遍再填，而不是直接报错。
  //
  // 注意这里**不再先 await warmDrive()**：预热是个长任务（要等整页 + 点进表单），
  // 而 `webDriver.open()` 自己就是幂等的、复用窗口时是毫秒级。把两者串起来等于
  // 让用户替预热排队 —— 上一版「卡发送中」有很大一块就是排在这儿。
  ipcMain.handle('auth:driveFillPhone', (_e, phone, cc) => runDriveTask(async (active) => {
    const revive = async () => {
      try {
        if (!active()) return false;
        if (!webDriver.isOpen()) {
          const r = await webDriver.open();
          if (!active() || (r && r.ok === false)) return false;
          startDrivePoll();
        }
        await webDriver.ensurePhoneForm();
        return active() && webDriver.isOpen();
      } catch { return false; }
    };
    try {
      const r = await webDriver.fillPhone(phone, cc);
      if (!active()) return DRIVE_CANCELLED;
      if (r && r.ok) return r;
      if (!(await revive())) return active() ? r : DRIVE_CANCELLED;
      const ef = await webDriver.ensurePhoneForm();
      if (!active()) return DRIVE_CANCELLED;
      if (ef && ef.probe && (ef.probe.hasPhone || ef.probe.hasCode)) {
        const r2 = await webDriver.fillPhone(phone, cc);
        if (r2 && r2.ok) return r2;
        return { ...r2, probe: r2.probe || ef.probe };
      }
      return r;
    } catch (e) {
      if (!active()) return DRIVE_CANCELLED;
      const back = await revive();
      if (back) {
        try {
          return await webDriver.fillPhone(phone, cc);
        } catch (e2) {
          return { ok: false, message: String((e2 && e2.message) || e2) };
        }
      }
      return { ok: false, message: String((e && e.message) || e) };
    }
  }));
  ipcMain.handle('auth:driveSendCode', () => runDriveTask(() => webDriver.sendCode()));
  ipcMain.handle('auth:driveCaptcha', () => runDriveTask(() => webDriver.captcha()));
  ipcMain.handle('auth:driveCaptchaShot', (_e, box) => runDriveTask(() => webDriver.captchaShot(box)));
  ipcMain.handle('auth:driveFillCode', (_e, code) => runDriveTask(() => webDriver.fillCode(code)));
  ipcMain.handle('auth:driveLogin', () => runDriveTask(() => webDriver.login()));
  ipcMain.handle('auth:driveClose', async (_e, afterLogin) => {
    // 备用验证码通道也会用到隐藏窗口；切页签时要保留它，确认登录后才释放。
    if (afterLogin === true && ne.isLoggedIn) webSession.destroy();
    await closeDrive();
    return { ok: true };
  });

  /**
   * 滑块透传：把用户在我们 UI 上的鼠标动作，转发到隐藏窗口里的真实坐标。
   *
   * 易盾的滑块认 `isTrusted` 的指针事件，合成事件一律判失败 —— 所以只能把
   * 真实鼠标事件发进那个隐藏窗口。坐标由 UI 传（它知道滑块画在哪）。
   *
   * 转发逻辑在驱动里（`webDriver.pointer`），主进程只做参数透传 —— 早先这里是
   * 主进程直接调 `webDriver._cdp(...)`，等于让主进程去摸驱动的私有 CDP 通道，
   * 驱动换实现（现在只有滑块还走 CDP）就得跟着改。
   */
  ipcMain.handle('auth:drivePointer', async (_e, ev) => webDriver.pointer(ev));


  ipcMain.handle('config:get', () => ({
    ...config,
    cookie: undefined,
    hasCookie: !!config.cookie,
    // 把「缺键时的默认值」补进去再交给渲染层。不补的话，老配置里没有
    // `settings.unblockVip`，设置页那个开关会显示成关，而主进程实际按默认
    // 的「开」在跑 —— 开关显示的和做的不是一回事，比没有这个开关更糟。
    settings: {
      unblockVip: readUnblockVip(config),
      // 老配置没有 songSources 时给内置三源，设置页「歌曲源」才有东西可显示。
      songSources: readSongSources(config) || defaultSongSources(),
      // 关窗口收托盘的开关：老配置没有这个键时显示为关（默认行为 = 关窗口即退出）。
      trayOnClose: readTrayOnClose(config),
      ...(config.settings || {}),
    },
  }));
  ipcMain.handle('config:set', (_e, patch) => {
    Object.assign(config, patch);
    saveConfig();
    // 「悬浮小窗始终置顶」是主进程持有的属性，改完要立刻作用到已经开着的小窗上
    if (patch && patch.settings && mini.win && !mini.win.isDestroyed()) {
      const onTop = patch.settings.miniOnTop !== false;
      mini.win.setAlwaysOnTop(onTop, onTop ? 'floating' : 'normal');
    }
    // 换源开关改了要当场生效：用户点完开关回到播放页，下一首就该按新设置走，
    // 不能让人以为「设置没反应」而重启一次。
    if (patch && patch.settings && Object.prototype.hasOwnProperty.call(patch.settings, 'unblockVip')) {
      ne.setUnblockVip(readUnblockVip({ settings: patch.settings }));
    }
    // 换源渠道列表也当场生效（设置页每存一次都会带上完整 songSources）。
    if (patch && patch.settings && Object.prototype.hasOwnProperty.call(patch.settings, 'songSources')) {
      unblockApi.setSources(readSongSources({ settings: patch.settings }));
    }
    return { ok: true, config: { ...config, cookie: undefined } };
  });

  ipcMain.handle('quality:list', () => Object.entries(QUALITY).map(([k, v]) => ({ key: k, label: v.label })));

  // ------------------------------------------------------------ 缓存目录（第 13 点）

  /**
   * 默认缓存目录。
   *
   * ⚠️ 不能用 `app.getPath('cache')`：在 Windows 上它返回的是 `%APPDATA%`
   * **本身**（实测 Electron 33：`app.getPath('cache')` = `C:\Users\<用户>\AppData\Roaming`），
   * 不是应用自己的缓存子目录。拿它去统计会把整个 Roaming 算成"缓存 7.4 GB"，
   * 拿它去清理更会删掉别的软件的配置。Chromium 真正用的是 `userData/Cache`，
   * 这里就以它为准（`sessionData` 默认等于 `userData`）。
   */
  const defaultCacheDir = () => path.join(app.getPath('userData'), 'Cache');
  const effectiveCacheDir = () => cacheDir || defaultCacheDir();

  /**
   * 防止把不该删的目录当成缓存删掉。
   *
   * 缓存目录来自两处：用户手选的自定义目录，和上面的默认位置。两处都可能被
   * 配置写坏（比如早期版本把 cacheDir 写成了盘根或 Roaming），而 cache:trim
   * 是 `rm -rf` 级别的操作，所以删之前必须挡一道：系统级目录一律拒绝。
   */
  function isSafeCacheDir(dir) {
    let norm;
    try { norm = path.resolve(dir).toLowerCase(); } catch { return false; }
    if (!norm || norm === path.parse(norm).root.toLowerCase()) return false;
    for (const key of ['appData', 'userData', 'sessionData', 'home', 'documents', 'music', 'downloads', 'pictures', 'desktop', 'temp', 'videos']) {
      try {
        if (path.resolve(app.getPath(key)).toLowerCase() === norm) return false;
      } catch { /* 该平台没有这个 key，跳过 */ }
    }
    return true;
  }

  /** 当前生效的缓存目录（只读）。默认位置见 defaultCacheDir() 的注释。 */
  ipcMain.handle('cache:get', () => ({
    dir: effectiveCacheDir(),
    custom: !!cacheDir,
    fallback: defaultCacheDir(),
  }));

  /** 弹系统目录选择框；选中后写进 config，重启生效。 */
  ipcMain.handle('cache:choose', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择缓存目录',
      defaultPath: effectiveCacheDir(),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '使用此目录',
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (e) {
      return { ok: false, error: '目录不可写：' + e.message };
    }
    config.cacheDir = dir;
    saveConfig();
    return { ok: true, dir };
  });

  /** 恢复默认（跟随 Electron 的 userData/Cache）。 */
  ipcMain.handle('cache:reset', () => {
    config.cacheDir = '';
    saveConfig();
    return { ok: true, dir: defaultCacheDir() };
  });

  /**
   * 当前缓存占了多少字节（第 6 点「缓存最大大小」要显示）。
   *
   * 递归求和，但要跳过 Chromium 的 `Cache_Data` 之外那些目录里的小文件吗？不用 ——
   * 用户在设置页看到的应该是「这块目录总共占了多大」，跟他去资源管理器里右键
   * 看属性一致，只挑一部分反而对不上账。软链接不跟进去，免得绕成死循环。
   */
  ipcMain.handle('cache:size', async () => {
    const dir = effectiveCacheDir();
    let total = 0;
    let files = 0;
    const walk = async (d, depth) => {
      if (depth > 6) return;
      let entries;
      try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) { await walk(p, depth + 1); continue; }
        try { const st = await fsp.stat(p); total += st.size; files++; } catch { /* 正被写，跳过 */ }
      }
    };
    await walk(dir, 0);
    return { dir, bytes: total, files };
  });

  /** 按上限清理缓存（第 6 点）：超了就把整个 Cache 目录删掉重建。 */
  ipcMain.handle('cache:trim', async (_e, maxMb) => {
    const limit = Math.max(0, Number(maxMb) || 0);
    if (!limit) return { ok: true, skipped: true, bytes: 0 };
    const dir = effectiveCacheDir();
    // 兜底：宁可不清，也不能把 Roaming / 用户主目录这种地方整个删掉。
    if (!isSafeCacheDir(dir)) {
      return { ok: false, skipped: true, error: '缓存目录不像是应用自己的目录，已拒绝清理：' + dir };
    }
    let total = 0;
    const walk = async (d, depth) => {
      if (depth > 6) return;
      let entries;
      try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) { await walk(p, depth + 1); continue; }
        try { const st = await fsp.stat(p); total += st.size; } catch { /* 忽略 */ }
      }
    };
    await walk(dir, 0);
    if (total <= limit * 1024 * 1024) return { ok: true, skipped: true, bytes: total };

    // 清理策略：整个目录删掉重建是最干净的（Chromium 的缓存索引和文件是一套的，
    // 只删文件不删索引会让它下次启动对不上账）。但当前进程正把 Cache_Data 里的
    // data_0 / index 之类开着，rm -rf 撞上任何一个都会整个 EPERM 失败 —— 实测
    // 319MB 里一个都删不掉。所以退一步：逐个文件删，锁住的跳过，最后再收掉
    // 空目录。删不干净的账如实报回去，下次启动时 Chromium 自己会重建索引。
    let removed = 0;
    let locked = 0;
    const sweep = async (d, depth) => {
      if (depth > 6) return;
      let entries;
      try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) { await sweep(p, depth + 1); continue; }
        try {
          const st = await fsp.stat(p);
          await fsp.unlink(p);
          removed += st.size;
        } catch { locked++; }
      }
      // 目录空了就收掉；非空说明里面有锁住的，留着
      try {
        const rest = await fsp.readdir(d);
        if (!rest.length && d !== dir) await fsp.rmdir(d);
      } catch { /* 忽略 */ }
    };
    await sweep(dir, 0);
    try { await fsp.mkdir(dir, { recursive: true }); } catch { /* 已存在 */ }
    return { ok: true, bytes: total, cleared: removed, locked };
  });

  /**
   * 刷新：清掉所有缓存后重启（设置页的「刷新」）。
   *
   * 只清缓存，不动 cookie / localStorage —— 登录态和界面偏好都存在那儿，
   * 一起清掉等于把用户踢下线，那不是「刷新」而是「恢复出厂」。
   * 顺序上先尽量删盘上的缓存（复用 cache:trim 的逐文件删，锁住的跳过），
   * 再让 Chromium 自己清内存里的那份，最后重启。
   */
  ipcMain.handle('app:refresh', async () => {
    const dir = effectiveCacheDir();
    if (isSafeCacheDir(dir)) {
      const sweep = async (d, depth) => {
        if (depth > 6) return;
        let entries;
        try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const p = path.join(d, e.name);
          if (e.isSymbolicLink()) continue;
          if (e.isDirectory()) { await sweep(p, depth + 1); continue; }
          try { await fsp.unlink(p); } catch { /* 正被占用，交给 Chromium */ }
        }
        try {
          const rest = await fsp.readdir(d);
          if (!rest.length && d !== dir) await fsp.rmdir(d);
        } catch { /* 忽略 */ }
      };
      await sweep(dir, 0);
    }
    try {
      const ses = session.defaultSession;
      await ses.clearCache();
      await ses.clearStorageData({ storages: ['cachestorage', 'shadercache', 'serviceworkers'] });
    } catch { /* 清不掉也要把应用重启起来 */ }
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle('app:openExternal', (_e, url) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { ok: true };
  });

  // ------------------------------------------------------------ 检查更新（1.2.5）
  ipcMain.handle('update:check', () => checkUpdate());
  ipcMain.handle('update:download', (_e, { tag } = {}) => downloadAndApply(tag));

  // ------------------------------------------------------------ 下载（第 5 点）

  /** 当前下载设置 + 生效目录（没配过就是系统的「音乐」文件夹）。 */
  ipcMain.handle('download:settings', () => {
    const s = downloader.settings;
    return {
      ...s,
      dir: s.dir || '',
      effectiveDir: downloader.rootDir(),
      fallback: app.getPath('music'),
      custom: !!s.dir,
    };
  });

  /** 改下载设置。patch 里只认白名单字段，脏值一律落回默认。 */
  ipcMain.handle('download:set', (_e, patch) => {
    const cur = { ...downloader.settings };
    const p = patch || {};
    if (typeof p.dir === 'string') cur.dir = p.dir;
    // 音质收全部五档（用户 m36467 更正过口径：MP3 或 FLAC 都行，只要不是
    // 私有格式）。前三档下到 MP3，无损下到 FLAC，容器由 level 决定。
    // hires 档已按用户 m36690 第④点删除（与 lossless 同一音质）；渲染层还按老
    // 版本发过来的话直接折成无损，而不是丢掉这次修改。
    if (p.quality === 'hires') cur.quality = 'lossless';
    else if (['standard', 'higher', 'exhigh', 'lossless'].includes(p.quality)) cur.quality = p.quality;
    if (['none', 'artist', 'album'].includes(p.organize)) cur.organize = p.organize;
    // 模板留空就等于没有文件名，落回默认
    if (typeof p.template === 'string') cur.template = p.template.trim() || '{歌手名} - {歌曲名}';
    config.download = cur;
    saveConfig();
    return { ok: true, settings: { ...cur, effectiveDir: downloader.rootDir(), custom: !!cur.dir } };
  });

  /** 弹系统目录选择框挑下载位置。 */
  ipcMain.handle('download:chooseDir', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择下载目录',
      defaultPath: downloader.rootDir(),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '使用此目录',
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (e) {
      return { ok: false, error: '目录不可写：' + e.message };
    }
    config.download = { ...downloader.settings, dir };
    saveConfig();
    return { ok: true, dir, effectiveDir: downloader.rootDir() };
  });

  /** 恢复默认下载目录（系统的「音乐」文件夹）。 */
  ipcMain.handle('download:resetDir', () => {
    config.download = { ...downloader.settings, dir: '' };
    saveConfig();
    return { ok: true, dir: app.getPath('music') };
  });

  ipcMain.handle('download:add', (_e, payload) => {
    const { songs, quality } = payload || {};
    return downloader.enqueue(songs, quality);
  });
  ipcMain.handle('download:cancel', (_e, key) => downloader.cancel(key));
  ipcMain.handle('download:pause', (_e, key) => downloader.pause(key));
  ipcMain.handle('download:resume', (_e, key) => downloader.resume(key));
  // 批量：全部暂停 / 全部开始 / 清空（m02003 第②点）
  ipcMain.handle('download:pauseAll', () => downloader.pauseAll());
  ipcMain.handle('download:resumeAll', () => downloader.resumeAll());
  ipcMain.handle('download:clearAll', () => downloader.clearAll());
  ipcMain.handle('download:clearFinished', () => downloader.clearFinished());
  ipcMain.handle('download:list', () => downloader.tasks.map(({ _song, ...t }) => ({ ...t })));
  /** 在资源管理器里定位已下好的文件。 */
  ipcMain.handle('download:reveal', (_e, key) => {
    const t = downloader.tasks.find((x) => x.key === key);
    if (t && t.file) shell.showItemInFolder(t.file);
    return { ok: !!t };
  });

  // ------------------------------------------------------------ 本地扫描（m35069 第 2 点）

  /** 当前索引概况：条数、扫过的目录、更新时间。 */
  ipcMain.handle('local:info', () => localIndex.info());

  /** 已匹配到的歌曲 id（渲染层据此决定哪些行的「√」要亮）。 */
  ipcMain.handle('local:ids', () => localIndex.ids());

  /**
   * 索引的完整内容（m01537 第②点）：「已下载音乐」页按这份数据画列表。
   *
   * 以前这一页画的是下载任务，扫进来的歌在界面上不存在 —— 用户「能扫描出歌曲，
   * 但是不显示」就是这条断链。现在列表的数据源是本机索引，扫描和下载都往同一个
   * 地方写，扫到多少就能看到多少。
   */
  ipcMain.handle('local:entries', () => localIndex.entries());

  /**
   * 查一首歌的本地文件；没有 / 文件已被删就返回 null。
   *
   * 可选的第二个参数是「用户当前选的音质」（用户 m11461 第③点）。返回值里带
   * `satisfied`：本机这份够不够这一档。不够**也照样返回路径**（文件是好的，只是
   * 档位低），由渲染层决定去取新流；返回 null 只代表「本机没有 / 文件不见了」。
   * 切档那一刻要传 —— 否则索引里存着的 320k 会被当成「本地有」一直还回来。
   */
  ipcMain.handle('local:resolve', (_e, id, want) => localIndex.resolve(id, want));

  /**
   * 挑一个文件夹并扫描。
   *
   * 弹框和扫描都放主进程：渲染层没有 fs，而且几千个文件的递归遍历放渲染层
   * 会把界面卡住。songs 由渲染层给 —— 主进程不知道用户在哪个页面，
   * 而匹配的对象就是「这次会话里见过的所有歌」（见 renderer 的 scanDictionary）。
   *
   * 扫描改成异步 + 逐段广播进度（m00001 第②点）：以前 `localIndex.scan()`
   * 是同步跑完的，几千个文件要走十几秒，期间界面只有一个「扫描中…」的按钮，
   * 用户完全不知道它在动还是在卡死。
   */
  ipcMain.handle('local:choose', async (_e, songs) => {
    if (!mainWindow) return { ok: false, canceled: true };
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择音乐文件夹（按文件标签 / 文件名匹配本机已有的歌）',
      defaultPath: app.getPath('music'),
      properties: ['openDirectory'],
      buttonLabel: '扫描此文件夹',
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    try {
      const res = await localIndex.scanAsync(dir, songs || [], (p) => broadcast('local:progress', p));
      // 索引变了就广播，别的窗口（小窗）也能跟上
      broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
      return res;
    } catch (e) {
      return { ok: false, error: '扫描失败：' + ((e && e.message) || e) };
    }
  });

  /**
   * 上传本地音频到「音乐云盘」（用户 m05718）。
   *
   * 弹框多选 → 逐个串行上传，进度通过 `cloud:progress` 推回渲染层。
   * 返回 `{ ok, added, failed, canceled }`：全部成功时 `failed` 为空数组。
   */
  ipcMain.handle('cloud:upload', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择要上传到音乐云盘的歌曲',
      defaultPath: app.getPath('music'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '音频', extensions: CLOUD_EXT.map((e) => e.replace('.', '')) }],
      buttonLabel: '上传',
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    try {
      // 云盘里已经有「标题 + 歌手」都一样的歌就跳过（用户 m05942 第②点）
      const out = await uploadFilesSkippingDupes(ne, r.filePaths, (p) => broadcast('cloud:progress', p));
      return { ok: true, added: out.added, failed: out.failed, skipped: out.skipped.length, skippedNames: out.skipped };
    } catch (e) {
      return { ok: false, error: '上传失败：' + ((e && e.message) || e) };
    }
  });

  /** 直接扫一个已知目录（不弹框）：探针与重扫用，同样带进度。 */
  ipcMain.handle('local:scan', async (_e, payload) => {
    const { dir, songs } = payload || {};
    if (!dir) return { ok: false, error: '没有指定目录' };
    try {
      const res = await localIndex.scanAsync(dir, songs || [], (p) => broadcast('local:progress', p));
      broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
      return res;
    } catch (e) {
      return { ok: false, error: '扫描失败：' + ((e && e.message) || e) };
    }
  });

  /**
   * 走一遍索引，剔掉文件已经不在了的条目（「已下载音乐」页的「重新扫描」）。
   *
   * 没有目录可扫时可以重扫的只有「失效」这件事：`local:scan` 需要用户给目录，
   * 而这一页要回答的是「现在本机到底还有多少首」，所以走 prune。
   */
  ipcMain.handle('local:rescan', () => {
    const res = localIndex.prune();
    broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
    return res;
  });

  /**
   * 把一首歌从本地索引里剔掉（m36690 第⑥点）。
   *
   * 走这条路的只有一种情况：文件在、`existsSync` 也是 true，但 `<audio>`
   * 解不了码 —— 要么是没下完的半截文件，要么是扩展名和内容对不上。索引里
   * 留着它，「√」就会一直亮着，用户每次点播放都要再撞一次同样的错。
   *
   * 剔除后照例广播，别的窗口（小窗、歌单页）的标记也跟着灭。
   */
  ipcMain.handle('local:drop', (_e, id) => {
    const removed = localIndex.drop(id);
    if (removed) broadcast('local:changed', { ids: localIndex.ids(), info: localIndex.info() });
    return { ok: true, removed };
  });

  /** 清空索引（「清除本地索引」用）。 */
  ipcMain.handle('local:forget', () => {
    const res = localIndex.forget();
    broadcast('local:changed', { ids: [], info: localIndex.info() });
    return res;
  });

  /** 在资源管理器里定位某个本地文件。 */
  ipcMain.handle('local:reveal', (_e, id) => {
    const hit = localIndex.resolve(id);
    if (hit) shell.showItemInFolder(hit.file);
    return { ok: !!hit };
  });

  ipcMain.handle('window:control', (_e, action) => {
    if (!mainWindow) return { ok: false };
    switch (action) {
      case 'minimize': mainWindow.minimize(); break;
      case 'maximize': mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); break;
      case 'close': mainWindow.close(); break;
      case 'toggleDevTools': mainWindow.webContents.toggleDevTools(); break;
    }
    return { ok: true, maximized: mainWindow.isMaximized() };
  });

  // ------------------------------------------------------------ 封面另存为（第 9 点）

  /**
   * 把一张封面图存到用户挑的位置。
   *
   * 走主进程而不是渲染层的 `<a download>`：封面 URL 在 http:// 的 CDN 上，
   * 渲染成链接让 Chromium 自己下会因为同样的 http 问题拿不到内容；这里复用
   * `net.fetch`（已经把 scheme 升成 https）取字节，再让用户选路径。
   *
   * `suggestName` 只作为默认文件名，扩展名按响应头的 content-type 定，
   * 不信任调用方给的字符串。
   */
  ipcMain.handle('cover:save', async (_e, payload) => {
    if (!mainWindow) return { ok: false, canceled: true };
    const p = payload || {};
    const rawUrl = String(p.url || '');
    if (!/^https?:\/\//i.test(rawUrl)) return { ok: false, error: '无效的封面地址' };
    // 文件名里不能有路径分隔符和 Windows 保留字符
    const safe = String(p.name || '封面').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || '封面';
    try {
      const res = await net.fetch(rawUrl.replace(/^http:\/\//i, 'https://'), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Referer: 'https://music.163.com/',
        },
      });
      if (!res.ok) return { ok: false, error: '下载封面失败 HTTP ' + res.status };
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      const ext = type.includes('png') ? '.png' : type.includes('webp') ? '.webp' : type.includes('gif') ? '.gif' : '.jpg';
      const r = await dialog.showSaveDialog(mainWindow, {
        title: '保存封面',
        defaultPath: path.join(app.getPath('pictures'), safe + ext),
        filters: [{ name: '图片', extensions: [ext.slice(1)] }],
        buttonLabel: '保存',
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(r.filePath, buf);
      return { ok: true, file: r.filePath, bytes: buf.length };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // ------------------------------------------------------------ 悬浮小窗（第 6/7 点）

  ipcMain.handle('mini:open', (_e, mode) => openMini(mode));
  ipcMain.handle('mini:close', () => closeMini(false));
  ipcMain.handle('mini:focusMain', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainAppear();
    return { ok: true };
  });
  // 渲染进程已经把入场动画的起始状态挂好了，可以显示了
  ipcMain.on('window:shown', () => showMainNow());
  ipcMain.handle('mini:onTop', (_e, on) => {
    if (mini.win && !mini.win.isDestroyed()) mini.win.setAlwaysOnTop(!!on, 'floating');
    return { ok: true };
  });
  ipcMain.on('mini:dragStart', () => startMiniDrag());
  ipcMain.on('mini:dragEnd', () => endMiniDrag());
  // 小窗刚加载完就来要一次状态，主窗口负责把当前歌曲/歌词/进度推过来
  ipcMain.on('mini:hello', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mini:hello');
  });
  // 小窗 → 主窗口（播放控制、跳转）
  ipcMain.on('mini:cmd', (_e, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mini:cmd', payload);
  });
  // 主窗口 → 小窗（状态、队列）
  ipcMain.on('mini:state', (_e, payload) => miniSend('mini:state', payload));
  ipcMain.on('mini:queue', (_e, payload) => miniSend('mini:queue', payload));

  // ------------------------------------------------------------ 皮肤（第 8/9 点）

  ipcMain.handle('skin:get', () => ({ skin: config.skin || 'classic' }));
  ipcMain.handle('skin:set', (_e, skin) => {
    // 白名单校验：config.json 是可以手改的，脏值会让 <html> 上出现一个没有任何
    // 规则匹配的 data-skin，界面直接退化成裸样式。不认识就落回经典黑。
    const next = SKIN_IDS.includes(skin) ? skin : 'classic';
    config.skin = next;
    saveConfig();
    // 主窗口和小窗都要跟着换，小窗是独立进程，必须显式广播
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('skin:changed', next);
    }
    return { ok: true, skin: next };
  });
}

// ---------------------------------------------------------------- lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) showMainWindow();
      else {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    } else {
      createWindow();
    }
  });

  app.whenReady().then(() => {
    configPath = path.join(app.getPath('userData'), 'config.json');
    loadConfig();
    registerImageProtocol();
    registerIpc();
    createWindow();

    // 未登录仍沿用 500ms 预热，保留快速发码；已有账号无需常驻登录网页。
    // 若用户已主动关闭/切走登录页签，启动定时器也不能把窗口重新拉起来。
    const startupDriveGeneration = driveLifecycleGeneration;
    setTimeout(() => {
      if (!ne.isLoggedIn && startupDriveGeneration === driveLifecycleGeneration) warmDrive();
    }, 500);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) showMainWindow();
    });
  });

  // 关主窗口就退出：网页会话那个窗口是隐藏的，不能让「全关」永远不成立
  // （否则用户关了主界面，进程还带着一个看不见的 Chromium 窗口留在后台）。
  app.on('window-all-closed', () => {
    webSession.destroy();
    app.quit();
  });
  app.on('before-quit', () => {
    quitting = true;
    hideTray();
    webSession.destroy();
    stopDrivePoll();
    webDriver.close().catch(() => {});
    // 清登录态、改设置都是 250ms 防抖落盘的，退出这一下不 flush 就会丢。
    flushConfig();
  });
}

process.on('uncaughtException', (e) => console.error('[main] uncaught:', e));
