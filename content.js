/**
 * FunPay Helper — content script (Vanilla JS, Manifest V3).
 *
 * 1. На странице предложения (/lots/offer, /chips/offer) добавляет кнопку
 *    «📋 Скопировать лот»: парсит заголовок, описание, цену и параметры лота
 *    и сохраняет объект в chrome.storage.local.
 * 2. В форме создания/редактирования лота (обычная страница или динамическое
 *    модальное окно) добавляет панель с кнопками:
 *      • «📥 Вставить скопированный лот» — заполняет RU-поля и цену;
 *      • «🌐 Перевести RU -> EN» — переводит RU-описания через бесплатный
 *        endpoint Google Translate и заполняет EN-поля.
 *
 * Форма в модальном окне появляется без перезагрузки страницы, поэтому
 * интерфейс расширения добавляется через MutationObserver.
 */
(() => {
  'use strict';

  // Защита от повторного запуска (например, после перезагрузки расширения).
  if (window.__fpHelperContentLoaded) return;
  window.__fpHelperContentLoaded = true;

  // ---------------------------------------------------------------------------
  // Константы
  // ---------------------------------------------------------------------------

  const STORAGE_KEY = 'fpHelperCopiedLot';
  const TOAST_CONTAINER_ID = 'fp-helper-toast';
  const COPY_WRAP_ATTR = 'data-fp-helper-copy';
  const TOOLBAR_ATTR = 'data-fp-helper-toolbar';
  const QUICK_PASTE_ATTR = 'data-fp-helper-quick-paste';
  const AUTO_FILL_KEY = 'autoFillAndTranslate';
  const AUTO_FILL_DELAY_MS = 300;
  const TRIGGER_QUICK_KEY = 'triggerQuickPasteBtn';

  const TRANSLATE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
  const MAX_CHUNK_CHARS = 600;
  const REQUEST_TIMEOUT_MS = 20000;
  const SCAN_DELAY_MS = 120;

  const EDIT_FORM_SELECTOR = 'form.form-offer-editor, form[action*="/lots/offerSave"]';
  const EXCLUDED_AREAS = '.modal, #reviews, .review-list, .chat, .chat-float-container';

  const TITLE_LABELS = new Set(['краткое описание', 'short description']);
  const DESC_LABELS = new Set(['подробное описание', 'detailed description']);
  const DESC_FALLBACK_LABELS = new Set(['описание', 'описание лота', 'description', 'lot description']);
  const IGNORED_PARAM_LABELS = new Set([
    'с вашего баланса спишется',
    'скидка за оплату с баланса',
    'останется оплатить',
    'your account will be charged for',
    'account payment discount',
    'remaining price',
    'will be deducted from your balance',
    'remaining to pay',
  ]);
  const GENERIC_TITLES = new Set(['оформление заказа', 'заказ', 'ordering', 'order']);

  const FIELDS = {
    summaryRu: { name: 'fields[summary][ru]', locale: 'ru', id: 'summary' },
    descRu: { name: 'fields[desc][ru]', locale: 'ru', id: 'desc' },
    summaryEn: { name: 'fields[summary][en]', locale: 'en', id: 'summary' },
    descEn: { name: 'fields[desc][en]', locale: 'en', id: 'desc' },
  };

  // ---------------------------------------------------------------------------
  // Мелкие утилиты
  // ---------------------------------------------------------------------------

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

  function storageGet(keys) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.get(keys, (result) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message || 'Ошибка чтения хранилища'));
          else resolve(result || {});
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function storageSet(items) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(items, () => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message || 'Ошибка записи в хранилище'));
          else resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function normalizeSpace(value) {
    return String(value == null ? '' : value)
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cleanMultilineText(value) {
    return String(value == null ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function normalizeLabel(label) {
    return normalizeSpace(label).replace(/:\s*$/, '').toLowerCase().replace(/ё/g, 'е');
  }

  function parseNumeric(raw) {
    if (raw == null) return null;
    const text = String(raw).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const match = text.match(/-?\d[\d\s]*(?:[.,]\d+)?/);
    if (!match) return null;
    const num = Number(match[0].replace(/\s+/g, '').replace(',', '.'));
    return Number.isFinite(num) ? num : null;
  }

  /** Округляет цену до 3 знаков (FunPay хранит цены с точностью до 0.001) и убирает лишние нули. */
  function formatPrice(num) {
    const rounded = Math.round((num + Number.EPSILON) * 1000) / 1000;
    return String(rounded);
  }

  // ---------------------------------------------------------------------------
  // Всплывающие уведомления (toast)
  // ---------------------------------------------------------------------------

  let toastTimer = null;

  function removeToast(box) {
    if (!box || !box.isConnected) return;
    box.classList.remove('fp-helper-toast-visible');
    setTimeout(() => box.remove(), 220);
  }

  function showToast(message, type = 'success') {
    let container = document.getElementById(TOAST_CONTAINER_ID);
    if (!container) {
      container = document.createElement('div');
      container.id = TOAST_CONTAINER_ID;
      container.className = 'fp-helper-toast-container';
      container.setAttribute('role', 'status');
      container.setAttribute('aria-live', 'polite');
      (document.body || document.documentElement).appendChild(container);
    }

    // В контейнере всегда только одно актуальное уведомление.
    clearTimeout(toastTimer);
    Array.from(container.children).forEach((child) => child.remove());

    const box = document.createElement('div');
    box.className = `fp-helper-toast fp-helper-toast-${type}`;
    box.textContent = message;
    container.appendChild(box);

    requestAnimationFrame(() => box.classList.add('fp-helper-toast-visible'));

    toastTimer = setTimeout(() => removeToast(box), type === 'error' ? 4500 : 3000);
  }

  // ---------------------------------------------------------------------------
  // Парсинг страницы предложения
  // ---------------------------------------------------------------------------

  function isOfferViewPage() {
    if (/^\/(?:[a-z]{2}\/)?(?:lots|chips)\/offer(?:\/|$)/i.test(location.pathname)) return true;
    return Boolean(document.querySelector('form[action*="/orders/new"] input[name="offer_id"]'));
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  }

  /**
   * Резервный способ достать текст с переносами строк, если элемент скрыт
   * (innerText у скрытых элементов не учитывает <br> и блочные границы).
   */
  function serializeText(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.nodeValue || '').replace(/\s+/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return '';
    if (tag === 'br') return '\n';
    if (el.matches('.fp-helper-toolbar, .fp-helper-copy-wrap, [data-fp-helper-copy], button')) return '';

    const isBlock = ['div', 'p', 'li', 'tr', 'section', 'article', 'blockquote', 'pre'].includes(tag);
    let out = '';
    for (const child of el.childNodes) out += serializeText(child);

    if (isBlock) {
      out = out.replace(/^[ \t]+|[ \t]+$/g, '');
      if (out && !out.startsWith('\n')) out = '\n' + out;
      if (out && !out.endsWith('\n')) out += '\n';
    }
    return out;
  }

  function extractValueText(el) {
    if (!el) return '';
    // У видимых элементов innerText точно повторяет то, что видит пользователь.
    if (isElementVisible(el) && typeof el.innerText === 'string') {
      return cleanMultilineText(el.innerText);
    }
    return cleanMultilineText(serializeText(el));
  }

  function extractLabel(h5) {
    if (!h5) return '';
    const clone = h5.cloneNode(true);
    clone.querySelectorAll('i, svg, button, .fa, .icon, .fp-helper-toolbar').forEach((node) => node.remove());
    return normalizeSpace(clone.textContent).replace(/:\s*$/, '');
  }

  function collectParamItems() {
    const root = document.querySelector('.product-page .param-list')
      || document.querySelector('#content .param-list')
      || document.querySelector('.param-list');
    if (!root) return collectFallbackParamItems();

    const items = [];
    root.querySelectorAll('.param-item').forEach((item) => {
      // На странице предложения блок .param-list может «включать» в себя форму
      // заказа с её служебными строками («С вашего баланса спишется»,
      // «Останется оплатить» и т. п.) — это не характеристики лота.
      if (item.closest('.js-order-prices, .js-price-row, form[action*="/orders/new"]')) return;

      const h5 = item.querySelector('h5');
      if (!h5) return;

      const label = extractLabel(h5);
      if (!label) return;

      let value = '';
      const valueEl = h5.nextElementSibling;
      if (valueEl) {
        value = extractValueText(valueEl);
      } else {
        const holder = item.cloneNode(true);
        holder.querySelectorAll('h5').forEach((node) => node.remove());
        value = extractValueText(holder);
      }
      items.push({ label, value });
    });

    if (items.length) return items;
    return collectFallbackParamItems();
  }

  /**
   * Запасной парсер блока характеристик для нестандартной разметки:
   * таблицы «Параметр | Значение», списки <dl>, а также <li>/<p> вида
   * «Название параметра: Значение».
   */
  function collectFallbackParamItems() {
    const items = [];
    const seen = new Set();

    const add = (rawLabel, rawValue) => {
      const label = normalizeSpace(rawLabel).replace(/:\s*$/, '');
      const value = normalizeSpace(rawValue);
      if (!label || !value) return;
      const key = `${normalizeLabel(label)}\u0000${value}`;
      if (seen.has(key)) return;
      seen.add(key);
      items.push({ label, value });
    };

    const scope = document.querySelector('.product-page')
      || document.querySelector('#content .param-list')
      || document.querySelector('#content');
    if (!scope) return items;

    const excludedSelector = [
      EXCLUDED_AREAS,
      '.js-order-prices',
      '.js-price-row',
      'form[action*="/orders/new"]',
      '.fp-helper-toolbar',
      '.fp-helper-copy-wrap',
      'nav',
      '.breadcrumb',
      '.pagination',
      '.menu',
      'footer',
    ].join(', ');

    const isExcluded = (el) => !el || Boolean(el.closest(excludedSelector));

    // Таблицы: первая ячейка — название, остальные — значение.
    scope.querySelectorAll('table tr').forEach((row) => {
      if (isExcluded(row)) return;
      const cells = Array.from(row.querySelectorAll('th, td'));
      if (cells.length < 2) return;
      add(cells[0].textContent, cells.slice(1).map((cell) => normalizeSpace(cell.textContent)).filter(Boolean).join(' '));
    });

    // Списки определений <dl><dt>Название</dt><dd>Значение</dd></dl>.
    scope.querySelectorAll('dl').forEach((dl) => {
      if (isExcluded(dl)) return;
      let currentLabel = '';
      Array.from(dl.children).forEach((child) => {
        const tag = child.tagName.toLowerCase();
        if (tag === 'dt') {
          currentLabel = child.textContent;
        } else if (tag === 'dd' && currentLabel) {
          add(currentLabel, child.textContent);
          currentLabel = '';
        }
      });
    });

    // Элементы списка/абзацы вида «Сервер: Европа».
    scope.querySelectorAll('li, p').forEach((el) => {
      if (isExcluded(el) || el.closest('table, dl')) return;
      const text = normalizeSpace(el.textContent);
      const idx = text.indexOf(':');
      if (idx <= 0 || idx > 60) return;
      add(text.slice(0, idx), text.slice(idx + 1));
    });

    return items;
  }

  function findTitleFallback() {
    const candidates = Array.from(
      document.querySelectorAll('#content h1, #content [itemprop="name"], #content .offer-title, #content .lot-title')
    );
    for (const el of candidates) {
      if (el.closest(EXCLUDED_AREAS)) continue;
      const text = normalizeSpace(el.textContent);
      if (text && !GENERIC_TITLES.has(normalizeLabel(text))) return text;
    }

    const docTitle = normalizeSpace(document.title.replace(/\s*[/|—–-]\s*FunPay.*$/i, ''));
    if (docTitle && !GENERIC_TITLES.has(normalizeLabel(docTitle))) return docTitle;
    return '';
  }

  function findDescriptionFallback() {
    const selectors = [
      '#content .offer-description',
      '#content .lot-description',
      '#content .product-description',
      '#content [itemprop="description"]',
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el || el.closest(EXCLUDED_AREAS)) continue;
      const text = extractValueText(el);
      if (text) return text;
    }
    return '';
  }

  function getCookie(name) {
    try {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
      return match ? decodeURIComponent(match[1]) : '';
    } catch (err) {
      return '';
    }
  }

  function currencySymbol(code) {
    switch (String(code || '').toLowerCase()) {
      case 'rub':
      case 'rur':
        return '₽';
      case 'usd':
        return '$';
      case 'eur':
        return '€';
      default:
        return '';
    }
  }

  /** price_guard — base64 строка вида «rub:147.304|usd:1.72|eur:1.606». */
  function decodePriceGuard(raw) {
    const map = {};
    if (!raw) return map;
    let decoded = '';
    try {
      decoded = atob(String(raw).replace(/\s+/g, ''));
    } catch (err) {
      return map;
    }
    decoded.split('|').forEach((part) => {
      const idx = part.indexOf(':');
      if (idx <= 0) return;
      const key = part.slice(0, idx).trim().toLowerCase();
      const value = part.slice(idx + 1).trim();
      if (key && parseNumeric(value) !== null) map[key] = value;
    });
    return map;
  }

  function extractFallbackDisplayedPrice() {
    const selectors = [
      '#content [itemprop="price"]',
      '#content .product-page .price',
      '#content .offer-price',
      '#content .lot-price',
      '#content .product-price',
      '#content .page-content .price',
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const el of nodes) {
        if (el.closest('.modal, #reviews, .review-list, .chat, form[action*="/orders/new"], .fp-helper-copy-wrap')) {
          continue;
        }
        const raw = normalizeSpace(el.getAttribute('content') || el.getAttribute('data-price') || el.textContent || '');
        if (!raw || parseNumeric(raw) === null) continue;
        const symbol = raw.match(/[₽$€]/);
        const currency = symbol ? symbol[0] : (/руб/i.test(raw) ? '₽' : '');
        return { raw, currency };
      }
    }
    return null;
  }

  /**
   * Возвращает базовую цену продавца (без комиссии покупателя) — именно она
   * подставляется в поле «Цена за 1 шт.», а также отображаемую цену для попапа.
   */
  function extractPriceInfo() {
    const info = { price: '', priceDisplay: '', currency: '' };

    const orderForm = document.querySelector('form[action*="/orders/new"]');
    const select = (orderForm && orderForm.querySelector('select[name="method"]'))
      || document.querySelector('select[name="method"]');

    let currencyCode = '';

    if (select) {
      const options = Array.from(select.querySelectorAll('option'));

      const optionWithFactors = options.find((option) => (option.getAttribute('data-factors') || '').trim());
      if (optionWithFactors) {
        const factors = (optionWithFactors.getAttribute('data-factors') || '').split(',');
        const baseFromFactors = parseNumeric(factors[0]);
        if (baseFromFactors !== null) info.price = formatPrice(baseFromFactors);
        currencyCode = (optionWithFactors.getAttribute('data-cy') || '').trim().toLowerCase();
        info.currency = (optionWithFactors.getAttribute('data-unit') || '').trim();
      }

      // Первый option (value="0") содержит данные «Не выбран» с ценой «от 150.02 ₽».
      const placeholder = options.find((option) => option.value === '0' && option.getAttribute('data-content'));
      if (placeholder) {
        const holder = document.createElement('div');
        holder.innerHTML = placeholder.getAttribute('data-content') || '';
        const priceNode = holder.querySelector('.payment-value');
        const raw = normalizeSpace(priceNode ? priceNode.textContent : holder.textContent);
        if (raw) {
          info.priceDisplay = raw;
          if (!info.currency) {
            const symbol = raw.match(/[₽$€]/);
            if (symbol) info.currency = symbol[0];
            else if (/руб/i.test(raw)) info.currency = '₽';
          }
        }
      }
    }

    // price_guard точнее, чем data-factors: содержит базовую цену во всех валютах.
    const guardNode = (orderForm && orderForm.querySelector('input[name="price_guard"]'))
      || document.querySelector('input[name="price_guard"]');
    const guard = decodePriceGuard(guardNode ? guardNode.value : '');
    const guardKeys = Object.keys(guard);
    if (guardKeys.length) {
      let key = currencyCode;
      if (!key || !(key in guard)) {
        const cookieCurrency = getCookie('cy').trim().toLowerCase();
        if (cookieCurrency && cookieCurrency in guard) key = cookieCurrency;
      }
      if (!key || !(key in guard)) key = 'rub' in guard ? 'rub' : guardKeys[0];

      const base = parseNumeric(guard[key]);
      if (base !== null) {
        info.price = formatPrice(base);
        if (!info.currency) info.currency = currencySymbol(key);
      }
    }

    if (!info.price && info.priceDisplay) {
      const fromDisplay = parseNumeric(info.priceDisplay);
      if (fromDisplay !== null) info.price = formatPrice(fromDisplay);
    }

    // Запасной вариант для старой/нестандартной разметки.
    if (!info.price) {
      const fallback = extractFallbackDisplayedPrice();
      if (fallback) {
        if (!info.priceDisplay) info.priceDisplay = fallback.raw;
        const fromFallback = parseNumeric(fallback.raw);
        if (fromFallback !== null) info.price = formatPrice(fromFallback);
        if (!info.currency) info.currency = fallback.currency;
      }
    }

    return info;
  }

  function getOfferId() {
    try {
      const id = new URL(location.href).searchParams.get('id');
      if (id) return id;
    } catch (err) {
      /* ignore */
    }
    const input = document.querySelector('form[action*="/orders/new"] input[name="offer_id"], input[name="offer_id"]');
    if (input && input.value) return input.value;
    const holder = document.querySelector('[data-offer]');
    const match = holder && (holder.getAttribute('data-offer') || '').match(/^[a-z]+:([^:]+)$/i);
    return match ? match[1] : '';
  }

  function parseOfferPage() {
    const items = collectParamItems();

    let title = '';
    let description = '';
    let fallbackDescription = '';
    const params = [];

    for (const item of items) {
      const key = normalizeLabel(item.label);

      if (!title && TITLE_LABELS.has(key)) {
        title = normalizeSpace(item.value);
        continue;
      }
      if (!description && DESC_LABELS.has(key)) {
        description = item.value;
        continue;
      }
      if (!fallbackDescription && DESC_FALLBACK_LABELS.has(key)) {
        fallbackDescription = item.value;
        continue;
      }
      if (IGNORED_PARAM_LABELS.has(key)) continue;
      if (item.value) params.push({ label: item.label, value: item.value });
    }

    if (!description) description = fallbackDescription;
    if (!title) title = findTitleFallback();
    if (!description) description = findDescriptionFallback();

    const priceInfo = extractPriceInfo();
    const category = normalizeSpace(
      (document.querySelector('.js-back-link .inside, .back-link .inside, .back-link a') || {}).textContent || ''
    );

    return {
      title,
      description,
      price: priceInfo.price,
      priceDisplay: priceInfo.priceDisplay,
      currency: priceInfo.currency,
      params,
      url: location.href,
      offerId: getOfferId(),
      category,
    };
  }

  /** Парсит текущую страницу предложения и сохраняет лот. Возвращает true при успехе. */
  async function copyCurrentLot() {
    const lot = parseOfferPage();
    if (!lot.title && !lot.description && !lot.price && !lot.params.length) {
      showToast('Не удалось распознать лот на этой странице', 'error');
      return false;
    }

    lot.savedAt = Date.now();
    await storageSet({ [STORAGE_KEY]: lot });
    return true;
  }

  async function handleCopyClick(button) {
    const wasDisabled = button ? button.disabled : false;
    if (button) button.disabled = true;
    try {
      const saved = await copyCurrentLot();
      if (saved) showToast('Лот скопирован!', 'success');
    } catch (err) {
      showToast(`Не удалось сохранить лот: ${err && err.message ? err.message : 'ошибка хранилища'}`, 'error');
    } finally {
      if (button) button.disabled = wasDisabled;
    }
  }

  /** Ищет путь раздела лота в хлебных крошках, например "/lots/1400". */
  function findLotSectionPath() {
    const sectionPattern = /^\/(?:[a-z]{2}\/)?(?:lots|chips)\/\d+\/?$/i;

    const pickFrom = (selector) => {
      const links = document.querySelectorAll(selector);
      for (const link of links) {
        if (link.closest('.fp-helper-copy-wrap, .modal, #reviews, .chat')) continue;
        let path = '';
        try {
          path = new URL(link.getAttribute('href') || '', location.origin).pathname;
        } catch (err) {
          path = '';
        }
        if (sectionPattern.test(path)) return path.replace(/\/$/, '');
      }
      return '';
    };

    const breadcrumbSelectors = [
      '.breadcrumb a',
      '.breadcrumbs a',
      '[class*="breadcrumb"] a',
      'nav[aria-label*="Breadcrumb"] a',
      'nav[aria-label*="крошк"] a',
    ].join(', ');

    let found = pickFrom(breadcrumbSelectors);
    if (found) return found;

    // Запасной вариант: ссылка на раздел где-нибудь в #content.
    found = pickFrom('#content a[href*="/lots/"], #content a[href*="/chips/"]');
    return found || '';
  }

  async function handleQuickCopyNavigate(button) {
    const sectionPath = findLotSectionPath();
    if (!sectionPath) {
      showToast('Не удалось определить раздел лота из хлебных крошек', 'error');
      return;
    }

    const wasDisabled = button ? button.disabled : false;
    if (button) button.disabled = true;
    try {
      const saved = await copyCurrentLot();
      if (!saved) return;

      // Флаг переживёт переход на /trade: там скрипт сам нажмёт
      // «📥 Вставить и перевести».
      await storageSet({ [TRIGGER_QUICK_KEY]: true });

      showToast('Лот скопирован! Открываю ваши предложения…', 'info');
      location.href = `${location.origin}${sectionPath}/trade`;
    } catch (err) {
      try {
        await storageSet({ [TRIGGER_QUICK_KEY]: false });
      } catch (e) {
        /* ignore */
      }
      showToast(`Не удалось сохранить лот: ${err && err.message ? err.message : 'ошибка хранилища'}`, 'error');
    } finally {
      if (button) button.disabled = wasDisabled;
    }
  }

  // ---------------------------------------------------------------------------
  // Кнопка «Скопировать лот» на странице предложения
  // ---------------------------------------------------------------------------

  function createCopyBlock() {
    const wrap = document.createElement('div');
    wrap.className = 'fp-helper-copy-wrap';
    wrap.setAttribute(COPY_WRAP_ATTR, '1');

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fp-helper-btn fp-helper-btn-copy';
    button.setAttribute('data-fp-helper-action', 'copy-lot');
    button.textContent = '📋 Скопировать лот';
    button.title = 'Сохранить заголовок, описание, цену и параметры лота для вставки в форму редактирования';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleCopyClick(button);
    });

    const quickButton = document.createElement('button');
    quickButton.type = 'button';
    quickButton.className = 'fp-helper-btn fp-helper-btn-accent';
    quickButton.setAttribute('data-fp-helper-action', 'quick-copy-navigate');
    quickButton.textContent = '⚡ Скопировать, вставить и перевести';
    quickButton.title = 'Скопировать лот, открыть форму его раздела и автоматически заполнить её с переводом RU -> EN';
    quickButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleQuickCopyNavigate(quickButton);
    });

    wrap.append(button, quickButton);
    return wrap;
  }

  function findCopyPlacement() {
    const content = document.querySelector('#content');
    if (!content) return null;

    const pick = (selector) => {
      const el = content.querySelector(selector);
      if (!el || el.closest('.modal, .fp-helper-copy-wrap')) return null;
      return el;
    };

    const header = pick('.product-page .page-content > .page-header')
      || pick('.product-page .page-header')
      || pick('.page-content > .page-header')
      || pick('#content .page-header');
    if (header) return { anchor: header, position: 'after' };

    const paramList = pick('.product-page .param-list') || pick('.param-list');
    if (paramList) return { anchor: paramList, position: 'before' };

    const orderForm = pick('form[action*="/orders/new"]');
    if (orderForm) return { anchor: orderForm, position: 'before' };

    const productPage = pick('.product-page');
    if (productPage) return { anchor: productPage, position: 'before' };

    const pageContent = pick('.page-content');
    if (pageContent) return { anchor: pageContent, position: 'prepend' };

    return { anchor: content, position: 'prepend' };
  }

  function ensureCopyButton() {
    const existing = Array.from(document.querySelectorAll(`[${COPY_WRAP_ATTR}]`));

    if (!isOfferViewPage()) {
      existing.forEach((node) => node.remove());
      return;
    }

    if (existing.length) {
      existing.slice(1).forEach((node) => node.remove());
      return;
    }

    const placement = findCopyPlacement();
    if (!placement) return;

    const block = createCopyBlock();
    const { anchor, position } = placement;
    if (position === 'after') anchor.insertAdjacentElement('afterend', block);
    else if (position === 'before') anchor.insertAdjacentElement('beforebegin', block);
    else anchor.insertAdjacentElement('afterbegin', block);
  }

  // ---------------------------------------------------------------------------
  // Форма создания/редактирования лота: панель кнопок
  // ---------------------------------------------------------------------------

  function createEditToolbar() {
    const toolbar = document.createElement('div');
    toolbar.className = 'fp-helper-toolbar';
    toolbar.setAttribute(TOOLBAR_ATTR, '1');

    const pasteButton = document.createElement('button');
    pasteButton.type = 'button';
    pasteButton.className = 'fp-helper-btn fp-helper-btn-secondary';
    pasteButton.setAttribute('data-fp-helper-action', 'paste');
    pasteButton.textContent = '📥 Вставить скопированный лот';
    pasteButton.title = 'Заполнить краткое описание, подробное описание и цену из скопированного лота';
    pasteButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handlePasteClick(toolbar.closest('form'), pasteButton);
    });

    const translateButton = document.createElement('button');
    translateButton.type = 'button';
    translateButton.className = 'fp-helper-btn fp-helper-btn-primary';
    translateButton.setAttribute('data-fp-helper-action', 'translate');
    translateButton.textContent = '🌐 Перевести RU -> EN';
    translateButton.title = 'Перевести русские краткое и подробное описание на английский и заполнить EN-поля';
    translateButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleTranslateClick(toolbar.closest('form'), translateButton);
    });

    toolbar.append(pasteButton, translateButton);
    return toolbar;
  }

  function ensureEditToolbars() {
    const forms = new Set(document.querySelectorAll(EDIT_FORM_SELECTOR));
    forms.forEach((form) => {
      if (form.querySelector('.fp-helper-toolbar')) return;
      form.prepend(createEditToolbar());
    });
  }

  // ---------------------------------------------------------------------------
  // Работа с полями формы
  // ---------------------------------------------------------------------------

  function findFormField(form, spec) {
    if (!form) return null;

    const byName = form.querySelector(`[name="${spec.name}"]`);
    if (byName) return byName;

    // Формы без мультиязычности: fields[summary] / fields[desc].
    // Для EN-полей этот вариант не используем, чтобы перевод не затирал
    // единственное (русское) поле формы без вкладки EN.
    if (spec.locale === 'ru') {
      const shortName = spec.name.replace(/\[(ru|en)\]$/, '');
      const byShortName = form.querySelector(`[name="${shortName}"]`);
      if (byShortName) return byShortName;
    }

    // Запасной поиск по разметке .lot-field[data-locale][data-id].
    const wrapper = form.querySelector(
      `.lot-field[data-locale="${spec.locale}"][data-id="${spec.id}"], [data-locale="${spec.locale}"][data-id="${spec.id}"]`
    );
    if (wrapper) {
      const input = wrapper.querySelector('input:not([type="hidden"]), textarea');
      if (input) return input;
    }
    return null;
  }

  /** Переключает видимую вкладку языка (RU/EN), если сайт ещё не сделал этого. */
  function switchLocale(form, locale) {
    if (!form) return false;
    const switchers = Array.from(
      form.querySelectorAll('.js-locale-switcher[data-locale], li[data-locale]')
    );
    const target = switchers.find((el) => (el.getAttribute('data-locale') || '').toLowerCase() === locale);
    if (!target) return false;
    if (target.classList.contains('active')) return true;

    const clickable = target.querySelector('a, button') || target;
    // Ссылки вкладок обычно имеют href="javascript:void(0)". Гасим переход по
    // такому URL (иначе браузер ругается на CSP страницы), но само событие
    // клика доходит до обработчиков FunPay.
    const preventNavigation = (event) => event.preventDefault();
    try {
      clickable.addEventListener('click', preventNavigation, true);
      clickable.click();
    } catch (err) {
      return false;
    } finally {
      clickable.removeEventListener('click', preventNavigation, true);
    }
    return true;
  }

  /** Устанавливает значение через нативный сеттер и шлёт события input/change. */
  function setFieldValue(el, value) {
    if (!el) return;
    const text = String(value == null ? '' : value);
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(el, text);
    else el.value = text;

    // События всплывают, поэтому их ловят и делегированные обработчики сайта (jQuery).
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function applyFieldValue(el, value) {
    if (!el) return { filled: false, truncated: false };
    let text = String(value == null ? '' : value);
    let truncated = false;

    const maxLength = parseInt(el.getAttribute('maxlength'), 10);
    if (Number.isFinite(maxLength) && maxLength > 0 && text.length > maxLength) {
      text = text.slice(0, maxLength).replace(/\s+$/, '');
      truncated = true;
    }
    setFieldValue(el, text);
    return { filled: true, truncated };
  }

  function normalizeStoredLot(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description : '';
    let price = raw.price;
    if (typeof price === 'number') price = String(price);
    price = typeof price === 'string' ? price.trim() : '';

    const params = [];
    if (Array.isArray(raw.params)) {
      raw.params.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const label = normalizeSpace(item.label);
        const value = normalizeSpace(item.value);
        if (label && value) params.push({ label, value });
      });
    }

    if (!title && !description && !price && !params.length) return null;
    return {
      title,
      description,
      price,
      priceDisplay: typeof raw.priceDisplay === 'string' ? raw.priceDisplay : '',
      currency: typeof raw.currency === 'string' ? raw.currency : '',
      params,
    };
  }

  /** Ключ для сравнения названий параметров: без регистра, пробелов, двоеточий и звёздочек. */
  function normalizeParamKey(text) {
    return normalizeSpace(text)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[\s:*]+/g, '');
  }

  function getFormGroupLabelText(group) {
    const labelEl = group.querySelector('label, .control-label, .form-label');
    if (!labelEl) return '';
    const clone = labelEl.cloneNode(true);
    clone.querySelectorAll('select, input, textarea, button, .select2, .chosen-container').forEach((node) => node.remove());
    return normalizeSpace(clone.textContent);
  }

  /**
   * Заполняет дополнительные параметры лота (Сервер, Платформа, AR, Способ,
   * Валюта и т. п.): проходит по .form-group, сопоставляет текст <label>
   * с сохранёнными params и выбирает option в <select> либо пишет value в input.
   */
  function fillExtraParams(form, params) {
    if (!form || !Array.isArray(params) || !params.length) return 0;

    const wanted = new Map();
    params.forEach((param) => {
      const key = normalizeParamKey(param.label);
      if (key && !wanted.has(key)) wanted.set(key, normalizeSpace(param.value));
    });
    if (!wanted.size) return 0;

    let filled = 0;
    const groups = Array.from(form.querySelectorAll('.form-group'));

    groups.forEach((group) => {
      if (group.closest('.fp-helper-toolbar, [data-fp-helper-toolbar]')) return;

      const key = normalizeParamKey(getFormGroupLabelText(group));
      if (!key || !wanted.has(key)) return;

      const value = wanted.get(key);
      if (!value) return;
      const valueLower = value.toLowerCase();

      const select = group.querySelector('select');
      if (select) {
        const options = Array.from(select.options);
        const optionTexts = options.map((option) => normalizeSpace(option.textContent));
        let index = optionTexts.findIndex((text) => text.toLowerCase() === valueLower);
        if (index === -1) {
          index = optionTexts.findIndex((text) => {
            const lower = text.toLowerCase();
            return lower && (lower.includes(valueLower) || valueLower.includes(lower));
          });
        }
        if (index === -1) return;

        options.forEach((option, i) => {
          option.selected = i === index;
        });
        select.selectedIndex = index;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.dispatchEvent(new Event('input', { bubbles: true }));
        filled += 1;
        return;
      }

      const input = group.querySelector(
        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="submit"]):not([type="button"]):not([type="image"])'
      );
      if (input) {
        applyFieldValue(input, value);
        filled += 1;
      }
    });

    return filled;
  }

  /** Заполняет RU-поля, цену и дополнительные параметры. Возвращает статистику. */
  async function fillFormFromLot(form, lot) {
    // Показываем пользователю русскую вкладку, чтобы результат был виден.
    switchLocale(form, 'ru');
    await nextTick();

    let filledCount = 0;
    let truncated = false;

    const titleEl = findFormField(form, FIELDS.summaryRu);
    if (titleEl && lot.title) {
      const result = applyFieldValue(titleEl, lot.title);
      if (result.filled) filledCount += 1;
      truncated = truncated || result.truncated;
    }

    const descEl = findFormField(form, FIELDS.descRu);
    if (descEl && lot.description) {
      const result = applyFieldValue(descEl, lot.description);
      if (result.filled) filledCount += 1;
      truncated = truncated || result.truncated;
    }

    const priceEl = form.querySelector('input[name="price"]');
    if (priceEl && lot.price) {
      const numericPrice = parseNumeric(lot.price);
      if (numericPrice !== null) {
        const result = applyFieldValue(priceEl, formatPrice(numericPrice));
        if (result.filled) filledCount += 1;
        truncated = truncated || result.truncated;
      }
    }

    const paramsFilled = fillExtraParams(form, lot.params);
    filledCount += paramsFilled;

    return { filledCount, paramsFilled, truncated };
  }

  async function handlePasteClick(form, button) {
    if (!form) return;

    let stored;
    try {
      stored = (await storageGet(STORAGE_KEY))[STORAGE_KEY];
    } catch (err) {
      showToast('Не удалось прочитать сохранённый лот', 'error');
      return;
    }

    const lot = normalizeStoredLot(stored);
    if (!lot) {
      showToast('Сначала скопируйте лот на странице предложения', 'warning');
      return;
    }

    const wasDisabled = button.disabled;
    button.disabled = true;
    try {
      const { filledCount, paramsFilled, truncated } = await fillFormFromLot(form, lot);

      if (!filledCount) {
        showToast('В форме не найдены подходящие поля (RU-описания, цена или параметры)', 'error');
        return;
      }

      const base = truncated
        ? 'Лот вставлен в форму (текст обрезан по лимиту поля)'
        : 'Лот вставлен в форму!';
      showToast(paramsFilled ? `${base} Параметров заполнено: ${paramsFilled}` : base, 'success');
    } finally {
      button.disabled = wasDisabled;
    }
  }

  // ---------------------------------------------------------------------------
  // Перевод RU -> EN через бесплатный endpoint Google Translate
  // ---------------------------------------------------------------------------

  async function requestTranslation(text) {
    const params = new URLSearchParams({
      client: 'gtx',
      sl: 'ru',
      tl: 'en',
      dt: 't',
      format: 'text',
      q: text,
    });
    const url = `${TRANSLATE_ENDPOINT}?${params.toString()}`;

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`сервис перевода ответил HTTP ${response.status}`);

        const data = await response.json();
        if (!Array.isArray(data) || !Array.isArray(data[0])) {
          throw new Error('неожиданный формат ответа сервиса перевода');
        }
        const translated = data[0]
          .map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : ''))
          .join('');
        if (!translated.trim() && text.trim()) throw new Error('сервис перевода вернул пустой ответ');
        return translated;
      } catch (err) {
        lastError = err;
        if (attempt === 0) await sleep(700);
      } finally {
        clearTimeout(timer);
      }
    }

    if (lastError && lastError.name === 'AbortError') {
      throw new Error('превышено время ожидания ответа');
    }
    const message = lastError && lastError.message ? lastError.message : '';
    if (lastError instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(message)) {
      throw new Error('нет соединения с сервисом перевода (проверьте интернет)');
    }
    throw new Error(message || 'сеть недоступна');
  }

  /** Режет слишком длинную строку на куски не длиннее maxChars (по предложениям/словам). */
  function splitLongLine(line, maxChars) {
    const sentences = line.match(/[^.!?…]+[.!?…]+(?:\s+|$)|[^.!?…]+$/g) || [line];
    const pieces = [];
    let current = '';

    const pushCurrent = () => {
      if (current) {
        pieces.push(current);
        current = '';
      }
    };

    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;

      if (sentence.length > maxChars) {
        pushCurrent();
        let part = '';
        for (const word of sentence.split(/\s+/)) {
          if (word.length > maxChars) {
            if (part) {
              pieces.push(part);
              part = '';
            }
            for (let i = 0; i < word.length; i += maxChars) pieces.push(word.slice(i, i + maxChars));
          } else if (part && part.length + 1 + word.length > maxChars) {
            pieces.push(part);
            part = word;
          } else {
            part = part ? `${part} ${word}` : word;
          }
        }
        if (part) pieces.push(part);
      } else if (current && current.length + 1 + sentence.length > maxChars) {
        pushCurrent();
        current = sentence;
      } else {
        current = current ? `${current} ${sentence}` : sentence;
      }
    }
    pushCurrent();
    return pieces;
  }

  /**
   * Переводит многострочный текст: абзацы/строки собираются в пачки до
   * MAX_CHUNK_CHARS, чтобы не упереться в лимит длины GET-запроса.
   * Внутренние переносы строк Google сохраняет (format=text).
   */
  async function translateText(text) {
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    const outputParts = [];
    let buffer = [];
    let bufferLength = 0;

    const flush = async () => {
      if (!buffer.length) return;
      const chunk = buffer.join('\n');
      buffer = [];
      bufferLength = 0;
      if (!chunk.trim()) {
        outputParts.push(chunk);
        return;
      }
      outputParts.push(await requestTranslation(chunk));
    };

    for (const line of lines) {
      if (line.length > MAX_CHUNK_CHARS) {
        await flush();
        const pieces = splitLongLine(line, MAX_CHUNK_CHARS);
        const translatedPieces = [];
        for (const piece of pieces) {
          if (!piece.trim()) continue;
          translatedPieces.push((await requestTranslation(piece)).trim());
        }
        outputParts.push(translatedPieces.filter(Boolean).join(' '));
      } else {
        if (buffer.length && bufferLength + 1 + line.length > MAX_CHUNK_CHARS) await flush();
        bufferLength += (buffer.length ? 1 : 0) + line.length;
        buffer.push(line);
      }
    }
    await flush();

    return outputParts.join('\n').replace(/^\n+|\n+$/g, '').trim();
  }

  async function handleTranslateClick(form, button) {
    await translateForm(form, button);
  }

  async function translateForm(form, button) {
    if (!form) return;

    const summaryRuEl = findFormField(form, FIELDS.summaryRu);
    const descRuEl = findFormField(form, FIELDS.descRu);
    const ruTitle = summaryRuEl ? normalizeSpace(summaryRuEl.value) : '';
    const ruDescription = descRuEl ? String(descRuEl.value || '').replace(/\r\n?/g, '\n').trim() : '';

    if (!ruTitle && !ruDescription) {
      showToast('Сначала заполните русские поля «Краткое описание» и/или «Подробное описание»', 'warning');
      return;
    }

    const originalLabel = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.classList.add('fp-helper-busy');
      button.textContent = '⏳ Перевод…';
    }

    try {
      const enTitle = ruTitle ? normalizeSpace(await translateText(ruTitle)) : '';
      const enDescription = ruDescription ? (await translateText(ruDescription)).trim() : '';

      // Открываем вкладку EN, чтобы пользователь сразу увидел перевод.
      switchLocale(form, 'en');
      await nextTick();

      const summaryEnEl = findFormField(form, FIELDS.summaryEn);
      const descEnEl = findFormField(form, FIELDS.descEn);

      if (!summaryEnEl && !descEnEl) {
        showToast('В форме не найдены английские поля (вкладка EN)', 'error');
        return;
      }

      let filledCount = 0;
      let truncated = false;

      if (enTitle) {
        if (summaryEnEl) {
          const result = applyFieldValue(summaryEnEl, enTitle);
          if (result.filled) filledCount += 1;
          truncated = truncated || result.truncated;
        }
      }
      if (enDescription) {
        if (descEnEl) {
          const result = applyFieldValue(descEnEl, enDescription);
          if (result.filled) filledCount += 1;
          truncated = truncated || result.truncated;
        }
      }

      if (!filledCount) {
        showToast('Не удалось заполнить английские поля — проверьте вкладку EN', 'error');
        return;
      }

      const missingTarget = (enTitle && !summaryEnEl) || (enDescription && !descEnEl);
      if (truncated) {
        showToast('Перевод вставлен в EN-поля (заголовок обрезан по лимиту поля)', 'success');
      } else if (missingTarget) {
        showToast('Перевод вставлен частично: часть EN-полей не найдена', 'warning');
      } else {
        showToast('Готово! Перевод вставлен в EN-поля', 'success');
      }
    } catch (err) {
      showToast(`Ошибка перевода: ${err && err.message ? err.message : 'не удалось выполнить запрос'}`, 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.classList.remove('fp-helper-busy');
        button.textContent = originalLabel;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Быстрая вставка на странице «Ваши предложения» (/lots/*/trade)
  // ---------------------------------------------------------------------------

  function isTradePage() {
    return /^\/(?:[a-z]{2}\/)?lots\/[^/]+\/trade(?:\/|$)/i.test(location.pathname);
  }

  function findAddOfferButton() {
    const scope = document.querySelector('#content') || document.body;
    if (!scope) return null;
    const candidates = Array.from(scope.querySelectorAll('button, a, [role="button"]'));
    const wanted = new Set(['добавить предложение', 'add offer', 'add suggestion', 'add lot']);
    return candidates.find((el) => {
      if (el.closest(`[${QUICK_PASTE_ATTR}], .fp-helper-toolbar, .fp-helper-copy-wrap`)) return false;
      if (el.closest('form.form-offer-editor')) return false;
      const text = normalizeSpace(el.textContent).toLowerCase();
      return wanted.has(text);
    }) || null;
  }

  function findVisibleEditForm() {
    const forms = Array.from(document.querySelectorAll(EDIT_FORM_SELECTOR));
    return forms.find((form) => isElementVisible(form)) || null;
  }

  let autoFillBusy = false;

  /**
   * Проверяет флаг autoFillAndTranslate в chrome.storage.local и, если он
   * выставлен и в DOM есть форма редактирования, заполняет форму из
   * сохранённого лота и запускает перевод RU -> EN.
   * Вызывается при загрузке страницы и при каждом сканировании DOM.
   */
  async function maybeRunAutoFill() {
    if (autoFillBusy) return;

    // Ждём появления видимой формы — без неё флаг не трогаем.
    const form = findVisibleEditForm();
    if (!form) return;

    autoFillBusy = true;
    try {
      let data;
      try {
        data = await storageGet(AUTO_FILL_KEY);
      } catch (err) {
        return;
      }
      if (!data || data[AUTO_FILL_KEY] !== true) return;

      // Сразу сбрасываем флаг, чтобы вставка не сработала повторно.
      try {
        await storageSet({ [AUTO_FILL_KEY]: false });
      } catch (err) {
        /* ignore */
      }

      // Даём сайту время дорисовать <select> и поля формы.
      await sleep(AUTO_FILL_DELAY_MS);

      const targetForm = findVisibleEditForm() || form;

      let stored;
      try {
        stored = (await storageGet(STORAGE_KEY))[STORAGE_KEY];
      } catch (err) {
        showToast('Не удалось прочитать сохранённый лот', 'error');
        return;
      }

      const lot = normalizeStoredLot(stored);
      if (!lot) {
        showToast('Сначала скопируйте лот!', 'warning');
        return;
      }

      const { filledCount, paramsFilled, truncated } = await fillFormFromLot(targetForm, lot);
      if (!filledCount) {
        showToast('В форме не найдены подходящие поля для заполнения', 'error');
        return;
      }

      const fillMessage = truncated
        ? `Лот вставлен (текст обрезан по лимиту поля)${paramsFilled ? `, параметров: ${paramsFilled}` : ''}`
        : `Лот вставлен в форму${paramsFilled ? `, параметров заполнено: ${paramsFilled}` : ''}`;
      showToast(`${fillMessage}. Перевожу RU -> EN…`, 'info');

      await translateForm(targetForm, null);
    } finally {
      autoFillBusy = false;
    }
  }

  function createQuickPasteButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fp-helper-btn fp-helper-btn-primary fp-helper-quick-paste';
    button.setAttribute(QUICK_PASTE_ATTR, '1');
    button.setAttribute('data-fp-helper-action', 'quick-paste');
    button.textContent = '📥 Вставить и перевести';
    button.title = 'Открыть форму создания лота, заполнить её из скопированного лота (включая параметры) и перевести RU -> EN';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleQuickPasteClick(button);
    });
    return button;
  }

  async function handleQuickPasteClick(button) {
    if (!button || button.disabled) return;

    let stored;
    try {
      stored = (await storageGet(STORAGE_KEY))[STORAGE_KEY];
    } catch (err) {
      showToast('Не удалось прочитать сохранённый лот', 'error');
      return;
    }

    const lot = normalizeStoredLot(stored);
    if (!lot) {
      showToast('Сначала скопируйте лот!', 'warning');
      return;
    }

    const addButton = findAddOfferButton();
    if (!addButton) {
      showToast('Не найдена кнопка «Добавить предложение»', 'error');
      return;
    }

    const originalLabel = button.textContent;
    button.disabled = true;
    button.classList.add('fp-helper-busy');
    button.textContent = '⏳ Открываю форму…';

    try {
      // Флаг переживёт редирект/перезагрузку страницы: вставка и перевод
      // запустятся уже на новой странице или при появлении формы в DOM.
      await storageSet({ [AUTO_FILL_KEY]: true });
      addButton.click();
    } catch (err) {
      try {
        await storageSet({ [AUTO_FILL_KEY]: false });
      } catch (e) {
        /* ignore */
      }
      showToast(`Не удалось открыть форму: ${err && err.message ? err.message : 'ошибка'}`, 'error');
    } finally {
      button.disabled = false;
      button.classList.remove('fp-helper-busy');
      button.textContent = originalLabel;
    }
  }

  function ensureQuickPasteButton() {
    const existing = Array.from(document.querySelectorAll(`[${QUICK_PASTE_ATTR}]`));

    if (!isTradePage()) {
      existing.forEach((node) => node.remove());
      return;
    }

    const anchor = findAddOfferButton();
    if (!anchor) {
      existing.forEach((node) => node.remove());
      return;
    }

    // Кнопка должна стоять непосредственно рядом с «Добавить предложение».
    if (existing.length === 1 && anchor.nextElementSibling === existing[0]) return;
    existing.forEach((node) => node.remove());
    anchor.insertAdjacentElement('afterend', createQuickPasteButton());
  }

  let triggerQuickBusy = false;

  /**
   * На /lots/*\/trade: если выставлен флаг triggerQuickPasteBtn, сбрасывает
   * его и программно кликает по кнопке «📥 Вставить и перевести».
   */
  async function maybeTriggerQuickPaste() {
    if (triggerQuickBusy || !isTradePage()) return;

    const quickButton = document.querySelector(`[${QUICK_PASTE_ATTR}]`);
    if (!quickButton || !isElementVisible(quickButton)) return;

    triggerQuickBusy = true;
    try {
      let data;
      try {
        data = await storageGet(TRIGGER_QUICK_KEY);
      } catch (err) {
        return;
      }
      if (!data || data[TRIGGER_QUICK_KEY] !== true) return;

      try {
        await storageSet({ [TRIGGER_QUICK_KEY]: false });
      } catch (err) {
        return;
      }

      quickButton.click();
    } finally {
      triggerQuickBusy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Наблюдение за DOM (динамическое модальное окно) и запуск
  // ---------------------------------------------------------------------------

  let scanScheduled = false;

  function runScan() {
    try {
      ensureEditToolbars();
      ensureCopyButton();
      ensureQuickPasteButton();
      // Проверка флага autoFillAndTranslate при загрузке и появлении формы.
      maybeRunAutoFill();
      // На /trade: автоклик по «📥 Вставить и перевести» после перехода
      // с кнопки «⚡ Скопировать, вставить и перевести».
      maybeTriggerQuickPaste();
    } catch (err) {
      // Ошибка сканирования не должна ломать страницу FunPay.
      console.warn('[FunPay Helper] scan error:', err);
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      runScan();
    }, SCAN_DELAY_MS);
  }

  function init() {
    runScan();

    // Форма редактирования может появиться в любой момент (модальное окно,
    // AJAX-подгрузка, перерисовка части страницы) — следим за DOM.
    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });

    window.addEventListener('popstate', scheduleScan);
    window.addEventListener('pageshow', scheduleScan);
  }

  init();
})();
