import { byId, request } from './ui.js';

const provider = document.body.dataset.provider;
const providerName = provider === 'quark' ? '夸克' : '百度网盘';
const status = byId('login-status');
const qr = byId('login-qr');
const refresh = byId('login-refresh');
const logout = byId('login-logout');
let timer;
let attempt;
let generation = 0;

async function api(path, body) {
  return request('/api/' + provider + '/' + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

function loggedIn() {
  attempt = undefined;
  qr.hidden = true;
  qr.removeAttribute('src');
  refresh.hidden = true;
  logout.hidden = false;
  status.textContent = '已登录。会话已加密保存在本机，重启后会自动恢复。回到播放器即可继续播放。';
}

function showError(error) {
  qr.hidden = true;
  qr.removeAttribute('src');
  refresh.hidden = false;
  status.textContent = error.message;
}

async function poll(id) {
  if (attempt !== id) return;
  try {
    const { state } = await api('poll', { id });
    if (attempt !== id) return;
    if (state === 'logged-in') loggedIn();
    else if (state === 'waiting') timer = setTimeout(() => poll(id), 2500);
    else showError(new Error('二维码已失效，请重新生成。'));
  } catch (error) {
    if (attempt === id) showError(error);
  }
}

async function start() {
  const current = ++generation;
  clearTimeout(timer);
  attempt = undefined;
  refresh.hidden = true;
  qr.hidden = true;
  status.textContent = '正在生成二维码…';
  try {
    const { id, qr: image } = await api('login', {});
    if (current !== generation) return;
    attempt = id;
    qr.src = image;
    qr.hidden = false;
    refresh.hidden = false;
    status.textContent = `请用手机上的${providerName} App 扫码确认。在手机上观看时，可用电脑或平板显示二维码。`;
    timer = setTimeout(() => poll(id), 2500);
  } catch (error) {
    if (current === generation) showError(error);
  }
}

refresh.addEventListener('click', start);
logout.addEventListener('click', async () => {
  try {
    await api('logout', {});
    logout.hidden = true;
    refresh.hidden = false;
    status.textContent = '已退出本机登录。';
  } catch (error) {
    status.textContent = error.message;
  }
});
window.addEventListener('pagehide', () => { generation++; clearTimeout(timer); attempt = undefined; });
window.addEventListener('pageshow', event => { if (event.persisted) initialize(); });

async function initialize() {
  const current = generation;
  try {
    const { loggedIn: active } = await api('status');
    if (current !== generation) return;
    if (active) loggedIn();
    else await start();
  } catch (error) {
    if (current === generation) showError(error);
  }
}

initialize();
