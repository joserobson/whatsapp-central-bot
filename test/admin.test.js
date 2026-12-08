import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/app.js';
import { createConfigStore } from '../src/config.js';
import { hashPassword } from '../src/admin/auth.js';
import { createState } from '../src/state.js';
import { createImageStore } from '../src/images.js';

test('login, sessão, CSRF, edição, prévia, expiração e logout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'panel-'));
  const path = join(dir, 'config.json');
  const company = { instance: 'alfa', displayName: 'Alfa', enabled: true, welcomeText: 'Olá', closingText: '', prefilledText: 'Oi', agents: [1, 2, 3].map(n => ({ label: `Pessoa ${n}`, phoneE164: `551199999${n}000` })) };
  await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultCooldownHours: 24, companies: [company] }));
  const config = createConfigStore(path, { info() {}, error() {} });
  await config.reload();
  let time = 0;
  const state = createState(join(dir, 'state.sqlite'));
  const imageStore = createImageStore(join(dir, 'images'));
  const app = createApp({ config, state, worker: { snapshot: () => ({}) }, admin: { imageStore, enabled: true, username: 'admin', passwordHash: await hashPassword('a-long-test-password'), origin: 'https://panel.example', now: () => time } });
  const origin = 'https://panel.example';
  const login = () => app.inject({ method: 'POST', url: '/admin/api/login', headers: { origin }, payload: { username: 'admin', password: 'a-long-test-password' } });
  try {
    assert.equal((await app.inject('/admin/api/companies')).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/api/login', payload: { username: 'admin', password: 'a-long-test-password' } })).statusCode, 403);
    const result = await login();
    assert.equal(result.statusCode, 200);
    assert.match(result.headers['content-security-policy'], /img-src 'self' https: data:/);
    assert.match(result.headers['set-cookie'], /HttpOnly/);
    assert.match(result.headers['set-cookie'], /Secure/);
    const cookie = result.headers['set-cookie'].split(';')[0];
    const csrf = result.json().csrf;
    const headers = { cookie, origin, 'x-csrf-token': csrf };
    assert.equal((await app.inject('/admin/api/metrics')).statusCode, 401);
    assert.equal((await app.inject({ url: '/admin/api/metrics?days=8', headers })).statusCode, 400);
    const day = 86_400_000;
    for (const [messageId, age, status, selectionId] of [
      ['recent', 1, 'sent'],
      ['older', 12, 'sent'],
      ['choice', 1, 'sent', 'agent-1'],
      ['uncertain', 2, 'ambiguous'],
      ['failed', 2, 'failed'],
      ['retry', 1, 'failed']
    ]) {
      const contact = '5511977777777';
      state.enqueue({ instance: 'alfa', messageId, contact, selectionId });
      const event = { instance: 'alfa', message_id: messageId, contact, selection_id: selectionId, attempts: messageId === 'retry' ? 1 : 3 };
      const occurredAt = time - age * day;
      if (status === 'failed') state.failed(event, 'test_failure', occurredAt);
      else state[status](event, occurredAt);
    }
    const metrics = async days => {
      const response = await app.inject({ url: `/admin/api/metrics?days=${days}`, headers });
      assert.equal(response.statusCode, 200);
      return response.json().companies;
    };
    const summary = { instance: 'alfa', displayName: 'Alfa', enabled: true, completed: 1, failed: 1, uncertain: 1, lastSentAt: -day };
    assert.deepEqual(await metrics(7), [summary]);
    assert.deepEqual(await metrics(30), [{ ...summary, completed: 2 }]);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa/status', headers: { origin }, payload: { enabled: false } })).statusCode, 401);
    const uploadPath = '/admin/api/companies/alfa/image-upload';
    const imageBody = { mimeType: 'image/jpeg', data: (await readFile(new URL('../src/admin/public/example-banner.jpg', import.meta.url))).toString('base64') };
    assert.equal((await app.inject({ method: 'POST', url: uploadPath, headers: { origin }, payload: imageBody })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: uploadPath, headers: { cookie, origin }, payload: imageBody })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: uploadPath, headers: { ...headers, origin: 'https://evil.example' }, payload: imageBody })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: uploadPath, headers, payload: { mimeType: 'image/jpeg', data: 'broken' } })).statusCode, 422);
    const upload = await app.inject({ method: 'POST', url: uploadPath, headers, payload: imageBody });
    assert.equal(upload.statusCode, 200);
    const uploadedId = upload.json().id;
    assert.equal(config.company('alfa').imageId, undefined);
    assert.equal((await app.inject(`/admin/api/images/${uploadedId}`)).statusCode, 401);
    assert.equal((await app.inject({ url: `/admin/api/images/${uploadedId}`, headers })).statusCode, 200);
    const reset = '/admin/api/companies/alfa/cooldown/reset';
    const release = { contact: '5511988887777' };
    for (const instance of ['alfa', 'beta']) state.sent({ instance, message_id: 'sent', contact: release.contact }, Date.now());
    assert.equal((await app.inject({ method: 'POST', url: reset, headers: { origin }, payload: release })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: reset, headers: { cookie, origin }, payload: release })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: reset, headers: { ...headers, origin: 'https://other.example' }, payload: release })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: reset, headers, payload: { contact: 'invalid' } })).statusCode, 422);
    assert.equal((await app.inject({ method: 'POST', url: reset.replace('alfa', 'missing'), headers, payload: release })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: reset, headers, payload: release })).statusCode, 200);
    assert.equal(state.clearCooldown('alfa', release.contact), 0);
    assert.equal(state.clearCooldown('beta', release.contact), 1);
    assert.equal((await app.inject({ url: '/admin/api/session', headers })).json().csrf, csrf);
    assert.equal((await app.inject({ url: '/admin/api/companies', headers })).json().companies.length, 1);
    const current = await app.inject({ url: '/admin/api/companies/alfa', headers });
    assert.equal(current.json().fields.hasEvolutionToken, false);
    assert.equal(Object.hasOwn(current.json().fields, 'evolutionToken'), false);
    assert.equal(current.json().fields.cooldownHours, 24);
    assert.equal(current.json().fields.messageFormat, 'text');
    assert.equal(current.json().fields.includePrefilledText, true);
    const { enabled: _enabled, hasEvolutionToken: _hasEvolutionToken, ...editableFields } = current.json().fields;
    const payload = { ...editableFields, cooldownHours: 1, welcomeText: '<img src=x onerror=alert(1)>' };
    for (const agents of [[], Array.from({ length: 11 }, (_, n) => ({ label: `Pessoa ${n}`, phoneE164: `551199999${n}000` }))]) {
      assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': current.headers.etag }, payload: { ...payload, agents } })).statusCode, 422);
    }
    for (const cooldownHours of [0, 721, 1.5, '1', null]) assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': current.headers.etag }, payload: { ...payload, cooldownHours } })).statusCode, 422);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { cookie, origin }, payload })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, origin: 'https://other.example' }, payload })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': current.headers.etag }, payload: { ...payload, enabled: false } })).statusCode, 400);
    assert.equal((await app.inject({ url: '/admin/api/companies/missing', headers })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload: { ...payload, agents: [] } })).statusCode, 422);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers, payload })).statusCode, 428);
    const preview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(preview.statusCode, 200);
    assert.ok(preview.json().text.startsWith(payload.welcomeText));
    payload.messageFormat = 'buttons';
    const buttonPreview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(buttonPreview.json().format, 'buttons');
    assert.equal(buttonPreview.json().content.buttons.length, 3);
    assert.equal(buttonPreview.json().content.buttons[0].displayText, payload.agents[0].label);
    payload.messageFormat = 'list';
    payload.agents = payload.agents.slice(0, 2);
    payload.includePrefilledText = false;
    payload.prefilledText = '';
    const listPreview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(listPreview.json().format, 'list');
    assert.equal(listPreview.json().content.sections[0].rows.length, 2);
    assert.equal(listPreview.json().content.buttonText, 'Escolher atendente');
    assert.doesNotMatch(listPreview.json().text, /\?text=/);
    payload.messageFormat = 'vcard';
    const cardsPreview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(cardsPreview.json().format, 'vcard');
    assert.equal(cardsPreview.json().content.contact.length, 2);
    assert.doesNotMatch(cardsPreview.json().text, /wa.me/);
    payload.messageFormat = 'image';
    payload.imageUrl = '';
    const imagePreview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(imagePreview.json().content.imageUrl, '/admin/example-banner.jpg');
    assert.match(imagePreview.json().text, /wa.me/);
    const sampleImage = await app.inject('/admin/example-banner.jpg');
    assert.equal(sampleImage.statusCode, 200);
    assert.match(sampleImage.headers['content-type'], /image\/jpeg/);
    payload.imageId = uploadedId;
    const uploadedPreview = await app.inject({ method: 'POST', url: '/admin/api/companies/alfa/preview', headers, payload });
    assert.equal(uploadedPreview.json().content.imageUrl, `/admin/api/images/${uploadedId}`);
    payload.evolutionToken = 'private-instance-token';
    payload.useSharedEvolutionKey = false;
    const updated = await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': current.headers.etag }, payload });
    assert.equal(updated.statusCode, 200);
    assert.doesNotMatch(updated.body, /private-instance-token/);
    const savedFields = await app.inject({ url: '/admin/api/companies/alfa', headers });
    assert.equal(savedFields.json().fields.hasEvolutionToken, true);
    assert.equal(Object.hasOwn(savedFields.json().fields, 'evolutionToken'), false);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': updated.headers.etag }, payload: { ...payload, instance: 'alfa-alternate', evolutionToken: '' } })).statusCode, 422);
    const restarted = createConfigStore(path, { info() {}, error() {} });
    await restarted.reload();
    assert.equal(restarted.company('alfa').cooldownHours, 1);
    assert.equal(restarted.company('alfa').messageFormat, 'image');
    assert.equal(restarted.company('alfa').imageUrl, '');
    assert.equal(restarted.company('alfa').imageId, uploadedId);
    assert.equal(restarted.company('alfa').includePrefilledText, false);
    assert.equal(restarted.company('alfa').prefilledText, '');
    assert.equal(restarted.company('alfa').evolutionToken, 'private-instance-token');
    assert.notEqual(updated.headers.etag, current.headers.etag);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': current.headers.etag }, payload })).statusCode, 412);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa/status', headers: { ...headers, 'if-match': updated.headers.etag }, payload: { enabled: 'false' } })).statusCode, 422);
    const disabled = await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa/status', headers: { ...headers, 'if-match': updated.headers.etag }, payload: { enabled: false } });
    assert.equal(disabled.statusCode, 200);
    assert.equal(config.company('alfa'), undefined);
    assert.equal((await app.inject({ url: '/admin/api/companies', headers })).json().companies[0].enabled, false);
    const disabledFields = await app.inject({ url: '/admin/api/companies/alfa', headers });
    assert.equal(disabledFields.json().fields.enabled, false);
    assert.equal(disabledFields.json().fields.agents.length, 2);
    assert.equal((await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa/status', headers: { ...headers, 'if-match': updated.headers.etag }, payload: { enabled: true } })).statusCode, 412);
    const enabled = await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa/status', headers: { ...headers, 'if-match': disabledFields.headers.etag }, payload: { enabled: true } });
    assert.equal(enabled.statusCode, 200);
    assert.ok(config.company('alfa'));
    const sharedKey = await app.inject({ method: 'PUT', url: '/admin/api/companies/alfa', headers: { ...headers, 'if-match': enabled.headers.etag }, payload: { ...payload, evolutionToken: '', useSharedEvolutionKey: true } });
    assert.equal(sharedKey.statusCode, 200);
    assert.equal(config.company('alfa').evolutionToken, undefined);
    assert.equal((await app.inject({ url: '/admin/api/companies/alfa', headers })).json().fields.hasEvolutionToken, false);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/api/logout', headers, payload: {} })).statusCode, 204);
    assert.equal((await app.inject({ url: '/admin/api/session', headers })).statusCode, 401);
    const again = await login();
    time = 8 * 3_600_000;
    assert.equal((await app.inject({ url: '/admin/api/session', headers: { cookie: again.headers['set-cookie'].split(';')[0] } })).statusCode, 401);
    time = 0;
    for (let n = 0; n < 5; n++) assert.equal((await app.inject({ method: 'POST', url: '/admin/api/login', headers: { origin }, payload: { username: 'admin', password: 'wrong' } })).statusCode, 401);
    assert.equal((await login()).statusCode, 429);
    const page = await app.inject('/admin/');
    assert.equal(page.statusCode, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
    assert.equal((await app.inject('/admin/app.js')).statusCode, 200);
    assert.equal((await app.inject('/admin/model.js')).statusCode, 200);
    assert.equal((await app.inject('/admin/style.css')).statusCode, 200);
  } finally { await app.close(); state.close(); await rm(dir, { recursive: true, force: true }); }
});

test('aba Evolution protege operações e retorna campos permitidos para instâncias', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'panel-evolution-'));
  const path = join(dir, 'config.json');
  const company = { instance: 'Teste', displayName: 'Alfa', enabled: false, welcomeText: 'Olá', closingText: '', prefilledText: 'Oi', agents: [{ label: 'Atendente', phoneE164: '5511988887777' }] };
  await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultCooldownHours: 24, companies: [company] }));
  const config = createConfigStore(path, { info() {}, error() {} });
  await config.reload();
  const state = createState(join(dir, 'state.sqlite'));
  const calls = [];
  const rows = [
    { id: 'id-1', name: 'Teste', connectionStatus: 'open', integration: 'WHATSAPP-BAILEYS', token: 'instance-token', secretField: 'private-field' },
    { id: 'external-id', name: 'Externa', token: 'external-token' }
  ];
  const evolution = {
    instances: async key => { assert.equal(key, 'global-secret'); return rows; },
    createInstance: async (body, key) => {
      calls.push(['create', key, body]);
      rows.push({ id: 'new-id', name: body.instanceName });
      return { instance: { instanceName: body.instanceName, instanceId: 'new-id' }, qrcode: { base64: 'aGVsbG8=' } };
    },
    setWebhook: async (name, key, body) => { calls.push(['webhook', key, name, body]); },
    connect: async (name, key) => { calls.push(['connect', key, name]); return { base64: 'aGVsbG8=' }; },
    restart: async (name, key) => { calls.push(['restart', key, name]); },
    logout: async (name, key) => { calls.push(['logout', key, name]); },
    deleteInstance: async (name, key) => { calls.push(['delete', key, name]); }
  };
  const origin = 'https://panel.example';
  const app = createApp({ config, state, worker: { snapshot: () => ({}) }, webhookSecret: 'test-webhook-secret-123', admin: { enabled: true, username: 'admin', passwordHash: await hashPassword('a-long-test-password'), origin, evolution, evolutionApiKey: 'global-secret' } });
  try {
    assert.equal((await app.inject('/admin/api/evolution/instances')).statusCode, 401);
    const login = await app.inject({ method: 'POST', url: '/admin/api/login', headers: { origin }, payload: { username: 'admin', password: 'a-long-test-password' } });
    const headers = { cookie: login.headers['set-cookie'].split(';')[0], origin, 'x-csrf-token': login.json().csrf };
    const denied = await app.inject({ method: 'POST', url: '/admin/api/evolution/instances', headers: { cookie: headers.cookie, origin }, payload: { name: 'Teste', integration: 'WHATSAPP-BAILEYS' } });
    assert.equal(denied.statusCode, 403);
    const list = await app.inject({ url: '/admin/api/evolution/instances', headers });
    assert.equal(list.statusCode, 200);
    assert.equal(list.headers['cache-control'], 'no-store');
    assert.deepEqual(list.json().instances.map(item => item.name), ['Teste']);
    assert.equal(list.json().instances[0].token, 'instance-token');
    assert.equal(JSON.stringify(list.json()).includes('secretField'), false);
    const configured = await app.inject({ method: 'POST', url: '/admin/api/evolution/webhooks/configure', headers, payload: {} });
    assert.equal(configured.statusCode, 200);
    assert.deepEqual(configured.json(), { total: 1, configured: 1, failures: [] });
    const created = await app.inject({ method: 'POST', url: '/admin/api/evolution/instances', headers, payload: { name: 'Nova', integration: 'WHATSAPP-BAILEYS' } });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json().qrCode, 'data:image/png;base64,aGVsbG8=');
    assert.equal(created.json().webhookConfigured, true);
    const listInstances = async () => (await app.inject({ url: '/admin/api/evolution/instances', headers })).json().instances.map(item => item.name);
    assert.deepEqual(await listInstances(), ['Teste', 'Nova']);
    for (const action of ['connect', 'restart', 'logout']) {
      const external = await app.inject({ method: 'POST', url: `/admin/api/evolution/instances/Externa/${action}`, headers, payload: {} });
      assert.equal(external.statusCode, 404);
      const result = await app.inject({ method: 'POST', url: `/admin/api/evolution/instances/Teste/${action}`, headers, payload: {} });
      assert.equal(result.statusCode, 200);
    }
    const external = await app.inject({ method: 'DELETE', url: '/admin/api/evolution/instances/Externa', headers, payload: {} });
    assert.equal(external.statusCode, 404);
    rows.at(-1).id = 'replacement-id';
    assert.deepEqual(await listInstances(), ['Teste']);
    rows.at(-1).id = 'new-id';
    const deleted = await app.inject({ method: 'DELETE', url: '/admin/api/evolution/instances/Nova', headers, payload: {} });
    assert.equal(deleted.statusCode, 200);
    assert.deepEqual(await listInstances(), ['Teste']);
    assert.deepEqual(calls.map(call => call.slice(0, 2)), [
      ['webhook', 'global-secret'], ['create', 'global-secret'], ['webhook', 'global-secret'], ['connect', 'global-secret'], ['restart', 'global-secret'], ['logout', 'global-secret'], ['delete', 'global-secret']
    ]);
    assert.equal(calls[0][2], 'Teste');
    assert.equal(calls[0][3], 'test-webhook-secret-123');
    assert.equal(calls[2][2], 'Nova');
    assert.deepEqual(calls[1][2], { instanceName: 'Nova', integration: 'WHATSAPP-BAILEYS', qrcode: true });
  } finally { await app.close(); state.close(); await rm(dir, { recursive: true, force: true }); }
});

test('painel desabilitado não registra rotas; credenciais inválidas impedem habilitação', () => {
  const options = { config: {}, state: {}, worker: {} };
  const app = createApp(options);
  assert.equal(app.hasRoute({ method: 'GET', url: '/admin/' }), false);
  assert.throws(() => createApp({ ...options, admin: { enabled: true } }));
  return app.close();
});
