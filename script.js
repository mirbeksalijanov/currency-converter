'use strict';

/* =====================================================
   1. НАСТРОЙКИ
   ===================================================== */
const API_URL = 'https://open.er-api.com/v6/latest/USD'; // все курсы относительно доллара
const REQUEST_TIMEOUT_MS = 10000;      // таймаут запроса — 10 секунд
const CACHE_LIFETIME_MS = 60 * 60 * 1000; // курсы из кэша считаем свежими 1 час
const HISTORY_LIMIT = 5;               // сколько конвертаций хранить в истории
const FAVORITES_LIMIT = 6;             // максимум избранных пар
const MAX_AMOUNT = 1e12;               // защита от слишком больших чисел
const DEFAULT_PAIR = { from: 'USD', to: 'KGS' };

// Валюты, которые показываем первыми в списке
const POPULAR_CURRENCIES = ['USD', 'EUR', 'KGS', 'RUB', 'KZT', 'CNY', 'TRY', 'GBP', 'UZS'];

// Ключи для localStorage
const STORAGE_KEYS = {
  rates: 'currencyApp.rates',
  history: 'currencyApp.history',
  favorites: 'currencyApp.favorites',
  lastPair: 'currencyApp.lastPair',
};

/* =====================================================
   2. ЭЛЕМЕНТЫ СТРАНИЦЫ
   ===================================================== */
const els = {
  form: document.getElementById('convert-form'),
  amount: document.getElementById('amount-input'),
  from: document.getElementById('from-select'),
  to: document.getElementById('to-select'),
  swapButton: document.getElementById('swap-button'),
  convertButton: document.getElementById('convert-button'),
  status: document.getElementById('api-status'),
  message: document.getElementById('message'),
  loader: document.getElementById('loader'),
  result: document.getElementById('result'),
  resultFrom: document.getElementById('result-from'),
  resultValue: document.getElementById('result-value'),
  resultRate: document.getElementById('result-rate'),
  favoriteButton: document.getElementById('favorite-button'),
  copyButton: document.getElementById('copy-button'),
  refreshButton: document.getElementById('refresh-button'),
  updatedAt: document.getElementById('updated-at'),
  favorites: document.getElementById('favorites'),
  history: document.getElementById('history'),
};

/* =====================================================
   3. СОСТОЯНИЕ ПРИЛОЖЕНИЯ
   ===================================================== */
const state = {
  rates: null,        // { USD: 1, KGS: 87.4, ... }
  updatedAt: null,    // время обновления курсов (из API)
  lastResult: null,   // последняя конвертация { amount, from, to, value, rate }
  history: loadList(STORAGE_KEYS.history, isValidHistoryItem),
  favorites: loadList(STORAGE_KEYS.favorites, isValidPair),
  isLoading: false,
};

/* =====================================================
   4. LOCALSTORAGE (всё в try/catch: без хранилища приложение тоже работает)
   ===================================================== */
function loadFromStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (error) {
    return fallback; // хранилище недоступно или данные испорчены
  }
}

function saveToStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // Нет доступа к хранилищу (приватный режим, запрет) — просто не сохраняем
  }
}

// Загружаем список и отбрасываем некорректные записи
function loadList(key, isValid) {
  const list = loadFromStorage(key, []);
  return Array.isArray(list) ? list.filter(isValid) : [];
}

function isValidPair(pair) {
  return Boolean(pair) && typeof pair.from === 'string' && typeof pair.to === 'string';
}

function isValidHistoryItem(item) {
  return isValidPair(item) && Number.isFinite(item.amount) && Number.isFinite(item.value);
}

/* =====================================================
   5. РАБОТА С API
   ===================================================== */

// Своя ошибка: type помогает выбрать понятное сообщение
class ApiError extends Error {
  constructor(type, detail = '') {
    super(type);
    this.name = 'ApiError';
    this.type = type;
    this.detail = detail;
  }
}

// Универсальный запрос: fetch + таймаут 10 секунд + разбор JSON
async function fetchJson(url) {
  if (!navigator.onLine) {
    throw new ApiError('offline');
  }

  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (response.status === 429) throw new ApiError('rate-limit');
    if (!response.ok) throw new ApiError('server', response.status);

    return await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error.name === 'AbortError') throw new ApiError('timeout');
    if (error instanceof SyntaxError) throw new ApiError('bad-data');
    // TypeError от fetch = сеть недоступна или сервер не ответил
    throw new ApiError(navigator.onLine ? 'network' : 'offline');
  } finally {
    clearTimeout(timerId);
  }
}

// Загружаем курсы из API и проверяем ответ
async function loadRatesFromApi() {
  const data = await fetchJson(API_URL);

  if (data && data.result === 'error') {
    throw new ApiError(data['error-type'] === 'rate-limited' ? 'rate-limit' : 'bad-data');
  }
  if (!data || !data.rates || Object.keys(data.rates).length === 0) {
    throw new ApiError('empty');
  }

  return {
    rates: data.rates,
    updatedAt: data.time_last_update_unix * 1000 || Date.now(),
    savedAt: Date.now(),
  };
}

// Кэш курсов: не дёргаем API при каждом открытии страницы
function loadCachedRates() {
  const cache = loadFromStorage(STORAGE_KEYS.rates, null);
  const isValid = cache && cache.rates && typeof cache.rates === 'object' && Number.isFinite(cache.savedAt);
  return isValid ? cache : null;
}

function isCacheFresh(cache) {
  return Date.now() - cache.savedAt < CACHE_LIFETIME_MS;
}

// Главная функция загрузки: API → (при ошибке) кэш → сообщение
async function loadRates({ force = false } = {}) {
  const cache = loadCachedRates();

  // Свежий кэш есть и обновление не запрошено — запрос не нужен
  if (!force && cache && isCacheFresh(cache)) {
    applyRates(cache);
    setApiStatus('ok');
    return;
  }

  showLoading(true);
  hideMessage();

  try {
    const fresh = await loadRatesFromApi();
    saveToStorage(STORAGE_KEYS.rates, fresh);
    applyRates(fresh);
    setApiStatus('ok');
  } catch (error) {
    handleError(error, cache);
  } finally {
    showLoading(false);
  }
}

/* =====================================================
   6. КОНВЕРТАЦИЯ
   ===================================================== */

// Кросс-курс через доллар: 1 FROM = rates[TO] / rates[FROM] TO
function getRate(from, to) {
  const rateFrom = state.rates[from];
  const rateTo = state.rates[to];
  if (!rateFrom || !rateTo) {
    throw new ApiError('empty', `${from}/${to}`);
  }
  return rateTo / rateFrom;
}

// Разбираем ввод пользователя: "1 000,50" → 1000.5
function parseAmount(text) {
  const normalized = text.replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return NaN;
  return Number(normalized);
}

function convert(amount, from, to) {
  const rate = getRate(from, to);
  return { amount, from, to, rate, value: amount * rate, time: Date.now() };
}

/* =====================================================
   7. ОТОБРАЖЕНИЕ
   ===================================================== */

// Красивое число: 12 345,68 (для маленьких значений — больше знаков)
function formatNumber(value) {
  const digits = Math.abs(value) < 1 ? 6 : 2;
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits }).format(value);
}

// Название валюты по-русски: USD → «доллар США»
function getCurrencyName(code) {
  try {
    return new Intl.DisplayNames(['ru'], { type: 'currency' }).of(code);
  } catch (error) {
    return code; // старый браузер — показываем только код
  }
}

function applyRates(data) {
  state.rates = data.rates;
  state.updatedAt = data.updatedAt;
  showCurrencyOptions();
  els.updatedAt.textContent = `Курсы обновлены: ${new Date(data.updatedAt).toLocaleString('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  })}`;

  // Если результат уже был на экране — пересчитываем его по новым курсам
  if (state.lastResult) {
    handleConvert();
  }
}

// Заполняем списки валют (популярные — сверху)
function showCurrencyOptions() {
  const codes = Object.keys(state.rates).sort();
  const popular = POPULAR_CURRENCIES.filter(code => codes.includes(code));
  const others = codes.filter(code => !popular.includes(code));

  const lastPair = loadFromStorage(STORAGE_KEYS.lastPair, DEFAULT_PAIR);
  const fromValue = els.from.value || (isValidPair(lastPair) ? lastPair.from : DEFAULT_PAIR.from);
  const toValue = els.to.value || (isValidPair(lastPair) ? lastPair.to : DEFAULT_PAIR.to);

  [els.from, els.to].forEach(select => {
    select.replaceChildren(
      createOptionGroup('Популярные', popular),
      createOptionGroup('Все валюты', others),
    );
    select.disabled = false;
  });

  els.from.value = codes.includes(fromValue) ? fromValue : DEFAULT_PAIR.from;
  els.to.value = codes.includes(toValue) ? toValue : DEFAULT_PAIR.to;
  els.convertButton.disabled = false;
}

function createOptionGroup(label, codes) {
  const group = document.createElement('optgroup');
  group.label = label;
  codes.forEach(code => {
    const option = document.createElement('option');
    option.value = code;
    const name = getCurrencyName(code);
    option.textContent = name && name !== code ? `${code} — ${name}` : code;
    group.append(option);
  });
  return group;
}

function showResult(result) {
  els.resultFrom.textContent = `${formatNumber(result.amount)} ${result.from} =`;
  els.resultValue.textContent = `${formatNumber(result.value)} ${result.to}`;
  els.resultRate.textContent = `1 ${result.from} = ${formatNumber(result.rate)} ${result.to}`;
  showFavoriteButton();
  els.result.hidden = false;
}

function showLoading(isLoading) {
  state.isLoading = isLoading;
  els.loader.hidden = !isLoading;
  els.result.classList.toggle('is-loading', isLoading);
  els.refreshButton.disabled = isLoading;
  els.convertButton.disabled = isLoading || !state.rates;
}

function showMessage(text) {
  els.message.textContent = text;
  els.message.hidden = false;
}

function hideMessage() {
  els.message.hidden = true;
}

// Статус API: 'ok' | 'bad' | 'checking'
function setApiStatus(status) {
  const texts = { ok: 'API connected', bad: 'API unavailable', checking: 'Checking API…' };
  els.status.className = `status status--${status}`;
  els.status.querySelector('.status__text').textContent = texts[status];
}

/* =====================================================
   8. ОШИБКИ
   ===================================================== */
function getErrorMessage(error) {
  switch (error.type) {
    case 'offline': return 'Нет подключения к интернету. Проверьте сеть и попробуйте снова.';
    case 'timeout': return 'API не отвечает больше 10 секунд. Попробуйте позже.';
    case 'network': return 'Не удалось связаться с API: сервер недоступен.';
    case 'rate-limit': return 'Слишком много запросов. Подождите немного и попробуйте снова.';
    case 'server': return `Сервер курсов вернул ошибку (код ${error.detail}). Попробуйте позже.`;
    case 'empty': return error.detail
      ? `Курс для пары ${error.detail} не найден.`
      : 'API вернул пустой список курсов.';
    case 'bad-data': return 'API вернул неожиданные данные. Попробуйте ещё раз.';
    default: return 'Что-то пошло не так. Попробуйте ещё раз.';
  }
}

// Ошибка загрузки: если есть старые курсы в кэше — показываем их с предупреждением
function handleError(error, cache) {
  console.warn('Ошибка запроса:', error.type || error);
  setApiStatus('bad');

  if (cache) {
    applyRates(cache);
    showMessage(`${getErrorMessage(error)} Показаны сохранённые курсы.`);
  } else {
    showMessage(getErrorMessage(error));
  }
}

/* =====================================================
   9. ДОП. ФУНКЦИЯ 1 — ИСТОРИЯ КОНВЕРТАЦИЙ
   ===================================================== */
function addToHistory(result) {
  const item = { amount: result.amount, from: result.from, to: result.to, value: result.value, time: result.time };
  // Одинаковые запросы подряд не дублируем
  const first = state.history[0];
  if (first && first.amount === item.amount && first.from === item.from && first.to === item.to) {
    state.history[0] = item;
  } else {
    state.history = [item, ...state.history].slice(0, HISTORY_LIMIT);
  }
  saveToStorage(STORAGE_KEYS.history, state.history);
  renderHistory();
}

function handleClearHistory() {
  state.history = [];
  saveToStorage(STORAGE_KEYS.history, []);
  renderHistory();
}

function renderHistory() {
  els.history.replaceChildren();
  els.history.hidden = state.history.length === 0;
  if (state.history.length === 0) return;

  const head = document.createElement('div');
  head.className = 'history__head';
  const title = document.createElement('span');
  title.className = 'history__title';
  title.textContent = 'История:';
  const clearButton = document.createElement('button');
  clearButton.type = 'button';
  clearButton.className = 'history__clear';
  clearButton.textContent = 'Очистить';
  clearButton.addEventListener('click', handleClearHistory);
  head.append(title, clearButton);

  const list = document.createElement('div');
  list.className = 'history__list';
  state.history.forEach(item => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'history__item';
    const text = document.createElement('span');
    text.textContent = `${formatNumber(item.amount)} ${item.from} → ${formatNumber(item.value)} ${item.to}`;
    const time = document.createElement('span');
    time.className = 'history__time';
    time.textContent = new Date(item.time).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    row.append(text, time);
    // По клику — повторяем конвертацию по текущему курсу
    row.addEventListener('click', () => selectPair(item.from, item.to, item.amount));
    list.append(row);
  });

  els.history.append(head, list);
}

/* =====================================================
   10. ДОП. ФУНКЦИЯ 2 — ИЗБРАННЫЕ ПАРЫ
   ===================================================== */
function isFavorite(from, to) {
  return state.favorites.some(pair => pair.from === from && pair.to === to);
}

function handleFavoriteToggle() {
  if (!state.lastResult) return;
  const { from, to } = state.lastResult;

  if (isFavorite(from, to)) {
    state.favorites = state.favorites.filter(pair => !(pair.from === from && pair.to === to));
  } else if (state.favorites.length >= FAVORITES_LIMIT) {
    showMessage(`В избранном может быть не больше ${FAVORITES_LIMIT} пар.`);
    return;
  } else {
    state.favorites = [...state.favorites, { from, to }];
  }

  saveToStorage(STORAGE_KEYS.favorites, state.favorites);
  showFavoriteButton();
  renderFavorites();
}

function showFavoriteButton() {
  const active = state.lastResult && isFavorite(state.lastResult.from, state.lastResult.to);
  els.favoriteButton.textContent = active ? '★' : '☆';
  els.favoriteButton.setAttribute('aria-pressed', String(Boolean(active)));
  els.favoriteButton.title = active ? 'Убрать пару из избранного' : 'Добавить пару в избранное';
}

function renderFavorites() {
  els.favorites.replaceChildren();
  els.favorites.hidden = state.favorites.length === 0;
  if (state.favorites.length === 0) return;

  const caption = document.createElement('span');
  caption.className = 'chips__label';
  caption.textContent = '★ Избранное:';
  els.favorites.append(caption);

  state.favorites.forEach(pair => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.textContent = `${pair.from} → ${pair.to}`;
    chip.addEventListener('click', () => selectPair(pair.from, pair.to));
    els.favorites.append(chip);
  });
}

// Выбрать пару (из истории или избранного) и сразу посчитать
function selectPair(from, to, amount) {
  if (!state.rates) return;
  els.from.value = from;
  els.to.value = to;
  if (amount !== undefined) els.amount.value = String(amount);
  handleConvert({ saveToHistory: true });
}

/* =====================================================
   11. ДОП. ФУНКЦИЯ 3 — КОПИРОВАНИЕ РЕЗУЛЬТАТА
   ===================================================== */
async function handleCopy() {
  if (!state.lastResult) return;
  const r = state.lastResult;
  const text = `${formatNumber(r.amount)} ${r.from} = ${formatNumber(r.value)} ${r.to} `
    + `(курс 1 ${r.from} = ${formatNumber(r.rate)} ${r.to})`;

  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    // Запасной способ, если Clipboard API недоступен (например, файл открыт без https)
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }

  els.copyButton.textContent = 'Скопировано ✓';
  setTimeout(() => { els.copyButton.textContent = 'Копировать'; }, 1500);
}

/* =====================================================
   12. ОБРАБОТЧИКИ СОБЫТИЙ
   ===================================================== */

// Конвертация: проверяем сумму, считаем, показываем
function handleConvert({ saveToHistory = false } = {}) {
  if (!state.rates) return;

  const amount = parseAmount(els.amount.value);
  if (!Number.isFinite(amount) || amount <= 0) {
    showMessage('Введите сумму больше нуля, например 100 или 99,50.');
    return;
  }
  if (amount > MAX_AMOUNT) {
    showMessage('Слишком большая сумма. Максимум — 1 000 000 000 000.');
    return;
  }

  try {
    const result = convert(amount, els.from.value, els.to.value);
    state.lastResult = result;
    showResult(result);
    saveToStorage(STORAGE_KEYS.lastPair, { from: result.from, to: result.to });
    if (saveToHistory) addToHistory(result);
    if (!els.message.textContent.includes('сохранённые курсы')) hideMessage();
  } catch (error) {
    showMessage(getErrorMessage(error));
  }
}

function handleSubmit(event) {
  event.preventDefault();
  handleConvert({ saveToHistory: true });
}

function handleSwap() {
  [els.from.value, els.to.value] = [els.to.value, els.from.value];
  handleConvert();
}

// При изменении суммы или валюты результат обновляется сразу (без запроса к API)
function handleLiveChange() {
  if (state.lastResult) handleConvert();
}

function handleRefresh() {
  setApiStatus('checking');
  loadRates({ force: true });
}

function handleOffline() {
  setApiStatus('bad');
  showMessage(getErrorMessage({ type: 'offline' }) + (state.rates ? ' Расчёт идёт по сохранённым курсам.' : ''));
}

function handleOnline() {
  hideMessage();
  setApiStatus('checking');
  loadRates({ force: true });
}

/* =====================================================
   13. ЗАПУСК
   ===================================================== */
async function init() {
  els.form.addEventListener('submit', handleSubmit);
  els.swapButton.addEventListener('click', handleSwap);
  els.amount.addEventListener('input', handleLiveChange);
  els.from.addEventListener('change', handleLiveChange);
  els.to.addEventListener('change', handleLiveChange);
  els.favoriteButton.addEventListener('click', handleFavoriteToggle);
  els.copyButton.addEventListener('click', handleCopy);
  els.refreshButton.addEventListener('click', handleRefresh);
  window.addEventListener('offline', handleOffline);
  window.addEventListener('online', handleOnline);

  renderFavorites();
  renderHistory();

  await loadRates(); // это же проверка связи с API
  if (state.rates) handleConvert(); // сразу показываем пример: 100 USD → KGS
}

init();
