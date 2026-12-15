'use strict';

// Content script for Vinted member page: safely relist items (create & verify new listing BEFORE deleting old)

(function () {
  const Core = globalThis.VintedRelisterCore;
  if (!Core) {
    console.error('[Vinted Relister] VintedRelisterCore not loaded.');
    return;
  }

  const ORIGIN = location.origin;
  const ITEM_CARD_SELECTOR = '[data-testid^="product-item-id-"]';
  const BOOST_BUTTON_SELECTOR = 'button[data-testid="bump-button"]:not(:disabled)';
  const BACKUP_STORAGE_KEY = 'vinted_relist_backups';
  const MAX_STORED_BACKUPS = 20;

  function log(...args) {
    console.debug('[Vinted Relister]', ...args);
  }

  // State caches and concurrency guards
  const createdAtCache = new Map();
  const wardrobeItemMap = new Map();
  const checkedMissingIds = new Set();
  let wardrobeFetched = false;
  let wardrobePage1InFlight = false;
  let wardrobeExhausted = false;
  let isFetchingMissing = false;
  let lastFetchedPage = 0;
  let totalPages = null;
  let activeRelistItemId = null;
  let injectDebounceTimer = null;

  function ensureStyles() {
    if (document.getElementById('vinted-republish-style')) return;
    const style = document.createElement('style');
    style.id = 'vinted-republish-style';
    style.textContent = `
      .vinted-republish-btn { display: block !important; margin-top: 8px !important; }
      .vinted-republish-btn.is-loading { opacity: 0.65; pointer-events: none; }
      .vinted-relist-spacer { height: 8px; width: 100%; }
      .vinted-relist-notice {
        box-sizing: border-box;
        width: auto;
        max-width: 440px;
        margin: 0;
        padding: 12px 14px;
        border-radius: 8px;
        font-size: 14px;
        line-height: 1.45;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .vinted-relist-notice-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
      }
      .vinted-relist-notice-close {
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
        font-size: 18px;
        line-height: 1;
        padding: 0 2px;
        opacity: 0.75;
      }
      .vinted-relist-notice-close:hover { opacity: 1; }
      .vinted-relist-notice-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .vinted-relist-notice-btn {
        background: rgba(0, 0, 0, 0.08);
        border: 1px solid currentColor;
        border-radius: 6px;
        color: inherit;
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        padding: 5px 10px;
      }
      .vinted-relist-notice-btn:hover { background: rgba(0, 0, 0, 0.14); }
      .vinted-relist-notice.is-success { background: #e6f7ee; color: #0f5132; border: 1px solid #a3e4c4; }
      .vinted-relist-notice.is-warning { background: #fff8e6; color: #664d03; border: 1px solid #ffda6a; }
      .vinted-relist-notice.is-error { background: #fdecea; color: #842029; border: 1px solid #f5c2c7; }
      .vinted-relist-toast {
        position: fixed;
        bottom: 16px;
        right: 16px;
        z-index: 2147483647;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
      }
    `;
    document.head.appendChild(style);
  }

  function showNotice(message, type = 'success', action = null) {
    ensureStyles();
    let el = document.getElementById('vinted-relist-notice');
    if (!el) {
      el = document.createElement('div');
      el.id = 'vinted-relist-notice';
      el.className = 'vinted-relist-notice vinted-relist-toast';
      document.body.appendChild(el);
    }

    clearTimeout(el._hideTimer);
    el.classList.remove('is-success', 'is-warning', 'is-error');
    const styleClass =
      type === 'error' ? 'is-error' : type === 'warning' ? 'is-warning' : 'is-success';
    el.classList.add(styleClass);
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');

    el.textContent = '';
    const header = document.createElement('div');
    header.className = 'vinted-relist-notice-header';

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    header.appendChild(textSpan);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'vinted-relist-notice-close';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      clearTimeout(el._hideTimer);
      if (el.parentElement) el.parentElement.removeChild(el);
    });
    header.appendChild(closeBtn);
    el.appendChild(header);

    if (action && action.label && typeof action.onClick === 'function') {
      const actionsRow = document.createElement('div');
      actionsRow.className = 'vinted-relist-notice-actions';
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'vinted-relist-notice-btn';
      actBtn.textContent = action.label;
      actBtn.addEventListener('click', () => action.onClick(actBtn));
      actionsRow.appendChild(actBtn);
      el.appendChild(actionsRow);
    }

    if (type === 'success') {
      el._hideTimer = setTimeout(() => {
        if (el && el.parentElement) el.parentElement.removeChild(el);
      }, 6000);
    }
  }

  function setButtonLabel(btn, label) {
    const labelSpan = btn && btn.querySelector && btn.querySelector('.web_ui__Button__label');
    if (labelSpan) {
      labelSpan.textContent = label;
    } else if (btn) {
      btn.textContent = label;
    }
  }

  function makeHttpError(prefix, status, body) {
    const snippet = body ? String(body).slice(0, 300) : '';
    const err = new Error(`${prefix} (HTTP ${status})${snippet ? `: ${snippet}` : ''}`);
    err.status = status;
    err.body = body || '';
    return err;
  }

  function findClosestItemId(el) {
    let cur = el;
    while (cur && cur !== document.body) {
      const testid = cur.getAttribute && cur.getAttribute('data-testid');
      if (testid && testid.startsWith('product-item-id-')) {
        const m = testid.match(/^product-item-id-(\d+)/);
        if (m) return m[1];
      }
      cur = cur.parentElement;
    }
    const node = el.closest ? el.closest(ITEM_CARD_SELECTOR) : null;
    if (node) {
      const tid = node.getAttribute('data-testid') || '';
      const m = tid.match(/^product-item-id-(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  function makeButton(label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'web_ui__Button__button web_ui__Button__outlined web_ui__Button__small web_ui__Button__primary web_ui__Button__truncated';
    const span1 = document.createElement('span');
    span1.className = 'web_ui__Button__content';
    const span2 = document.createElement('span');
    span2.className = 'web_ui__Button__label';
    span2.textContent = label;
    span1.appendChild(span2);
    btn.appendChild(span1);
    return btn;
  }

  function getCsrfFromHtml(html) {
    if (!html) return null;
    const jsonMatch = html.match(/"CSRF_TOKEN"\s*:\s*"([^"]+)"/);
    if (jsonMatch) return jsonMatch[1];
    const metaMatch = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i);
    if (metaMatch) return metaMatch[1];
    return null;
  }

  function getCookie(name) {
    try {
      const parts = document.cookie.split(';').map((s) => s.trim());
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const p = parts[i];
        if (!p) continue;
        const eq = p.indexOf('=');
        if (eq > 0) {
          const k = decodeURIComponent(p.slice(0, eq).trim());
          if (k === name) return decodeURIComponent(p.slice(eq + 1));
        }
      }
    } catch (_) {}
    return null;
  }

  function getCsrfFromDOM() {
    try {
      const meta = document.querySelector('meta[name="csrf-token"]');
      if (meta && meta.content) return meta.content;
      const html = document.documentElement && document.documentElement.innerHTML;
      return getCsrfFromHtml(html);
    } catch (_) {
      return null;
    }
  }

  async function getTokensFromBg() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'vinted:getTokens', origin: ORIGIN }, (res) => {
          if (chrome.runtime.lastError) {
            resolve({});
            return;
          }
          resolve(res || {});
        });
      } catch (_) {
        resolve({});
      }
    });
  }

  async function getAnonId() {
    const cookieAnon = getCookie('anon_id');
    if (cookieAnon) return cookieAnon;
    const bg = await getTokensFromBg();
    return (bg && bg.anonId) || null;
  }

  async function refreshCsrf() {
    const res = await fetch(`${ORIGIN}/items/new`, {
      credentials: 'include',
      cache: 'no-store',
    });
    const html = await res.text();
    if (!res.ok) {
      throw makeHttpError('Failed to refresh CSRF token', res.status, html);
    }
    const token = getCsrfFromHtml(html);
    if (!token) {
      throw new Error('Could not extract CSRF token. Please refresh the page and try again.');
    }
    return token;
  }

  async function getCsrf() {
    // Prefer live captured CSRF token from recent XHRs over stale initial SSR DOM
    const fromBg = await getTokensFromBg();
    if (fromBg && fromBg.csrf) return fromBg.csrf;
    const fromDom = getCsrfFromDOM();
    if (fromDom) return fromDom;
    return refreshCsrf();
  }

  function getMemberId() {
    try {
      const m = (location.pathname || '').match(/\/member\/(\d+)/);
      if (m) return m[1];
    } catch (_) {}
    const vuid = getCookie('v_uid');
    return vuid && /^(\d+)$/.test(vuid) ? vuid : null;
  }

  function computeDaysFromPhotos(item) {
    const photos = (item && item.photos) || [];
    let ts = null;
    for (const p of photos) {
      const hr = p && p.high_resolution;
      const t = hr && hr.timestamp;
      if (t != null) {
        const num = typeof t === 'number' ? t : parseInt(String(t), 10);
        if (!Number.isNaN(num)) {
          ts = ts == null ? num : Math.min(ts, num);
        }
      }
    }
    if (ts == null) return null;
    const created = new Date(ts * 1000);
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const createdStart = new Date(created.getFullYear(), created.getMonth(), created.getDate());
    const days = Math.max(0, Math.round((todayStart - createdStart) / 86400000));
    return { days, created };
  }

  function formatDaysLabel(days) {
    if (days <= 0) return 'Created today';
    if (days === 1) return 'Created 1 day ago';
    return `Created ${days} days ago`;
  }

  function getDescriptionContainerById(id) {
    const exact = document.querySelector(`[data-testid="product-item-id-${id}--description--content"]`);
    if (exact) return exact;
    return document.querySelector(`[data-testid="product-item-id-${id}--description"] .web_ui__Cell__body`);
  }

  function insertCreatedAtLine(container, label) {
    if (!container) return;
    if (container.querySelector('.vinted-created-at')) return;
    const wrap = document.createElement('div');
    wrap.className = 'new-item-box__description vinted-created-at';
    const p = document.createElement('p');
    p.className = 'web_ui__Text__text web_ui__Text__caption web_ui__Text__left web_ui__Text__truncated';
    p.textContent = label;
    wrap.appendChild(p);
    container.appendChild(wrap);
  }

  function applyCreatedLabels() {
    for (const [id, label] of createdAtCache.entries()) {
      const desc = getDescriptionContainerById(id);
      if (desc) insertCreatedAtLine(desc, label);
    }
  }

  async function fetchWardrobePage(pageNum = 1) {
    const memberId = getMemberId();
    if (!memberId) return null;

    let csrf = null;
    try {
      csrf = await getCsrf();
    } catch (_) {
      csrf = null;
    }
    const anonId = await getAnonId();

    const params = new URLSearchParams({
      page: String(pageNum),
      per_page: '20',
      order: 'relevance',
    }).toString();

    try {
      const res = await fetch(`${ORIGIN}/api/v2/wardrobe/${memberId}/items?${params}`, {
        credentials: 'include',
        headers: {
          accept: 'application/json, text/plain, */*',
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
          ...(anonId ? { 'x-anon-id': anonId } : {}),
        },
      });
      if (!res.ok) return null;
      const j = await res.json().catch(() => null);
      if (!j) return null;

      const pagination = j.pagination || {};
      if (pagination.total_pages) {
        totalPages = pagination.total_pages;
      }

      const items = j.items || [];
      for (const it of items) {
        const id = it && it.id;
        if (!id) continue;
        wardrobeItemMap.set(String(id), it);
        const comp = computeDaysFromPhotos(it);
        if (!comp) continue;
        createdAtCache.set(String(id), formatDaysLabel(comp.days));
      }

      return { items, pagination };
    } catch (_) {
      return null;
    }
  }

  async function fetchWardrobeAndAnnotate() {
    if (wardrobeFetched || wardrobePage1InFlight) return;
    wardrobePage1InFlight = true;
    try {
      const result = await fetchWardrobePage(1);
      wardrobeFetched = true;
      if (result) {
        lastFetchedPage = 1;
        if (totalPages !== null && lastFetchedPage >= totalPages) {
          wardrobeExhausted = true;
        }
        applyCreatedLabels();
      } else {
        wardrobeExhausted = true;
      }
    } finally {
      wardrobePage1InFlight = false;
    }
  }

  function getVisibleItemIds() {
    const itemElements = document.querySelectorAll(ITEM_CARD_SELECTOR);
    const itemIds = [];
    for (const el of itemElements) {
      const testid = el.getAttribute('data-testid') || '';
      const m = testid.match(/^product-item-id-(\d+)/);
      if (m) itemIds.push(m[1]);
    }
    return itemIds;
  }

  async function fetchMissingItemData() {
    if (isFetchingMissing || wardrobeExhausted || !wardrobeFetched) return;

    const visibleIds = getVisibleItemIds();
    const missingIds = visibleIds.filter((id) => !wardrobeItemMap.has(id) && !checkedMissingIds.has(id));
    if (missingIds.length === 0) return;

    isFetchingMissing = true;
    try {
      let nextPage = lastFetchedPage + 1;
      let maxAttempts = 5;

      while (missingIds.some((id) => !wardrobeItemMap.has(id)) && maxAttempts > 0) {
        if (totalPages !== null && nextPage > totalPages) {
          wardrobeExhausted = true;
          break;
        }
        const result = await fetchWardrobePage(nextPage);
        if (!result || !result.items || result.items.length === 0) {
          wardrobeExhausted = true;
          break;
        }
        lastFetchedPage = nextPage;
        nextPage += 1;
        maxAttempts -= 1;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }

      for (const id of missingIds) {
        if (!wardrobeItemMap.has(id)) {
          checkedMissingIds.add(id);
        }
      }
      applyCreatedLabels();
    } finally {
      isFetchingMissing = false;
    }
  }

  async function getItemDetails(itemId, csrf) {
    const anonId = await getAnonId();

    const editorRes = await fetch(`${ORIGIN}/api/v2/item_upload/items/${itemId}`, {
      credentials: 'include',
      headers: {
        'x-csrf-token': csrf,
        'x-enable-multiple-size-groups': 'true',
        ...(anonId ? { 'x-anon-id': anonId } : {}),
        accept: 'application/json, text/plain, */*',
      },
    });

    if (editorRes.ok) {
      const j = await editorRes.json();
      return j.item || j || {};
    }

    const editorBody = await editorRes.text().catch(() => '');
    // Propagate auth/CSRF/antibot/rate-limit errors so transactional orchestrator can refresh CSRF or abort safely
    if (editorRes.status !== 404 && editorRes.status !== 405) {
      throw makeHttpError('Failed to fetch editable item details', editorRes.status, editorBody);
    }

    // Fallback to public endpoint only when editor endpoint is unavailable (404/405), merged with cached wardrobe item
    const publicRes = await fetch(`${ORIGIN}/api/v2/items/${itemId}`, {
      credentials: 'include',
      headers: {
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(anonId ? { 'x-anon-id': anonId } : {}),
        accept: 'application/json, text/plain, */*',
      },
    });
    if (!publicRes.ok) {
      const pubBody = await publicRes.text().catch(() => '');
      throw makeHttpError('Failed to fetch item details', publicRes.status, pubBody);
    }
    const pubJson = await publicRes.json();
    const cached = wardrobeItemMap.get(String(itemId)) || {};
    return { ...cached, ...(pubJson.item || {}) };
  }

  function base64ToBlob(base64, contentType) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: contentType || 'image/jpeg' });
  }

  async function downloadAsBlob(url) {
    // 1) Try direct CORS fetch first
    try {
      const res = await fetch(url, { credentials: 'omit', mode: 'cors' });
      if (res.ok) {
        const blob = await res.blob();
        if (blob && blob.size > 0) return blob;
      }
    } catch (_) {
      // fall through to background service worker fetch
    }

    // 2) Fallback: fetch via MV3 background service worker as JSON-safe Base64
    const bgRes = await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'vinted:fetchImageBase64', url }, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(res);
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || String(e) });
      }
    });

    if (!bgRes || !bgRes.ok || !bgRes.base64) {
      throw new Error(
        `Failed to download photo: ${(bgRes && (bgRes.status || bgRes.error)) || 'unknown error'}`
      );
    }

    const blob = base64ToBlob(bgRes.base64, bgRes.contentType || 'image/jpeg');
    if (!blob || blob.size === 0) {
      throw new Error('Decoded photo blob is empty');
    }
    return blob;
  }

  async function reencodePhotoAsJpeg(blob) {
    if (!blob || !(blob instanceof Blob) || blob.size === 0) {
      throw new Error('Invalid image blob');
    }
    if (typeof createImageBitmap !== 'function') {
      return blob;
    }
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return blob;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0);
        // Strip EXIF and slightly vary JPEG quality to produce a clean JPEG with a fresh hash
        const quality = 0.91 + Math.random() * 0.04;
        const reencoded = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (reencoded && reencoded.size > 0) {
          return reencoded;
        }
        return blob;
      } finally {
        if (bitmap && typeof bitmap.close === 'function') bitmap.close();
      }
    } catch (e) {
      log('Canvas JPEG re-encode skipped, using original blob:', e);
      return blob;
    }
  }

  async function uploadPhoto(csrf, file, tempUuid) {
    const fd = new FormData();
    fd.append('photo[type]', 'item');
    fd.append('photo[temp_uuid]', tempUuid);
    fd.append('photo[file]', file, 'photo.jpg');
    const anonId = await getAnonId();

    const res = await fetch(`${ORIGIN}/api/v2/photos`, {
      method: 'POST',
      body: fd,
      credentials: 'include',
      headers: {
        'x-csrf-token': csrf,
        'x-enable-multiple-size-groups': 'true',
        ...(anonId ? { 'x-anon-id': anonId } : {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw makeHttpError('Photo upload failed', res.status, body);
    }
    return res.json();
  }

  async function createItem(csrf, payload) {
    const anonId = await getAnonId();
    const res = await fetch(`${ORIGIN}/api/v2/item_upload/items`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        'x-enable-multiple-size-groups': 'true',
        'x-upload-form': 'true',
        ...(anonId ? { 'x-anon-id': anonId } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw makeHttpError('Create listing failed', res.status, body);
    }
    return res.json();
  }

  async function verifyItemCreated(newId, csrf) {
    const anonId = await getAnonId();
    const res = await fetch(`${ORIGIN}/api/v2/item_upload/items/${newId}`, {
      credentials: 'include',
      headers: {
        'x-csrf-token': csrf,
        'x-enable-multiple-size-groups': 'true',
        ...(anonId ? { 'x-anon-id': anonId } : {}),
        accept: 'application/json, text/plain, */*',
      },
    });
    if (res.status === 404) {
      return { exists: false, active: false, reason: 'New listing returned 404' };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw makeHttpError('Verify new listing failed', res.status, body);
    }
    const j = await res.json().catch(() => null);
    const item = (j && (j.item || j)) || null;
    if (!item || (item.id != null && String(item.id) !== String(newId))) {
      return { exists: false, active: false, reason: 'Invalid verification response' };
    }
    if (item.is_closed || item.is_deleted || item.status === 'deleted') {
      return { exists: true, active: false, reason: 'New listing was closed or removed by Vinted' };
    }
    return { exists: true, active: true };
  }

  async function deleteItem(csrf, itemId) {
    const anonId = await getAnonId();
    const res = await fetch(`${ORIGIN}/api/v2/items/${itemId}/delete`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'x-csrf-token': csrf,
        ...(anonId ? { 'x-anon-id': anonId } : {}),
        accept: 'application/json, text/plain, */*',
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw makeHttpError('Delete old listing failed', res.status, body);
    }
    try {
      return await res.json();
    } catch (_) {
      return { ok: true };
    }
  }

  async function saveBackup(backup) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([BACKUP_STORAGE_KEY], (data) => {
          const list = Array.isArray(data && data[BACKUP_STORAGE_KEY]) ? data[BACKUP_STORAGE_KEY] : [];
          const filtered = list.filter((entry) => entry && String(entry.id) !== String(backup.id));
          filtered.unshift(backup);
          const trimmed = filtered.slice(0, MAX_STORED_BACKUPS);
          chrome.storage.local.set({ [BACKUP_STORAGE_KEY]: trimmed }, () => resolve());
        });
      } catch (_) {
        resolve();
      }
    });
  }

  async function clearBackup(itemId) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([BACKUP_STORAGE_KEY], (data) => {
          const list = Array.isArray(data && data[BACKUP_STORAGE_KEY]) ? data[BACKUP_STORAGE_KEY] : [];
          const filtered = list.filter((entry) => entry && String(entry.id) !== String(itemId));
          chrome.storage.local.set({ [BACKUP_STORAGE_KEY]: filtered }, () => resolve());
        });
      } catch (_) {
        resolve();
      }
    });
  }

  function uuidv4() {
    if (crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) =>
      (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)
    );
  }

  async function republishFromButton(btn) {
    if (activeRelistItemId) {
      showNotice(
        'Another relist is already in progress. Please wait for it to finish before starting another.',
        'warning'
      );
      return;
    }

    const itemId = findClosestItemId(btn);
    if (!itemId) {
      showNotice('Could not determine item id. Nothing was modified.', 'error');
      return;
    }

    activeRelistItemId = itemId;
    btn.disabled = true;
    btn.classList.add('is-loading');
    setButtonLabel(btn, 'Loading…');

    try {
      const result = await Core.relistItemTransactional(itemId, {
        origin: ORIGIN,
        maxPhotoRetries: 2,
        deleteDelayMs: 1000,
        generateUuid: uuidv4,
        getCsrf,
        refreshCsrf,
        getItemDetails,
        downloadPhoto: downloadAsBlob,
        reencodePhoto: reencodePhotoAsJpeg,
        uploadPhoto,
        createItem,
        verifyItemCreated,
        deleteItem,
        saveBackup,
        clearBackup,
        onProgress: (stage, detail) => {
          if (stage === 'fetching') {
            setButtonLabel(btn, 'Fetching…');
          } else if (stage === 'photos') {
            if (detail && detail.total) {
              setButtonLabel(btn, `Photos ${detail.current}/${detail.total}…`);
            } else {
              setButtonLabel(btn, 'Photos…');
            }
          } else if (stage === 'creating') {
            setButtonLabel(btn, 'Publishing…');
          } else if (stage === 'verifying') {
            setButtonLabel(btn, 'Verifying…');
          } else if (stage === 'deleting') {
            setButtonLabel(btn, 'Cleaning old…');
          }
        },
      });

      if (result.partial) {
        showNotice(
          `New listing #${result.newItemId} is live! Could not automatically delete old listing #${result.oldItemId} (${result.deleteError}). No data was lost.`,
          'warning',
          {
            label: 'Retry Delete Old Listing',
            onClick: async (retryBtn) => {
              retryBtn.disabled = true;
              retryBtn.textContent = 'Deleting…';
              try {
                const csrf = await refreshCsrf().catch(() => getCsrf());
                await deleteItem(csrf, result.oldItemId);
                await clearBackup(result.oldItemId);
                showNotice('Old listing deleted! Refreshing the page…', 'success');
                setTimeout(() => {
                  try {
                    window.location.reload();
                  } catch (_) {}
                }, 1200);
              } catch (delErr) {
                retryBtn.disabled = false;
                retryBtn.textContent = 'Retry Delete Old Listing';
                showNotice(
                  `Still could not delete old listing #${result.oldItemId}: ${delErr.message || delErr}. You can delete it manually; your new listing #${result.newItemId} is safe.`,
                  'warning'
                );
              }
            },
          }
        );
      } else {
        showNotice(
          `Item relisted safely as #${result.newItemId}. Refreshing the page…`,
          'success'
        );
        setTimeout(() => {
          try {
            window.location.reload();
          } catch (_) {}
        }, 1200);
      }
    } catch (e) {
      console.error('[Vinted Relister] Relist aborted safely:', e);
      const msg = (e && e.message) || String(e);
      if (e && e.phase === 'verify' && e.newItemId) {
        showNotice(msg, 'warning');
      } else {
        showNotice(msg, 'error');
      }
    } finally {
      activeRelistItemId = null;
      btn.disabled = false;
      btn.classList.remove('is-loading');
      setButtonLabel(btn, 'Relist');
    }
  }

  function injectButtons() {
    ensureStyles();
    fetchWardrobeAndAnnotate();
    fetchMissingItemData();

    const bumped = document.querySelectorAll(BOOST_BUTTON_SELECTOR);
    let count = 0;
    for (const b of bumped) {
      if (b.parentElement && b.parentElement.querySelector('.vinted-republish-btn')) continue;
      const btn = makeButton('Relist');
      btn.classList.add('vinted-republish-btn');
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        republishFromButton(btn);
      });
      if (b.parentElement) {
        const spacer = document.createElement('div');
        spacer.className = 'vinted-relist-spacer';
        b.parentElement.appendChild(spacer);
        b.parentElement.appendChild(btn);
        count += 1;
      }
    }
    if (count > 0) log('Injected', count, 'relist buttons');
    applyCreatedLabels();
  }

  function isOwnNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return (
      node.id === 'vinted-relist-notice' ||
      node.id === 'vinted-republish-style' ||
      node.classList.contains('vinted-republish-btn') ||
      node.classList.contains('vinted-relist-spacer') ||
      node.classList.contains('vinted-created-at')
    );
  }

  function scheduleInjectButtons(mutations) {
    if (Array.isArray(mutations)) {
      const hasExternalChange = mutations.some((m) => {
        const addedExternal = Array.from(m.addedNodes || []).some((n) => !isOwnNode(n));
        return addedExternal;
      });
      if (!hasExternalChange) return;
    }
    clearTimeout(injectDebounceTimer);
    injectDebounceTimer = setTimeout(() => {
      injectButtons();
    }, 250);
  }

  const obs = new MutationObserver(scheduleInjectButtons);
  obs.observe(document.documentElement, { childList: true, subtree: true });
  injectButtons();
})();
