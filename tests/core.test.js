'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../core.js');

function makeSampleItem(overrides = {}) {
  return {
    id: 1001,
    title: 'Vintage Jacket',
    description: 'Great condition jacket',
    price_numeric: 120,
    price_currency: 'RON',
    brand_id: 53,
    brand_title: 'Nike',
    size_id: 207,
    catalog_id: 1206,
    status_id: 2,
    package_size_id: 2,
    is_unisex: false,
    color_ids: [1, 12],
    item_attributes: [{ code: 'material', ids: [44] }],
    photos: [
      { full_size_url: 'https://images1.vinted.net/t/photo1.jpeg' },
      { full_size_url: 'https://images1.vinted.net/t/photo2.jpeg' },
    ],
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const calls = [];
  const backups = new Map();
  let uploadCounter = 500;

  const deps = {
    origin: 'https://www.vinted.ro',
    maxPhotoRetries: 2,
    deleteDelayMs: 0,
    generateUuid: () => '11111111-2222-4333-8444-555555555555',
    sleep: async () => {},
    onProgress: (stage) => calls.push(`progress:${stage}`),
    getCsrf: async () => {
      calls.push('getCsrf');
      return 'csrf-1';
    },
    refreshCsrf: async () => {
      calls.push('refreshCsrf');
      return 'csrf-fresh';
    },
    getItemDetails: async (itemId, csrf) => {
      calls.push(`getItemDetails:${itemId}:${csrf}`);
      return makeSampleItem({ id: Number(itemId) });
    },
    downloadPhoto: async (url) => {
      calls.push(`downloadPhoto:${url}`);
      return { size: 4096, type: 'image/jpeg', url };
    },
    reencodePhoto: async (blob) => {
      calls.push(`reencodePhoto:${blob.url || 'blob'}`);
      return { size: 3900, type: 'image/jpeg', reencoded: true };
    },
    uploadPhoto: async (csrf, blob, tempUuid) => {
      calls.push(`uploadPhoto:${csrf}:${tempUuid}`);
      uploadCounter += 1;
      return { id: uploadCounter, orientation: 0 };
    },
    createItem: async (csrf, payload) => {
      calls.push(`createItem:${csrf}:${payload.item.assigned_photos.length}`);
      return { item: { id: 2002, title: payload.item.title } };
    },
    verifyItemCreated: async (newId, csrf) => {
      calls.push(`verifyItemCreated:${newId}:${csrf}`);
      return { exists: true, active: true };
    },
    deleteItem: async (csrf, itemId) => {
      calls.push(`deleteItem:${csrf}:${itemId}`);
      return { ok: true };
    },
    saveBackup: async (backup) => {
      calls.push(`saveBackup:${backup.id}`);
      backups.set(String(backup.id), backup);
    },
    clearBackup: async (itemId) => {
      calls.push(`clearBackup:${itemId}`);
      backups.delete(String(itemId));
    },
    ...overrides,
  };

  return { deps, calls, backups };
}

test('creates and verifies the new listing BEFORE deleting the original listing', async () => {
  const { deps, calls, backups } = makeDeps();

  const result = await core.relistItemTransactional('1001', deps);

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.newItemId, '2002');
  assert.equal(result.oldItemId, '1001');
  assert.equal(result.originalDeleted, true);

  const createIdx = calls.findIndex((c) => c.startsWith('createItem:'));
  const verifyIdx = calls.findIndex((c) => c.startsWith('verifyItemCreated:'));
  const deleteIdx = calls.findIndex((c) => c.startsWith('deleteItem:'));

  assert.ok(createIdx > -1, 'createItem must be called');
  assert.ok(verifyIdx > createIdx, 'verifyItemCreated must run after createItem');
  assert.ok(deleteIdx > verifyIdx, 'deleteItem must ONLY run after verifyItemCreated');
  assert.equal(backups.size, 0, 'backup is cleared after full completion');
});

test('NEVER deletes original listing when createItem fails with DataDome 403', async () => {
  const { deps, calls } = makeDeps({
    createItem: async () => {
      calls.push('createItem:fail');
      const err = new Error('HTTP 403: captcha-delivery datadome');
      err.status = 403;
      err.body = 'captcha-delivery datadome';
      throw err;
    },
  });

  await assert.rejects(
    () => core.relistItemTransactional('1001', deps),
    (err) => {
      assert.equal(err.originalDeleted, false);
      assert.equal(err.phase, 'create');
      assert.match(err.message, /not deleted/i);
      return true;
    }
  );

  assert.equal(
    calls.some((c) => c.startsWith('deleteItem:')),
    false,
    'deleteItem MUST NOT be called when createItem fails'
  );
});

test('NEVER deletes original listing when createItem fails with 422 validation error', async () => {
  const { deps, calls } = makeDeps({
    createItem: async () => {
      calls.push('createItem:422');
      const err = new Error('HTTP 422: invalid field');
      err.status = 422;
      err.body = '{"message":"invalid"}';
      throw err;
    },
  });

  await assert.rejects(
    () => core.relistItemTransactional('1001', deps),
    (err) => err.originalDeleted === false && err.phase === 'create'
  );

  assert.equal(calls.some((c) => c.startsWith('deleteItem:')), false);
});

test('NEVER deletes original listing if createItem returns missing or identical item ID', async () => {
  const { deps, calls } = makeDeps({
    createItem: async () => ({ item: { id: 1001 } }),
  });

  await assert.rejects(
    () => core.relistItemTransactional('1001', deps),
    (err) => err.originalDeleted === false && err.phase === 'create'
  );

  assert.equal(calls.some((c) => c.startsWith('deleteItem:')), false);
});

test('NEVER deletes original listing if post-create verification reports item inactive or missing', async () => {
  const { deps, calls } = makeDeps({
    verifyItemCreated: async () => ({ exists: false, active: false }),
  });

  await assert.rejects(
    () => core.relistItemTransactional('1001', deps),
    (err) => err.originalDeleted === false && err.phase === 'verify' && err.newItemId === '2002'
  );

  assert.equal(calls.some((c) => c.startsWith('deleteItem:')), false);
});

test('aborts BEFORE create and delete if any photo fails after retries (no silent photo loss)', async () => {
  let photo2Attempts = 0;
  const { deps, calls } = makeDeps({
    maxPhotoRetries: 2,
    downloadPhoto: async (url) => {
      calls.push(`downloadPhoto:${url}`);
      if (url.includes('photo2')) {
        photo2Attempts += 1;
        throw new Error('CDN 502');
      }
      return { size: 4096, type: 'image/jpeg', url };
    },
  });

  await assert.rejects(
    () => core.relistItemTransactional('1001', deps),
    (err) => err.originalDeleted === false && err.phase === 'photos' && /not deleted/i.test(err.message)
  );

  assert.equal(photo2Attempts, 3, '1 initial attempt + 2 retries');
  assert.equal(calls.some((c) => c.startsWith('createItem:')), false);
  assert.equal(calls.some((c) => c.startsWith('deleteItem:')), false);
});

test('retries transient photo failure and succeeds when retry works', async () => {
  let photo2Attempts = 0;
  const { deps } = makeDeps({
    maxPhotoRetries: 2,
    downloadPhoto: async (url) => {
      if (url.includes('photo2')) {
        photo2Attempts += 1;
        if (photo2Attempts === 1) throw new Error('temporary network hiccup');
      }
      return { size: 4096, type: 'image/jpeg', url };
    },
  });

  const result = await core.relistItemTransactional('1001', deps);
  assert.equal(result.ok, true);
  assert.equal(photo2Attempts, 2);
});

test('refreshes CSRF token and retries once when createItem fails with 401/CSRF error', async () => {
  let createCalls = 0;
  const { deps, calls } = makeDeps({
    createItem: async (csrf, payload) => {
      createCalls += 1;
      calls.push(`createItem:${csrf}`);
      if (createCalls === 1) {
        const err = new Error('HTTP 401: Invalid CSRF token');
        err.status = 401;
        err.body = 'Invalid CSRF token';
        throw err;
      }
      return { item: { id: 3003, title: payload.item.title } };
    },
  });

  const result = await core.relistItemTransactional('1001', deps);
  assert.equal(result.ok, true);
  assert.equal(result.newItemId, '3003');
  assert.equal(createCalls, 2);
  assert.ok(calls.includes('refreshCsrf'));
  assert.ok(calls.includes('deleteItem:csrf-fresh:1001'));
});

test('returns partial success without data loss when new listing is created but deleteItem fails', async () => {
  const { deps } = makeDeps({
    deleteItem: async () => {
      const err = new Error('HTTP 500: server error');
      err.status = 500;
      err.body = 'server error';
      throw err;
    },
  });

  const result = await core.relistItemTransactional('1001', deps);
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.newItemId, '2002');
  assert.equal(result.oldItemId, '1001');
  assert.equal(result.originalDeleted, false);
  assert.match(result.deleteError, /500/);
});

test('rejects sold, closed, or reserved items before touching any mutating endpoint', async () => {
  for (const flag of [{ is_sold: true }, { is_closed: true }, { is_reserved: true }]) {
    const { deps, calls } = makeDeps({
      getItemDetails: async () => makeSampleItem(flag),
    });

    await assert.rejects(
      () => core.relistItemTransactional('1001', deps),
      (err) => err.originalDeleted === false && err.phase === 'validate'
    );
    assert.equal(calls.some((c) => c.startsWith('uploadPhoto:')), false);
    assert.equal(calls.some((c) => c.startsWith('createItem:')), false);
    assert.equal(calls.some((c) => c.startsWith('deleteItem:')), false);
  }
});

test('parses string, comma-decimal, thousands-separated, number, and object price formats accurately', () => {
  assert.equal(core.parsePrice({ price_numeric: 45.5 }), 45.5);
  assert.equal(core.parsePrice({ price: '29.99' }), 29.99);
  assert.equal(core.parsePrice({ price: '29,50' }), 29.5);
  assert.equal(core.parsePrice({ price: '1,200.50' }), 1200.5);
  assert.equal(core.parsePrice({ price: '1.200,50' }), 1200.5);
  assert.equal(core.parsePrice({ price: 80 }), 80);
  assert.equal(core.parsePrice({ price: { amount: '150.00', currency_code: 'RON' } }), 150);
  assert.ok(Number.isNaN(core.parsePrice({})));
});

test('retries post-create verification once on transient 404/not-yet-indexed lag before failing', async () => {
  let verifyAttempts = 0;
  const { deps, calls } = makeDeps({
    verifyItemCreated: async () => {
      verifyAttempts += 1;
      calls.push(`verifyAttempt:${verifyAttempts}`);
      if (verifyAttempts === 1) {
        return { exists: false, active: false, reason: 'New listing returned 404' };
      }
      return { exists: true, active: true };
    },
  });

  const result = await core.relistItemTransactional('1001', deps);
  assert.equal(result.ok, true);
  assert.equal(result.originalDeleted, true);
  assert.equal(verifyAttempts, 2);
});

test('buildCreatePayload extracts brand_id from brand or brand_dto when top-level brand_id is absent', () => {
  const base = makeSampleItem({
    brand_id: undefined,
    brand_title: undefined,
    brand: { id: 88, title: 'Puma' },
  });
  const payload = core.buildCreatePayload(base, {
    tempUuid: 'u-1',
    assignedPhotos: [{ id: 1, orientation: 0 }],
    origin: 'https://www.vinted.ro',
  });
  assert.equal(payload.item.brand_id, 88);
  assert.equal(payload.item.brand, 'Puma');
});

test('extracts brand title safely even when brand is an object', () => {
  assert.equal(core.extractBrandTitle({ brand_title: 'Zara' }), 'Zara');
  assert.equal(core.extractBrandTitle({ brand: { id: 12, title: 'Adidas' } }), 'Adidas');
  assert.equal(core.extractBrandTitle({ brand_dto: { title: 'H&M' } }), 'H&M');
  assert.equal(core.extractBrandTitle({ brand: '   ' }), null);
});

test('falls back to color1_id/color2_id when color_ids is empty array', () => {
  assert.deepEqual(core.extractColorIds({ color_ids: [], color1_id: 5, color2_id: 9 }), [5, 9]);
  assert.deepEqual(core.extractColorIds({ color_ids: [3, 7], color1_id: 5 }), [3, 7]);
});

test('infers currency from Vinted country origin when API omits currency', () => {
  assert.equal(core.inferCurrencyFromOrigin('https://www.vinted.ro'), 'RON');
  assert.equal(core.inferCurrencyFromOrigin('https://www.vinted.co.uk'), 'GBP');
  assert.equal(core.inferCurrencyFromOrigin('https://www.vinted.pl'), 'PLN');
  assert.equal(core.inferCurrencyFromOrigin('https://www.vinted.fr'), 'EUR');
  assert.equal(core.inferCurrencyFromOrigin('https://www.vinted.com'), 'USD');
});

test('buildCreatePayload preserves fields and uses inferred currency', () => {
  const base = makeSampleItem({
    price_numeric: undefined,
    price_currency: undefined,
    price: '75.5',
    brand_title: undefined,
    brand: { id: 53, title: 'Nike' },
    color_ids: [],
    color1_id: 4,
    color2_id: 8,
  });

  const payload = core.buildCreatePayload(base, {
    tempUuid: 'uuid-123',
    assignedPhotos: [{ id: 901, orientation: 0 }],
    origin: 'https://www.vinted.ro',
  });

  assert.equal(payload.item.price, 75.5);
  assert.equal(payload.item.currency, 'RON');
  assert.equal(payload.item.brand, 'Nike');
  assert.deepEqual(payload.item.color_ids, [4, 8]);
  assert.deepEqual(payload.item.assigned_photos, [{ id: 901, orientation: 0 }]);
  assert.equal(payload.upload_session_id, 'uuid-123');
});

test('classifyHttpError distinguishes antibot 403 from CSRF 401/403 and 429 rate limits', () => {
  assert.equal(core.classifyHttpError(403, '<html>captcha-delivery.com datadome</html>').kind, 'antibot');
  assert.equal(core.classifyHttpError(403, '<html>captcha-delivery.com datadome</html>').retryable, false);
  assert.equal(core.classifyHttpError(401, 'Invalid CSRF token').kind, 'csrf');
  assert.equal(core.classifyHttpError(401, 'Invalid CSRF token').refreshCsrf, true);
  assert.equal(core.classifyHttpError(429, 'Too many requests').kind, 'rate_limit');
  assert.equal(core.classifyHttpError(429, 'Too many requests').retryable, true);
  assert.equal(core.classifyHttpError(422, '{"errors":["price"]}').kind, 'validation');
  assert.equal(core.classifyHttpError(422, '{"errors":["price"]}').retryable, false);
});
