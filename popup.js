/**
 * FunPay Helper — логика всплывающего окна расширения.
 * Показывает статус сохранённого лота, его заголовок и позволяет очистить хранилище.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'fpHelperCopiedLot';

  const els = {
    card: document.getElementById('lotCard'),
    statusText: document.getElementById('statusText'),
    lotTitle: document.getElementById('lotTitle'),
    lotMeta: document.getElementById('lotMeta'),
    clearBtn: document.getElementById('clearBtn'),
  };

  function storageGet(keys) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(keys, (result) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'Ошибка чтения хранилища'));
        else resolve(result || {});
      });
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove(keys, () => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'Ошибка очистки хранилища'));
        else resolve();
      });
    });
  }

  function formatSavedAt(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
        .format(date)
        .replace(/\s*г\.$/, '');
    } catch (err) {
      return date.toLocaleString('ru-RU');
    }
  }

  function buildMeta(lot) {
    const parts = [];

    const price = typeof lot.price === 'string' ? lot.price.trim() : '';
    const currency = typeof lot.currency === 'string' ? lot.currency.trim() : '';
    const priceDisplay = typeof lot.priceDisplay === 'string' ? lot.priceDisplay.trim() : '';

    if (price) parts.push(`Цена: ${price}${currency ? ` ${currency}` : ''}`);
    else if (priceDisplay) parts.push(`Цена: ${priceDisplay}`);

    const savedAt = formatSavedAt(lot.savedAt);
    if (savedAt) parts.push(`сохранён ${savedAt}`);

    return parts.join(' · ');
  }

  function normalizeLot(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const hasContent = title || description || raw.price || (Array.isArray(raw.params) && raw.params.length);
    return hasContent ? raw : null;
  }

  function render(rawLot) {
    const lot = normalizeLot(rawLot);

    if (!lot) {
      els.card.classList.remove('is-saved');
      els.card.classList.add('is-empty');
      els.statusText.textContent = 'Лот не сохранён';
      els.lotTitle.textContent = 'Откройте страницу предложения FunPay и нажмите «📋 Скопировать лот».';
      els.lotTitle.removeAttribute('title');
      els.lotMeta.textContent = '';
      els.clearBtn.disabled = true;
      return;
    }

    els.card.classList.remove('is-empty');
    els.card.classList.add('is-saved');
    els.statusText.textContent = 'Лот сохранён';

    const title = typeof lot.title === 'string' ? lot.title.trim() : '';
    els.lotTitle.textContent = title || 'Без названия';
    if (title) els.lotTitle.title = title;
    else els.lotTitle.removeAttribute('title');

    els.lotMeta.textContent = buildMeta(lot);
    els.clearBtn.disabled = false;
  }

  async function handleClear() {
    els.clearBtn.disabled = true;
    try {
      await storageRemove(STORAGE_KEY);
      render(null);
    } catch (err) {
      // Если очистить не удалось — показываем актуальное состояние хранилища.
      const data = await storageGet(STORAGE_KEY).catch(() => ({}));
      render(data[STORAGE_KEY] || null);
    }
  }

  async function init() {
    els.clearBtn.addEventListener('click', handleClear);

    // Если лот скопировали или очистили в другой вкладке, пока открыт попап,
    // интерфейс обновится без его перезакрытия.
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
      render(changes[STORAGE_KEY].newValue || null);
    });

    try {
      const data = await storageGet(STORAGE_KEY);
      render(data[STORAGE_KEY] || null);
    } catch (err) {
      render(null);
    }
  }

  init();
})();
