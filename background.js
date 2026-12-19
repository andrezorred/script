// BF Orders Monitor — service worker (Manifest V3).
// Polls boostingfactory.com for new orders and shows a browser notification + sound.

const ALARM_NAME = 'checkOrdersAlarm';
// Main polling loop runs every POLL_INTERVAL_MS while the monitor is enabled.
// The alarm (Chrome's minimum period is 30 s) only restarts the loop if the service worker was stopped.
const POLL_INTERVAL_MS = 5000;
const SLOW_INTERVAL_MS = 30000; // after captcha / errors, don't hammer the site
const CHECK_INTERVAL_MINUTES = 0.5;
const ORDERS_URL = 'https://www.boostingfactory.com/profile/available/true';
const ORDER_PAGE_URL = 'https://www.boostingfactory.com/profile/order/'; // + oID
const MAX_SENT_IDS = 500;
const MAX_BEEPS = 5;
const ALL_VAL_REGIONS = ['NA', 'EUROPE', 'MIDDLE EAST (EU)'];

// Keys shown as "current → desired" rank; "rent" orders have only valorant_rent_current_division.
const CURRENT_KEYS = ['current_valorant_division', 'valorant_rent_current_division', 'current_level', 'current_lol_division'];
const DESIRED_KEYS = ['desired_valorant_division', 'desired_level', 'desired_lol_division'];
const OPTION_KEYS = [...CURRENT_KEYS, ...DESIRED_KEYS];
// Hidden from the "Options" line: duplicated in other fields.
const HIDDEN_OPTION_KEYS = ['valorant_region'];
const EMPTY_VALUES = ['', 'no', '0'];

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const formatKey = (key) => key.split('_').map(capitalize).join(' ');

async function setStatus(lastStatus) {
  await chrome.storage.local.set({ lastStatus });
}

async function fetchOrders(captcha) {
  const body = 'forOrders%5Bpage_num%5D=1&forOrders%5Btype_completed%5D=&captcha=' + (captcha ? 'true' : 'false');
  return fetch(ORDERS_URL, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json, text/javascript, */*; q=0.01',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body,
  });
}

async function readJson(response) {
  const text = await response.text();
  try {
    return { data: JSON.parse(text), text };
  } catch (e) {
    return { data: null, text };
  }
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Play beep on new orders',
  });
}

async function playSound(count = 1) {
  try {
    const { soundEnabled, customSoundUrl, soundVolume } =
      await chrome.storage.local.get(['soundEnabled', 'customSoundUrl', 'soundVolume']);
    if (!soundEnabled) return;
    await ensureOffscreen();
    await chrome.runtime.sendMessage({
      action: 'playSound',
      count,
      customUrl: customSoundUrl || undefined,
      volume: soundVolume === undefined ? 70 : soundVolume,
    });
  } catch (e) {
    console.error('Sound error:', e);
  }
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    priority: 2,
  });
}

const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Optional Telegram delivery. Bot token and chat id are entered by the user in the popup
// and stored in chrome.storage.local — nothing is hard-coded in the source.
async function sendTelegram(text) {
  const { telegramBotToken: token, telegramChatId: chatId } =
    await chrome.storage.local.get(['telegramBotToken', 'telegramChatId']);
  if (!token || !chatId) return { ok: false, skipped: true, error: 'Telegram не настроен' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || !json.ok) {
      const error = (json && json.description) || `HTTP ${res.status}`;
      console.error('Telegram error:', error);
      return { ok: false, error };
    }
    return { ok: true };
  } catch (e) {
    console.error('Telegram network error:', e && e.message);
    return { ok: false, error: 'Сетевая ошибка' };
  }
}

function describeOrder(order) {
  const opts = order.options && typeof order.options === 'object' ? order.options : {};
  const current = CURRENT_KEYS.map((k) => opts[k]).filter(Boolean).join(' ');
  const desired = DESIRED_KEYS.map((k) => opts[k]).filter(Boolean).join(' ');
  const rank = current && desired ? `${current} → ${desired}` : current || desired;

  const optionsText = Object.entries(opts)
    .filter(([key, val]) => !OPTION_KEYS.includes(key) && !HIDDEN_OPTION_KEYS.includes(key)
      && !EMPTY_VALUES.includes(String(val).trim().toLowerCase()))
    .map(([key, val]) => `${formatKey(key)}: ${val}`)
    .join(', ');

  const lines = [];
  if (rank) lines.push(`Rank: ${rank}`);
  lines.push(`Region: ${order.region || '—'}`);
  lines.push(`Price: $${order.bpay}`);
  if (order.approxTime) lines.push(`Time: ${order.approxTime}`);
  if (optionsText) lines.push(`Options: ${optionsText}`);
  return { title: `${order.opName || 'New order'} (${order.orderGame}) #${order.oID}`, message: lines.join('\n') };
}

// Returns true when the next request should wait longer (captcha / error).
// Telegram message format: numbered, labelled lines, then ALL non-empty options.
function telegramText(order, index) {
  const opts = order.options && typeof order.options === 'object' ? order.options : {};
  const current = CURRENT_KEYS.map((k) => opts[k]).filter(Boolean).join(' ');
  const desired = DESIRED_KEYS.map((k) => opts[k]).filter(Boolean).join(' ');
  const rank = current && desired ? `${current} → ${desired}` : current || desired;
  const optionLines = Object.entries(opts)
    .filter(([, val]) => val !== null && val !== undefined && String(val).trim() !== '')
    .map(([key, val]) => `- ${escapeHtml(formatKey(key))}: ${escapeHtml(val)}`);

  const lines = [`${index}. 🌍 <b>Регион:</b> ${escapeHtml(order.region || '—')}`];
  if (rank) lines.push(`🏆 <b>Ранк:</b> ${escapeHtml(rank)}`);
  lines.push(`💰 <b>Цена:</b> $${escapeHtml(order.bpay)}`);
  lines.push(`🎮 <b>Заказ:</b> ${escapeHtml(order.opName || '—')}`);
  lines.push('⚙️ <b>Опции:</b>' + (optionLines.length ? '\n' + optionLines.join('\n') : ' - Не указаны'));
  return lines.join('\n');
}

async function checkOrders() {
  // Never let two checks run at the same time (e.g. a restarted service worker overlapping the old one).
  if (!navigator.locks) return runCheck();
  return navigator.locks.request('bf-check', { ifAvailable: true }, (lock) => (lock ? runCheck() : false));
}

async function runCheck() {
  try {
    const state = await chrome.storage.local.get([
      'isEnabled', 'sentOrderIds', 'sessionCount', 'selectedRegions',
      'valorantEnabled', 'arcEnabled',
    ]);
    if (!state.isEnabled) return false;
    await chrome.storage.local.set({ lastCheck: Date.now() });

    let response = await fetchOrders(false);
    if (response.url.includes('captcha')) {
      const { captchaAlerted } = await chrome.storage.local.get('captchaAlerted');
      if (!captchaAlerted) {
        notify('bf-captcha', 'BoostingFactory', 'На сайте появилась капча! Пройдите её в браузере.');
        await chrome.storage.local.set({ captchaAlerted: true });
      }
      await setStatus('captcha');
      console.warn('Captcha detected.');
      return true;
    }
    await chrome.storage.local.set({ captchaAlerted: false });

    let { data, text } = await readJson(response);
    if (!data) {
      if (text.includes('too frequently')) {
        console.warn('Rate limited, retrying with captcha=true...');
        try {
          response = await fetchOrders(true);
          ({ data, text } = await readJson(response));
        } catch (e) {
          console.error('Captcha retry failed:', e);
        }
        if (!data) {
          console.error('Still rate limited after retry:', text);
          await setStatus('error');
          return true;
        }
      } else {
        console.error('Failed to parse JSON from BF:', text);
        await setStatus('error');
        return true;
      }
    }

    await setStatus('ok');
    const orders = Array.isArray(data.orders) ? data.orders : [];

    // Only orders whose ID has not been seen before (and that match the filters) trigger an alert.
    const sent = new Set(state.sentOrderIds || []);
    const regions = state.selectedRegions || ALL_VAL_REGIONS; // same defaults as the popup
    const valorantOn = state.valorantEnabled !== false;
    const fresh = [];
    for (const order of orders) {
      const game = String(order.orderGame || '').toLowerCase();
      if (sent.has(String(order.oID))) continue;
      if (game === 'valorant') {
        if (!valorantOn || !regions.includes(order.region)) continue;
      } else if (game === 'arc-raiders') {
        if (!state.arcEnabled) continue;
      } else {
        continue;
      }
      fresh.push(order);
    }
    if (fresh.length) {
      // Remember the orders BEFORE notifying, so a failure or overlap can never re-send them.
      for (const order of fresh) sent.add(String(order.oID));
      await chrome.storage.local.set({
        sentOrderIds: [...sent].slice(-MAX_SENT_IDS),
        sessionCount: (state.sessionCount || 0) + fresh.length,
      });
      for (const [i, order] of fresh.entries()) {
        const { title, message } = describeOrder(order);
        notify(`bf-order-${order.oID}`, title, message);
        await sendTelegram(telegramText(order, i + 1));
      }
    }

    if (fresh.length) {
      console.log('New orders:', fresh.map((o) => o.oID));
      await playSound(Math.min(fresh.length, MAX_BEEPS)); // one beep per new order
    }
    return false;
  } catch (e) {
    console.error('Error fetching BF orders:', e);
    await setStatus('error');
    return true;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let loopRunning = false;

// Continuous polling. The chrome.storage call on every iteration also keeps the service worker alive.
async function pollLoop() {
  if (loopRunning) return;
  loopRunning = true;
  try {
    for (;;) {
      const { isEnabled } = await chrome.storage.local.get('isEnabled');
      if (!isEnabled) break;
      const slow = await checkOrders();
      await sleep(slow ? SLOW_INTERVAL_MS : POLL_INTERVAL_MS);
    }
  } finally {
    loopRunning = false;
  }
}

function startAlarm() {
  return chrome.alarms.create(ALARM_NAME, {
    delayInMinutes: CHECK_INTERVAL_MINUTES,
    periodInMinutes: CHECK_INTERVAL_MINUTES,
  });
}

chrome.notifications.onClicked.addListener((id) => {
  if (id.startsWith('bf-order-')) chrome.tabs.create({ url: ORDER_PAGE_URL + id.slice('bf-order-'.length) });
  else if (id.startsWith('bf-')) chrome.tabs.create({ url: 'https://www.boostingfactory.com/profile' });
  chrome.notifications.clear(id);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) pollLoop();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.action) {
    case 'testNotify':
      notify('bf-test', 'BF Orders Monitor', 'ТЕСТ: монитор работает, уведомления настроены!');
      sendTelegram('🔔 <b>ТЕСТ:</b> монитор работает, уведомления настроены!')
        .then((telegram) => sendResponse({ success: true, telegram }));
      return true;
    case 'setEnabled':
      (async () => {
        await chrome.alarms.clear(ALARM_NAME);
        if (msg.enabled) {
          // Fresh start: every order currently on the site is announced once.
          await chrome.storage.local.set({ sentOrderIds: [], sessionCount: 0 });
          await startAlarm();
          pollLoop();
        }
        sendResponse({ success: true });
      })();
      return true;
    case 'clearHistory':
      chrome.storage.local.set({ sentOrderIds: [], sessionCount: 0 }).then(() => sendResponse({ success: true }));
      return true;
    case 'testSound':
      playSound(1).then(() => sendResponse({ success: true }));
      return true;
  }
});

async function init(reason) {
  const { isEnabled } = await chrome.storage.local.get('isEnabled');
  if (isEnabled === undefined) {
    await chrome.storage.local.set({ isEnabled: false, sentOrderIds: [], sessionCount: 0 });
  }
  await chrome.alarms.clear(ALARM_NAME);
  if (isEnabled) {
    if (reason === 'startup') await chrome.storage.local.set({ sentOrderIds: [], sessionCount: 0 });
    await startAlarm();
    pollLoop();
  }
}

chrome.runtime.onInstalled.addListener(() => init('installed'));
chrome.runtime.onStartup.addListener(() => init('startup'));
