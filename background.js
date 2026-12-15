'use strict';

// Service worker: capture CSRF and anon_id headers per Vinted origin and fetch CDN images safely

const STORAGE_KEY_TOKENS = 'vinted_tokens_by_origin';
const ALLOWED_IMAGE_HOST_RE = /^images[a-z0-9-]*\.vinted\.(net|com)$/i;

// In-memory cache keyed by origin (e.g. "https://www.vinted.ro" -> { csrf, anonId })
let tokensByOrigin = {};

function extractHeaderTokens(requestHeaders) {
  const found = {};
  if (!Array.isArray(requestHeaders)) return found;
  for (const h of requestHeaders) {
    if (!h || !h.name || !h.value) continue;
    const name = h.name.toLowerCase();
    if (name === 'x-csrf-token') {
      found.csrf = h.value;
    } else if (name === 'x-anon-id') {
      found.anonId = h.value;
    }
  }
  return found;
}

function mergeOriginTokens(existingMap, origin, incoming) {
  const base = existingMap && typeof existingMap === 'object' ? { ...existingMap } : {};
  if (!origin || !incoming || typeof incoming !== 'object') return base;
  const prev = base[origin] && typeof base[origin] === 'object' ? { ...base[origin] } : {};
  if (incoming.csrf) prev.csrf = incoming.csrf;
  if (incoming.anonId) prev.anonId = incoming.anonId;
  if (prev.csrf || prev.anonId) {
    base[origin] = prev;
  }
  return base;
}

function mergeAllOriginTokens(baseMap, overlayMap) {
  let result = baseMap && typeof baseMap === 'object' ? { ...baseMap } : {};
  if (!overlayMap || typeof overlayMap !== 'object') return result;
  for (const [origin, tokens] of Object.entries(overlayMap)) {
    result = mergeOriginTokens(result, origin, tokens);
  }
  return result;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isAllowedImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_IMAGE_HOST_RE.test(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function getOriginFromUrl(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch (_) {
    return null;
  }
}

function persistHeaderTokens(origin, incoming) {
  if (!origin || (!incoming.csrf && !incoming.anonId)) return;
  tokensByOrigin = mergeOriginTokens(tokensByOrigin, origin, incoming);

  try {
    chrome.storage.local.get([STORAGE_KEY_TOKENS], (data) => {
      const stored = (data && data[STORAGE_KEY_TOKENS]) || {};
      const merged = mergeAllOriginTokens(stored, tokensByOrigin);
      tokensByOrigin = merged;
      chrome.storage.local.set({ [STORAGE_KEY_TOKENS]: tokensByOrigin });
    });
  } catch (_) {
    // ignore storage errors
  }
}

const VINTED_API_URLS = [
  'https://www.vinted.fr/api/*',
  'https://www.vinted.de/api/*',
  'https://www.vinted.it/api/*',
  'https://www.vinted.es/api/*',
  'https://www.vinted.pt/api/*',
  'https://www.vinted.nl/api/*',
  'https://www.vinted.be/api/*',
  'https://www.vinted.pl/api/*',
  'https://www.vinted.cz/api/*',
  'https://www.vinted.sk/api/*',
  'https://www.vinted.hu/api/*',
  'https://www.vinted.ro/api/*',
  'https://www.vinted.bg/api/*',
  'https://www.vinted.lt/api/*',
  'https://www.vinted.lv/api/*',
  'https://www.vinted.ee/api/*',
  'https://www.vinted.gr/api/*',
  'https://www.vinted.si/api/*',
  'https://www.vinted.hr/api/*',
  'https://www.vinted.ie/api/*',
  'https://www.vinted.at/api/*',
  'https://www.vinted.ch/api/*',
  'https://www.vinted.dk/api/*',
  'https://www.vinted.se/api/*',
  'https://www.vinted.no/api/*',
  'https://www.vinted.fi/api/*',
  'https://www.vinted.co.uk/api/*',
  'https://www.vinted.com/api/*',
  'https://www.vinted.fr/*/api/*',
  'https://www.vinted.de/*/api/*',
  'https://www.vinted.it/*/api/*',
  'https://www.vinted.es/*/api/*',
  'https://www.vinted.pt/*/api/*',
  'https://www.vinted.nl/*/api/*',
  'https://www.vinted.be/*/api/*',
  'https://www.vinted.pl/*/api/*',
  'https://www.vinted.cz/*/api/*',
  'https://www.vinted.sk/*/api/*',
  'https://www.vinted.hu/*/api/*',
  'https://www.vinted.ro/*/api/*',
  'https://www.vinted.bg/*/api/*',
  'https://www.vinted.lt/*/api/*',
  'https://www.vinted.lv/*/api/*',
  'https://www.vinted.ee/*/api/*',
  'https://www.vinted.gr/*/api/*',
  'https://www.vinted.si/*/api/*',
  'https://www.vinted.hr/*/api/*',
  'https://www.vinted.ie/*/api/*',
  'https://www.vinted.at/*/api/*',
  'https://www.vinted.ch/*/api/*',
  'https://www.vinted.dk/*/api/*',
  'https://www.vinted.se/*/api/*',
  'https://www.vinted.no/*/api/*',
  'https://www.vinted.fi/*/api/*',
  'https://www.vinted.co.uk/*/api/*',
  'https://www.vinted.com/*/api/*',
];

if (typeof chrome !== 'undefined' && chrome.webRequest && chrome.webRequest.onBeforeSendHeaders) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        const origin = getOriginFromUrl(details.url);
        const found = extractHeaderTokens(details.requestHeaders || []);
        persistHeaderTokens(origin, found);
      } catch (_) {
        // ignore
      }
    },
    { urls: VINTED_API_URLS },
    ['requestHeaders']
  );
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'vinted:getTokens') {
      const origin =
        (msg.origin && getOriginFromUrl(msg.origin)) ||
        (sender && sender.tab && sender.tab.url && getOriginFromUrl(sender.tab.url)) ||
        null;

      const mem = (origin && tokensByOrigin[origin]) || {};
      if (mem.csrf && mem.anonId) {
        sendResponse({ csrf: mem.csrf, anonId: mem.anonId });
        return false;
      }

      chrome.storage.local.get([STORAGE_KEY_TOKENS], (data) => {
        const storedMap = (data && data[STORAGE_KEY_TOKENS]) || {};
        const stored = (origin && storedMap[origin]) || {};
        const csrf = mem.csrf || stored.csrf || null;
        const anonId = mem.anonId || stored.anonId || null;
        if (origin && (csrf || anonId)) {
          tokensByOrigin = mergeOriginTokens(tokensByOrigin, origin, { csrf, anonId });
        }
        sendResponse({ csrf, anonId });
      });
      return true;
    }

    if (msg && (msg.type === 'vinted:fetchImageBase64' || msg.type === 'vinted:fetchArrayBuffer') && msg.url) {
      if (!isAllowedImageUrl(msg.url)) {
        sendResponse({ ok: false, error: 'Blocked non-Vinted image URL' });
        return false;
      }

      (async () => {
        try {
          const res = await fetch(msg.url, { credentials: 'omit' });
          if (!res.ok) {
            sendResponse({ ok: false, status: res.status, statusText: res.statusText });
            return;
          }
          const buf = await res.arrayBuffer();
          if (!buf || buf.byteLength === 0) {
            sendResponse({ ok: false, error: 'Empty image response' });
            return;
          }
          const contentType = res.headers.get('content-type') || 'image/jpeg';
          const base64 = arrayBufferToBase64(buf);
          sendResponse({ ok: true, base64, contentType });
        } catch (e) {
          sendResponse({ ok: false, error: (e && e.message) || String(e) });
        }
      })();
      return true;
    }

    return false;
  });
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    extractHeaderTokens,
    mergeOriginTokens,
    mergeAllOriginTokens,
    arrayBufferToBase64,
    isAllowedImageUrl,
  };
}
