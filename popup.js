const ALL_VAL_REGIONS = ['NA', 'EUROPE', 'MIDDLE EAST (EU)'];
const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;

let valRegions = [];
let statusTimer;

function renderValRegions() {
  document.querySelectorAll('.region-btn[data-game="valorant"]').forEach((btn) => {
    btn.classList.toggle('active', valRegions.includes(btn.dataset.region));
  });
}
function saveFilters() {
  store.set({
    valorantEnabled: $('valorantEnabled').checked,
    arcEnabled: $('arcEnabled').checked,
    selectedRegions: valRegions,
  });
}

function setStatus(type, text) {
  $('statusDot').className = 'status-dot ' + type;
  $('statusText').textContent = text;
}
function flashStatus(type, text, restore) {
  setStatus(type, text);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(restore, 2000);
}
function formatTimeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  return s < 60 ? s + 's ago' : Math.floor(s / 60) + 'm ago';
}

function applyPowerState(on) {
  $('powerBtn').className = 'power-btn ' + (on ? 'on' : 'off');
  $('powerStatus').className = 'power-status ' + (on ? 'on' : 'off');
  $('powerStatus').textContent = on ? '● АКТИВЕН' : '● ВЫКЛЮЧЕН';
}
function idleStatus(on) {
  setStatus(on ? 'ok' : '', on ? 'Мониторинг активен' : 'Мониторинг выключен');
}

function renderStats(d) {
  $('statFound').textContent = d.sessionCount || 0;
  $('statMemory').textContent = (d.sentOrderIds || []).length;
  $('statLastCheck').textContent = d.lastCheck ? formatTimeAgo(d.lastCheck) : '—';
}

async function load() {
  const d = await store.get([
    'isEnabled', 'sessionCount', 'sentOrderIds', 'lastCheck', 'lastStatus', 'soundEnabled',
    'customSoundUrl', 'soundVolume', 'valorantEnabled', 'arcEnabled', 'selectedRegions',
    'telegramBotToken', 'telegramChatId',
  ]);
  $('tgToken').value = d.telegramBotToken || '';
  $('tgChatId').value = d.telegramChatId || '';
  applyPowerState(!!d.isEnabled);
  renderStats(d);
  $('soundToggle').checked = !!d.soundEnabled;
  $('customSoundUrl').value = d.customSoundUrl || '';
  $('valorantEnabled').checked = d.valorantEnabled !== false;
  $('arcEnabled').checked = !!d.arcEnabled;
  valRegions = (d.selectedRegions || ALL_VAL_REGIONS).filter((r) => ALL_VAL_REGIONS.includes(r));
  renderValRegions();
  const vol = d.soundVolume === undefined ? 70 : d.soundVolume;
  $('volumeSlider').value = vol;
  $('volumeValue').textContent = vol + '%';

  if (!d.isEnabled) setStatus('', 'Мониторинг выключен');
  else if (d.lastStatus === 'error') setStatus('error', 'Ошибка последнего запроса');
  else if (d.lastStatus === 'captcha') setStatus('captcha', 'Обнаружена капча!');
  else if (d.lastStatus === 'ok') setStatus('ok', 'Последний запрос успешен');
  else setStatus('loading', 'Ожидание первого запроса...');
}

// Game tabs
document.querySelectorAll('.game-tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.game-tab').forEach((t) => t.classList.remove('active', 'arc-active'));
    document.querySelectorAll('.game-panel').forEach((p) => p.classList.remove('visible'));
    const name = tab.dataset.tab;
    tab.classList.add(name === 'arc' ? 'arc-active' : 'active');
    $('panel-' + name).classList.add('visible');
  };
});

// Region filters
document.querySelectorAll('.region-btn[data-game="valorant"]').forEach((btn) => {
  btn.onclick = () => {
    const r = btn.dataset.region;
    valRegions = valRegions.includes(r) ? valRegions.filter((x) => x !== r) : [...valRegions, r];
    renderValRegions();
    saveFilters();
  };
});
$('valSelectAll').onclick = () => { valRegions = [...ALL_VAL_REGIONS]; renderValRegions(); saveFilters(); };
$('valSelectNone').onclick = () => { valRegions = []; renderValRegions(); saveFilters(); };
$('valorantEnabled').onchange = saveFilters;
$('arcEnabled').onchange = saveFilters;

// Power button
$('powerBtn').onclick = async () => {
  const { isEnabled } = await store.get('isEnabled');
  const next = !isEnabled;
  await store.set({ isEnabled: next });
  applyPowerState(next);
  setStatus(next ? 'loading' : '', next ? 'Запуск мониторинга...' : 'Мониторинг выключен');
  chrome.runtime.sendMessage({ action: 'setEnabled', enabled: next });
};

// Telegram settings (stored locally, never sent anywhere except api.telegram.org)
$('tgSaveBtn').onclick = async () => {
  const token = $('tgToken').value.trim();
  const chatId = $('tgChatId').value.trim();
  const tokenOk = !token || /^\d+:[\w-]{30,}$/.test(token);
  const chatOk = !chatId || /^(-?\d+|@\w+)$/.test(chatId);
  $('tgToken').classList.toggle('invalid', !tokenOk);
  $('tgChatId').classList.toggle('invalid', !chatOk);
  const { isEnabled } = await store.get('isEnabled');
  if (!tokenOk || !chatOk) return flashStatus('error', 'Неверный формат токена или Chat ID', () => idleStatus(isEnabled));
  await store.set({ telegramBotToken: token, telegramChatId: chatId });
  flashStatus('ok', token && chatId ? 'Telegram сохранён' : 'Telegram выключен', () => idleStatus(isEnabled));
};

// Test notification
$('testBtn').onclick = async () => {
  $('testBtn').disabled = true;
  setStatus('loading', 'Отправка теста...');
  const res = await chrome.runtime.sendMessage({ action: 'testNotify' });
  $('testBtn').disabled = false;
  const { isEnabled } = await store.get('isEnabled');
  const tg = res && res.telegram;
  if (!res || !res.success) flashStatus('error', 'Ошибка уведомления', () => idleStatus(isEnabled));
  else if (tg && !tg.ok && !tg.skipped) flashStatus('error', 'Telegram: ' + tg.error, () => idleStatus(isEnabled));
  else flashStatus('ok', tg && tg.ok ? 'Уведомление и Telegram отправлены!' : 'Уведомление показано!', () => idleStatus(isEnabled));
};

// Clear history
$('clearBtn').onclick = async () => {
  if (!confirm('Сбросить историю? Все заказы будут показаны заново.')) return;
  await chrome.runtime.sendMessage({ action: 'clearHistory' });
  $('statFound').textContent = '0';
  $('statMemory').textContent = '0';
  const { isEnabled } = await store.get('isEnabled');
  flashStatus('ok', 'История сброшена', () => idleStatus(isEnabled));
};

// Sound
$('soundToggle').onchange = () => store.set({ soundEnabled: $('soundToggle').checked });
$('customSoundUrl').oninput = () => {
  clearTimeout($('customSoundUrl')._t);
  $('customSoundUrl')._t = setTimeout(() => store.set({ customSoundUrl: $('customSoundUrl').value.trim() }), 400);
};
$('testSoundBtn').onclick = async () => {
  await store.set({ customSoundUrl: $('customSoundUrl').value.trim() });
  chrome.runtime.sendMessage({ action: 'testSound' });
};
$('volumeSlider').oninput = () => {
  const v = parseInt($('volumeSlider').value, 10);
  $('volumeValue').textContent = v + '%';
  store.set({ soundVolume: v });
};

load();
