'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VintedRelisterCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ORIGIN_CURRENCY_MAP = {
    '.ro': 'RON',
    '.pl': 'PLN',
    '.cz': 'CZK',
    '.hu': 'HUF',
    '.bg': 'BGN',
    '.dk': 'DKK',
    '.se': 'SEK',
    '.no': 'NOK',
    '.ch': 'CHF',
    '.co.uk': 'GBP',
    '.com': 'USD',
  };

  function inferCurrencyFromOrigin(origin) {
    if (!origin || typeof origin !== 'string') return 'EUR';
    let host = origin.toLowerCase();
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch (_) {
      // fall back to raw string matching
    }
    for (const [suffix, currency] of Object.entries(ORIGIN_CURRENCY_MAP)) {
      if (host.endsWith(suffix)) return currency;
    }
    return 'EUR';
  }

  function parseNumericValue(raw) {
    if (typeof raw === 'number') {
      return Number.isFinite(raw) ? raw : NaN;
    }
    if (typeof raw === 'string') {
      let normalized = raw.trim().replace(/\s+/g, '');
      if (!normalized) return NaN;
      const lastComma = normalized.lastIndexOf(',');
      const lastDot = normalized.lastIndexOf('.');
      if (lastComma > -1 && lastDot > -1) {
        if (lastComma > lastDot) {
          // European format: 1.200,50
          normalized = normalized.replace(/\./g, '').replace(',', '.');
        } else {
          // US/UK format: 1,200.50
          normalized = normalized.replace(/,/g, '');
        }
      } else if (lastComma > -1) {
        normalized = normalized.replace(',', '.');
      }
      const parsed = Number(normalized);
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function parsePrice(base) {
    if (!base || typeof base !== 'object') return NaN;

    const fromNumeric = parseNumericValue(base.price_numeric);
    if (Number.isFinite(fromNumeric) && fromNumeric > 0) return fromNumeric;

    if (typeof base.price === 'number' || typeof base.price === 'string') {
      const direct = parseNumericValue(base.price);
      if (Number.isFinite(direct)) return direct;
    }

    if (base.price && typeof base.price === 'object') {
      const fromAmount = parseNumericValue(base.price.amount);
      if (Number.isFinite(fromAmount)) return fromAmount;
    }

    return NaN;
  }

  function extractBrandId(base) {
    if (!base || typeof base !== 'object') return null;
    if (base.brand_id != null && base.brand_id !== '') return base.brand_id;
    if (base.brand && typeof base.brand === 'object' && base.brand.id != null) return base.brand.id;
    if (base.brand_dto && typeof base.brand_dto === 'object' && base.brand_dto.id != null) {
      return base.brand_dto.id;
    }
    return null;
  }

  function extractBrandTitle(base) {
    if (!base || typeof base !== 'object') return null;

    const candidates = [
      typeof base.brand_title === 'string' ? base.brand_title : null,
      typeof base.brand === 'string'
        ? base.brand
        : base.brand && typeof base.brand === 'object' && typeof base.brand.title === 'string'
          ? base.brand.title
          : null,
      base.brand_dto && typeof base.brand_dto.title === 'string' ? base.brand_dto.title : null,
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
    return null;
  }

  function extractColorIds(base) {
    if (!base || typeof base !== 'object') return [];
    if (Array.isArray(base.color_ids) && base.color_ids.length > 0) {
      return base.color_ids.filter((id) => id != null && id !== '');
    }
    return [base.color1_id, base.color2_id].filter((id) => id != null && id !== '');
  }

  function pickPhotos(src) {
    if (!src || !Array.isArray(src.photos)) return [];
    const seen = new Set();
    const out = [];
    for (const p of src.photos) {
      if (!p || typeof p !== 'object') continue;
      const u =
        p.full_size_url ||
        p.url ||
        (Array.isArray(p.thumbnails) && p.thumbnails[0] && p.thumbnails[0].url) ||
        null;
      if (u && typeof u === 'string' && !seen.has(u)) {
        seen.add(u);
        out.push(u);
      }
    }
    return out;
  }

  function validateItemForRelist(base) {
    if (!base || typeof base !== 'object') {
      return { ok: false, reason: 'Item details could not be loaded.' };
    }
    if (base.is_sold || base.is_closed || base.is_reserved || base.status === 'sold') {
      return { ok: false, reason: 'Cannot relist a sold, closed, or reserved item.' };
    }
    if (!base.title || !String(base.title).trim()) {
      return { ok: false, reason: 'Item title is missing; aborting to avoid an incomplete listing.' };
    }
    const price = parsePrice(base);
    if (!Number.isFinite(price) || price <= 0) {
      return { ok: false, reason: 'Item price could not be determined; aborting relist.' };
    }
    if (base.catalog_id == null) {
      return { ok: false, reason: 'Item category (catalog_id) is missing; aborting relist.' };
    }
    const photos = pickPhotos(base);
    if (photos.length === 0) {
      return { ok: false, reason: 'No photos found on this listing; aborting relist.' };
    }
    return { ok: true };
  }

  function buildCreatePayload(base, { tempUuid, assignedPhotos, origin }) {
    const priceObj = base.price && typeof base.price === 'object' ? base.price : {};
    const priceNum = parsePrice(base);
    const currency =
      base.price_currency ||
      priceObj.currency_code ||
      base.currency ||
      inferCurrencyFromOrigin(origin);
    const colorIds = extractColorIds(base);
    const brandTitle = extractBrandTitle(base);

    return {
      item: {
        id: null,
        currency,
        temp_uuid: tempUuid,
        title: String(base.title || '').trim(),
        description: base.description != null ? String(base.description) : '',
        brand_id: extractBrandId(base),
        brand: brandTitle,
        size_id: base.size_id || null,
        catalog_id: base.catalog_id || null,
        isbn: base.isbn || null,
        author: base.author || null,
        book_title: base.book_title || null,
        model: base.model || null,
        video_game_rating_id: base.video_game_rating_id || null,
        is_unisex: Boolean(base.is_unisex),
        status_id: base.status_id || 1,
        price: priceNum,
        package_size_id: base.package_size_id != null ? base.package_size_id : 1,
        shipment_prices: { domestic: null, international: null },
        color_ids: colorIds,
        assigned_photos: assignedPhotos,
        item_attributes: Array.isArray(base.item_attributes) ? base.item_attributes : [],
        manufacturer: base.manufacturer || null,
        manufacturer_labelling: base.manufacturer_labelling || null,
        measurement_length: base.measurement_length != null ? base.measurement_length : null,
        measurement_width: base.measurement_width != null ? base.measurement_width : null,
        measurement_unit: base.measurement_unit != null ? base.measurement_unit : null,
      },
      feedback_id: null,
      push_up: false,
      parcel: null,
      upload_session_id: tempUuid,
    };
  }

  function buildBackupSummary(base, itemId, origin) {
    const priceObj = base.price && typeof base.price === 'object' ? base.price : {};
    return {
      id: String(base.id || itemId),
      savedAt: new Date().toISOString(),
      origin: origin || null,
      title: base.title || '',
      description: base.description || '',
      price: parsePrice(base),
      currency:
        base.price_currency ||
        priceObj.currency_code ||
        base.currency ||
        inferCurrencyFromOrigin(origin),
      brand_id: extractBrandId(base),
      brand: extractBrandTitle(base),
      size_id: base.size_id || null,
      catalog_id: base.catalog_id || null,
      color_ids: extractColorIds(base),
      status_id: base.status_id || 1,
      package_size_id: base.package_size_id != null ? base.package_size_id : 1,
      isbn: base.isbn || null,
      author: base.author || null,
      book_title: base.book_title || null,
      model: base.model || null,
      video_game_rating_id: base.video_game_rating_id || null,
      measurement_length: base.measurement_length != null ? base.measurement_length : null,
      measurement_width: base.measurement_width != null ? base.measurement_width : null,
      measurement_unit: base.measurement_unit != null ? base.measurement_unit : null,
      photos: pickPhotos(base),
    };
  }

  function classifyHttpError(status, bodyText) {
    const body = String(bodyText || '');
    const code = Number(status) || 0;

    if (code === 403 && /captcha-delivery|__cf_chl|cf_chl|datadome/i.test(body)) {
      return {
        kind: 'antibot',
        retryable: false,
        refreshCsrf: false,
        message: 'Blocked by anti-bot protection (DataDome/Cloudflare). Refresh or re-login and try again.',
      };
    }

    if (code === 401 || code === 419 || (code === 403 && !/captcha-delivery|__cf_chl|cf_chl|datadome/i.test(body))) {
      return {
        kind: 'csrf',
        retryable: true,
        refreshCsrf: true,
        message: `Authentication/CSRF error (HTTP ${code}).`,
      };
    }

    if (code === 429) {
      return {
        kind: 'rate_limit',
        retryable: true,
        refreshCsrf: false,
        message: 'Rate limited by Vinted (HTTP 429). Please wait before retrying.',
      };
    }

    if (code === 400 || code === 422) {
      return {
        kind: 'validation',
        retryable: false,
        refreshCsrf: false,
        message: `Vinted rejected the listing payload (HTTP ${code}).`,
      };
    }

    if (code >= 500 && code <= 599) {
      return {
        kind: 'server',
        retryable: true,
        refreshCsrf: false,
        message: `Vinted server error (HTTP ${code}).`,
      };
    }

    return {
      kind: 'unknown',
      retryable: false,
      refreshCsrf: false,
      message: body || `HTTP ${code || 'error'}`,
    };
  }

  function makePhaseError(message, { phase, originalDeleted = false, newItemId = null, cause = null }) {
    const err = new Error(message);
    err.phase = phase;
    err.originalDeleted = originalDeleted;
    err.newItemId = newItemId;
    if (cause) err.cause = cause;
    return err;
  }

  function extractErrorStatus(err) {
    if (!err) return { status: 0, body: '' };
    if (typeof err.status === 'number') {
      return { status: err.status, body: err.body || err.message || '' };
    }
    const msg = String(err.message || err);
    const match = msg.match(/\bHTTP\s+(\d{3})\b/i) || msg.match(/\bfailed:\s*(\d{3})\b/i);
    return { status: match ? Number(match[1]) : 0, body: msg };
  }

  async function relistItemTransactional(itemId, deps) {
    const itemIdStr = String(itemId || '').trim();
    if (!itemIdStr) {
      throw makePhaseError('Could not determine item id. Original listing was not deleted.', {
        phase: 'validate',
        originalDeleted: false,
      });
    }

    const onProgress = typeof deps.onProgress === 'function' ? deps.onProgress : () => {};
    const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
    const maxPhotoRetries = Number.isInteger(deps.maxPhotoRetries) ? deps.maxPhotoRetries : 2;
    const deleteDelayMs = typeof deps.deleteDelayMs === 'number' ? deps.deleteDelayMs : 1000;

    let currentCsrf = null;

    async function runWithCsrfRetry(fn) {
      try {
        return await fn(currentCsrf);
      } catch (err) {
        const { status, body } = extractErrorStatus(err);
        const info = classifyHttpError(status, body);
        if (info.refreshCsrf && typeof deps.refreshCsrf === 'function') {
          currentCsrf = await deps.refreshCsrf();
          return await fn(currentCsrf);
        }
        throw err;
      }
    }

    // 1. Acquire CSRF token and fetch item details
    onProgress('fetching');
    try {
      currentCsrf = await deps.getCsrf();
    } catch (err) {
      throw makePhaseError(
        `Could not obtain CSRF token: ${err.message || err}. Original listing was not deleted.`,
        { phase: 'fetch', originalDeleted: false, cause: err }
      );
    }

    let base;
    try {
      base = await runWithCsrfRetry((csrf) => deps.getItemDetails(itemIdStr, csrf));
    } catch (err) {
      const { status, body } = extractErrorStatus(err);
      const info = classifyHttpError(status, body);
      const detail = info.kind === 'antibot' ? info.message : err.message || String(err);
      throw makePhaseError(
        `Failed to load item details (${detail}). Original listing was not deleted.`,
        { phase: 'fetch', originalDeleted: false, cause: err }
      );
    }

    // 2. Validate item before touching any mutating endpoint
    const validation = validateItemForRelist(base);
    if (!validation.ok) {
      throw makePhaseError(`${validation.reason} Original listing was not deleted.`, {
        phase: 'validate',
        originalDeleted: false,
      });
    }

    // 3. Persist local backup snapshot before making any changes
    const backupSummary = buildBackupSummary(base, itemIdStr, deps.origin);
    if (typeof deps.saveBackup === 'function') {
      try {
        await deps.saveBackup(backupSummary);
      } catch (_) {
        // Backup storage failure is non-fatal because we create before deleting
      }
    }

    // 4. Download, re-encode, and upload ALL photos (with retry; fail fast if any photo fails)
    onProgress('photos');
    const tempUuid = deps.generateUuid();
    const photoUrls = pickPhotos(base);
    const assignedPhotos = [];

    for (let i = 0; i < photoUrls.length; i += 1) {
      const url = photoUrls[i];
      onProgress('photos', { current: i + 1, total: photoUrls.length });

      let uploaded = null;
      let lastErr = null;

      for (let attempt = 0; attempt <= maxPhotoRetries; attempt += 1) {
        try {
          let blob = await deps.downloadPhoto(url);
          if (!blob || (typeof blob.size === 'number' && blob.size === 0)) {
            throw new Error('Downloaded image is empty');
          }
          if (typeof deps.reencodePhoto === 'function') {
            blob = await deps.reencodePhoto(blob);
          }
          const res = await runWithCsrfRetry((csrf) => deps.uploadPhoto(csrf, blob, tempUuid));
          if (!res || res.id == null) {
            throw new Error('Photo upload did not return a valid photo id');
          }
          uploaded = { id: res.id, orientation: res.orientation || 0 };
          break;
        } catch (err) {
          lastErr = err;
          const { status, body } = extractErrorStatus(err);
          const info = classifyHttpError(status, body);
          if (info.kind === 'antibot' || info.kind === 'validation') {
            break;
          }
          if (attempt < maxPhotoRetries) {
            await sleep(400 * (attempt + 1));
          }
        }
      }

      if (!uploaded) {
        throw makePhaseError(
          `Failed to upload photo ${i + 1} of ${photoUrls.length}: ${
            (lastErr && lastErr.message) || 'Unknown error'
          }. Original listing was not deleted.`,
          { phase: 'photos', originalDeleted: false, cause: lastErr }
        );
      }
      assignedPhotos.push(uploaded);
    }

    // 5. Build create payload and CREATE THE NEW LISTING FIRST (before deleting old!)
    const payload = buildCreatePayload(base, {
      tempUuid,
      assignedPhotos,
      origin: deps.origin,
    });

    onProgress('creating');
    let created;
    try {
      created = await runWithCsrfRetry(async (csrf) => {
        try {
          return await deps.createItem(csrf, payload);
        } catch (err) {
          const { status, body } = extractErrorStatus(err);
          const info = classifyHttpError(status, body);
          if (info.kind === 'rate_limit') {
            await sleep(1500);
            return await deps.createItem(csrf, payload);
          }
          throw err;
        }
      });
    } catch (err) {
      const { status, body } = extractErrorStatus(err);
      const info = classifyHttpError(status, body);
      const detail = info.kind === 'antibot' ? info.message : err.message || String(err);
      throw makePhaseError(
        `Failed to create new listing (${detail}). Original listing was not deleted.`,
        { phase: 'create', originalDeleted: false, cause: err }
      );
    }

    const rawNewId =
      created && created.item && created.item.id != null
        ? created.item.id
        : created && created.id != null
          ? created.id
          : null;
    const newItemId = rawNewId != null ? String(rawNewId).trim() : '';

    if (!newItemId || newItemId === itemIdStr) {
      throw makePhaseError(
        'Vinted did not return a valid new listing ID. Original listing was not deleted.',
        { phase: 'create', originalDeleted: false }
      );
    }

    // 6. Verify the new listing exists and is active BEFORE deleting the original
    if (typeof deps.verifyItemCreated === 'function') {
      onProgress('verifying', { newItemId });
      let check = null;
      const maxVerifyAttempts = 2;
      for (let attempt = 0; attempt < maxVerifyAttempts; attempt += 1) {
        if (deleteDelayMs > 0) {
          await sleep(deleteDelayMs);
        }
        try {
          check = await runWithCsrfRetry((csrf) => deps.verifyItemCreated(newItemId, csrf));
        } catch (err) {
          throw makePhaseError(
            `New listing #${newItemId} was created, but verification failed (${
              err.message || err
            }). Original listing was not deleted.`,
            { phase: 'verify', originalDeleted: false, newItemId, cause: err }
          );
        }
        if (check && check.exists && check.active) {
          break;
        }
        // Only retry once on eventual-consistency "not found yet"; if explicitly closed/deleted, stop immediately
        if (check && check.exists && !check.active) {
          break;
        }
      }
      if (!check || !check.exists || !check.active) {
        throw makePhaseError(
          `New listing #${newItemId} could not be confirmed active (${
            (check && check.reason) || 'not active'
          }). Original listing was not deleted.`,
          { phase: 'verify', originalDeleted: false, newItemId }
        );
      }
    } else if (deleteDelayMs > 0) {
      await sleep(deleteDelayMs);
    }

    // 7. ONLY NOW delete the original listing (zero data loss even if delete fails!)
    onProgress('deleting', { newItemId });
    try {
      await runWithCsrfRetry((csrf) => deps.deleteItem(csrf, itemIdStr));
    } catch (err) {
      return {
        ok: true,
        partial: true,
        newItemId,
        oldItemId: itemIdStr,
        originalDeleted: false,
        deleteError: (err && err.message) || String(err),
      };
    }

    if (typeof deps.clearBackup === 'function') {
      try {
        await deps.clearBackup(itemIdStr);
      } catch (_) {
        // non-fatal
      }
    }

    return {
      ok: true,
      partial: false,
      newItemId,
      oldItemId: itemIdStr,
      originalDeleted: true,
    };
  }

  return {
    inferCurrencyFromOrigin,
    parsePrice,
    extractBrandTitle,
    extractColorIds,
    pickPhotos,
    validateItemForRelist,
    buildCreatePayload,
    buildBackupSummary,
    classifyHttpError,
    relistItemTransactional,
  };
});
