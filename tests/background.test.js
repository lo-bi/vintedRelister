'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const bg = require('../background.js');

test('extractHeaderTokens only returns present headers without nulling missing ones', () => {
  const onlyAnon = bg.extractHeaderTokens([
    { name: 'X-Anon-Id', value: 'anon-123' },
    { name: 'Accept', value: 'application/json' },
  ]);
  assert.deepEqual(onlyAnon, { anonId: 'anon-123' });
  assert.equal('csrf' in onlyAnon, false);

  const onlyCsrf = bg.extractHeaderTokens([{ name: 'x-csrf-token', value: 'csrf-xyz' }]);
  assert.deepEqual(onlyCsrf, { csrf: 'csrf-xyz' });
  assert.equal('anonId' in onlyCsrf, false);
});

test('mergeOriginTokens preserves existing stored csrf when a new request only sends anonId', () => {
  const existing = {
    'https://www.vinted.ro': { csrf: 'csrf-saved', anonId: 'anon-old' },
  };
  const updated = bg.mergeOriginTokens(existing, 'https://www.vinted.ro', { anonId: 'anon-new' });

  assert.equal(updated['https://www.vinted.ro'].csrf, 'csrf-saved');
  assert.equal(updated['https://www.vinted.ro'].anonId, 'anon-new');
});

test('mergeOriginTokens isolates tokens per Vinted origin', () => {
  let map = {};
  map = bg.mergeOriginTokens(map, 'https://www.vinted.ro', { csrf: 'ro-csrf', anonId: 'ro-anon' });
  map = bg.mergeOriginTokens(map, 'https://www.vinted.fr', { csrf: 'fr-csrf' });

  assert.equal(map['https://www.vinted.ro'].csrf, 'ro-csrf');
  assert.equal(map['https://www.vinted.fr'].csrf, 'fr-csrf');
  assert.equal(map['https://www.vinted.fr'].anonId, undefined);
});

test('arrayBufferToBase64 encodes binary image bytes faithfully for JSON-safe MV3 messaging', () => {
  const original = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const b64 = bg.arrayBufferToBase64(original.buffer);
  assert.equal(typeof b64, 'string');
  const decoded = Buffer.from(b64, 'base64');
  assert.deepEqual(Array.from(decoded), Array.from(original));
});

test('isAllowedImageUrl permits Vinted CDN hosts and rejects arbitrary third-party hosts', () => {
  assert.equal(bg.isAllowedImageUrl('https://images1.vinted.net/t/01_001/f800/abc.jpeg'), true);
  assert.equal(bg.isAllowedImageUrl('https://images2.vinted.com/t/photo.webp'), true);
  assert.equal(bg.isAllowedImageUrl('http://images1.vinted.net/t/photo.jpeg'), false);
  assert.equal(bg.isAllowedImageUrl('https://evil.example.com/images1.vinted.net/a.jpg'), false);
  assert.equal(bg.isAllowedImageUrl('file:///etc/passwd'), false);
});

test('mergeAllOriginTokens preserves concurrent updates across distinct origins', () => {
  const stored = {
    'https://www.vinted.ro': { csrf: 'ro-old', anonId: 'ro-anon' },
    'https://www.vinted.de': { csrf: 'de-csrf' },
  };
  const memory = {
    'https://www.vinted.ro': { csrf: 'ro-new' },
    'https://www.vinted.fr': { csrf: 'fr-csrf', anonId: 'fr-anon' },
  };
  const merged = bg.mergeAllOriginTokens(stored, memory);
  assert.deepEqual(merged['https://www.vinted.ro'], { csrf: 'ro-new', anonId: 'ro-anon' });
  assert.deepEqual(merged['https://www.vinted.de'], { csrf: 'de-csrf' });
  assert.deepEqual(merged['https://www.vinted.fr'], { csrf: 'fr-csrf', anonId: 'fr-anon' });
});

test('manifest.json is valid MV3 and references existing scripts and icons in correct load order', () => {
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(fs.existsSync(path.join(root, manifest.background.service_worker)));
  assert.deepEqual(manifest.content_scripts[0].js, ['core.js', 'content.js']);
  for (const script of manifest.content_scripts[0].js) {
    assert.ok(fs.existsSync(path.join(root, script)), `Missing script ${script}`);
  }
  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(root, iconPath)), `Missing icon ${iconPath}`);
  }
});
