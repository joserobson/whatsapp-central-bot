import { readFile } from 'node:fs/promises';
import { equal, token, validHash, verifyPassword } from './auth.js';
import { configError, editedCompany } from '../config.js';
import { buildReply, buildDelivery } from '../message.js';
import { evolutionInstancesResponse, evolutionQrResponse, evolutionStateResponse, validateEvolutionCreate } from '../evolution.js';

export function registerAdmin(app, config, options) {
  const { username, passwordHash, origin, state, imageStore, evolution, evolutionApiKey, webhookSecret, now = Date.now, secure = true } = options;
  if (!username || username.length > 100 || !validHash(passwordHash) || !origin) throw new Error('Configuracao administrativa invalida');
  const parsedOrigin = new URL(origin);
  if (parsedOrigin.origin !== origin || !['http:', 'https:'].includes(parsedOrigin.protocol) || (secure && parsedOrigin.protocol !== 'https:')) throw new Error('ADMIN_ORIGIN invalida');
  if (!secure && !['localhost', '127.0.0.1', '[::1]'].includes(parsedOrigin.hostname)) throw new Error('HTTP administrativo permitido apenas em loopback');
  const sessions = new Map();
  const attempts = new Map();
  const cookieName = 'admin_session';
  const cookie = (value, age) => `${cookieName}=${value}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const cleanup = () => {
    for (const [key, value] of sessions) if (value.expires <= now()) sessions.delete(key);
    for (const [key, value] of attempts) if (value.expires <= now()) attempts.delete(key);
  };
  const timer = setInterval(cleanup, 60_000);
  timer.unref();
  app.addHook('onClose', async () => { clearInterval(timer); sessions.clear(); attempts.clear(); });
  app.register(async admin => {
    admin.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
      reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      if (!request.url.startsWith('/admin/api/')) return;
      const mutating = !['GET', 'HEAD'].includes(request.method);
      if (mutating && (request.headers.origin !== origin || !request.headers['content-type']?.startsWith('application/json'))) return reply.code(403).send({ error: 'invalid_origin_or_content_type' });
      if (request.url === '/admin/api/login' && request.method === 'POST') return;
      const match = /(?:^|;\s*)admin_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '');
      const session = match && sessions.get(match[1]);
      if (!session || session.expires <= now()) {
        if (match) sessions.delete(match[1]);
        return reply.code(401).send({ error: 'unauthorized' });
      }
      request.adminSession = { ...session, id: match[1] };
      if (mutating && !equal(request.headers['x-csrf-token'], session.csrf)) return reply.code(403).send({ error: 'invalid_csrf' });
    });
    admin.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 503;
      reply.code(status).send({ error: status === 503 ? 'configuration_unavailable' : (error.code ? 'invalid_request' : error.message) });
    });
    const assets = { '/example-banner.jpg': ['example-banner.jpg', 'image/jpeg'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'application/javascript; charset=utf-8'], '/model.js': ['model.js', 'application/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
    for (const [path, [file, type]] of Object.entries(assets)) {
      admin.get(path, async (_request, reply) => reply.type(type).send(await readFile(new URL(`./public/${file}`, import.meta.url))));
    }
    admin.post('/api/login', async (request, reply) => {
      cleanup();
      const key = request.ip;
      if (!attempts.has(key) && attempts.size >= 10000) return reply.code(429).send({ error: 'try_later' });
      const entry = attempts.get(key) ?? { count: 0, expires: now() + 900_000 };
      if (entry.count >= 5) return reply.header('retry-after', Math.ceil((entry.expires - now()) / 1000)).code(429).send({ error: 'try_later' });
      // Count before the async password check so parallel requests cannot bypass the limit.
      entry.count++;
      attempts.set(key, entry);
      const passwordOK = await verifyPassword(request.body?.password, passwordHash);
      if (!passwordOK || !equal(request.body?.username, username)) return reply.code(401).send({ error: 'invalid_credentials' });
      if (sessions.size >= 100) return reply.code(503).send({ error: 'try_later' });
      const id = token();
      const csrf = token();
      sessions.set(id, { csrf, expires: now() + 8 * 3_600_000 });
      attempts.delete(key);
      return reply.header('set-cookie', cookie(id, 8 * 3600)).send({ csrf });
    });
    admin.get('/api/session', async request => ({ csrf: request.adminSession.csrf }));
    admin.post('/api/logout', async (request, reply) => {
      sessions.delete(request.adminSession.id);
      return reply.header('set-cookie', cookie('', 0)).code(204).send();
    });
    admin.get('/api/companies', async () => {
      if (!config.active) throw configError(503, 'configuration_unavailable');
      return { companies: config.active.companies.map(({ instance, displayName, enabled }) => ({ instance, displayName, enabled })) };
    });
    admin.get('/api/metrics', async request => {
      const days = request.query.days ?? '7';
      if (!['7', '30'].includes(days)) throw configError(400, 'invalid_metrics_period');
      if (!config.active) throw configError(503, 'configuration_unavailable');
      const metrics = new Map(state.deliveryMetrics(now() - Number(days) * 86_400_000)
        .map(row => [row.instance, row]));
      const companies = config.active.companies.map(({ instance, displayName, enabled }) => {
        const { completed, failed, uncertain, lastSentAt } = metrics.get(instance)
          ?? { completed: 0, failed: 0, uncertain: 0, lastSentAt: null };
        return { instance, displayName, enabled, completed, failed, uncertain, lastSentAt };
      });
      return { companies };
    });
    const getCompany = instance => {
      if (!config.active) throw configError(503, 'configuration_unavailable');
      const company = config.active.companies.find(item => item.instance === instance);
      if (!company) throw configError(404, 'company_not_found');
      return company;
    };
    const evolutionKey = company => company.evolutionToken || evolutionApiKey;
    const evolutionAdminCall = async operation => {
      if (!evolution || !evolutionApiKey) throw configError(503, 'evolution_unavailable');
      try { return await operation(evolutionApiKey); }
      catch (error) {
        if (error.statusCode) throw error;
        throw configError(503, 'evolution_unavailable');
      }
    };
    const projectInstances = async key => {
      const instances = evolutionInstancesResponse(await evolution.instances(key));
      const linked = new Set(config.active?.companies.map(company => company.instance));
      return instances.filter(({ name, id }) => linked.has(name) || state.ownsEvolutionInstance(name, id));
    };
    const instanceAction = (name, operation) => evolutionAdminCall(async key => {
      const instance = (await projectInstances(key)).find(item => item.name === name);
      if (!instance) throw configError(404, 'evolution_instance_not_found');
      return operation(key, instance);
    });
    admin.get('/api/evolution/instances', async () => evolutionAdminCall(async key => ({
      instances: await projectInstances(key)
    })));
    admin.post('/api/evolution/webhooks/configure', async () => evolutionAdminCall(async key => {
      const instances = await projectInstances(key);
      const failures = [];
      let configured = 0;
      for (const instance of instances) {
        try {
          await evolution.setWebhook(instance.name, key, webhookSecret);
          configured++;
        } catch (error) {
          failures.push({ name: instance.name, error: error.statusCode ? 'webhook_configuration_failed' : 'evolution_unavailable' });
        }
      }
      return { total: instances.length, configured, failures };
    }));
    admin.post('/api/evolution/instances', async request => evolutionAdminCall(async key => {
      const instance = validateEvolutionCreate(request.body);
      if (!instance) throw configError(422, 'invalid_evolution_instance');
      const result = await evolution.createInstance(instance, key);
      const name = instance.instanceName;
      const [created] = evolutionInstancesResponse([result]);
      const id = created?.id || evolutionInstancesResponse(await evolution.instances(key)).find(item => item.name === name)?.id;
      if (!id) throw configError(503, 'evolution_unavailable');
      state.rememberEvolutionInstance(name, id);
      let webhookConfigured = true;
      try { await evolution.setWebhook(instance.instanceName, key, webhookSecret); }
      catch { webhookConfigured = false; }
      return { ...evolutionQrResponse(result), name: instance.instanceName, webhookConfigured };
    }));
    admin.post('/api/evolution/instances/:instance/connect', async request => instanceAction(request.params.instance, async key => {
      const result = await evolution.connect(request.params.instance, key);
      return evolutionQrResponse(result);
    }));
    admin.post('/api/evolution/instances/:instance/restart', async request => instanceAction(request.params.instance, async key => {
      await evolution.restart(request.params.instance, key);
      return { status: 'restarted' };
    }));
    admin.post('/api/evolution/instances/:instance/logout', async request => instanceAction(request.params.instance, async key => {
      await evolution.logout(request.params.instance, key);
      return { status: 'disconnected' };
    }));
    admin.delete('/api/evolution/instances/:instance', async request => instanceAction(request.params.instance, async (key, instance) => {
      await evolution.deleteInstance(request.params.instance, key);
      state.forgetEvolutionInstance(instance.name, instance.id);
      return { status: 'deleted' };
    }));
    const evolutionCall = async (instance, operation) => {
      const company = getCompany(instance);
      if (!evolution || !evolutionKey(company)) throw configError(503, 'evolution_unavailable');
      try { return await operation(company, evolutionKey(company)); }
      catch (error) {
        if (error.statusCode) throw error;
        throw configError(503, 'evolution_unavailable');
      }
    };
    admin.get('/api/companies/:instance/evolution/status', async request => evolutionCall(request.params.instance, async (company, key) => {
      const result = await evolution.connectionState(company.instance, key);
      return evolutionStateResponse(result);
    }));
    admin.post('/api/companies/:instance/evolution/connect', async request => evolutionCall(request.params.instance, async (company, key) => {
      const result = await evolution.connect(company.instance, key);
      return evolutionQrResponse(result);
    }));
    admin.get('/api/companies/:instance', async (request, reply) => {
      const company = getCompany(request.params.instance);
      const { welcomeText, closingText, prefilledText, agents } = company;
      const cooldownHours = company.cooldownHours ?? config.active.defaultCooldownHours;
      return reply.header('etag', `"${config.version}"`).send({ fields: { instance: company.instance, enabled: company.enabled, hasEvolutionToken: Boolean(company.evolutionToken), messageFormat: company.messageFormat ?? 'text', imageUrl: company.imageUrl ?? '', imageId: company.imageId ?? '', includePrefilledText: company.includePrefilledText ?? true, welcomeText, closingText, prefilledText, agents, cooldownHours } });
    });
    admin.post('/api/companies/:instance/image-upload', { bodyLimit: 7 * 1024 * 1024 }, async request => {
      getCompany(request.params.instance);
      if (!imageStore) throw configError(503, 'image_storage_unavailable');
      return imageStore.upload(request.body);
    });
    admin.get('/api/images/:imageId', async (request, reply) => {
      if (!imageStore) throw configError(503, 'image_storage_unavailable');
      return reply.type('image/jpeg').send(await imageStore.load(request.params.imageId));
    });
    const checkImage = async company => {
      if (company.imageId) {
        if (!imageStore) throw configError(503, 'image_storage_unavailable');
        await imageStore.load(company.imageId);
      }
    };
    admin.post('/api/companies/:instance/cooldown/reset', async request => {
      getCompany(request.params.instance);
      const body = request.body;
      if (!body || Object.keys(body).length !== 1 || typeof body.contact !== 'string' || !/^\d{8,15}$/.test(body.contact)) throw configError(422, 'invalid_contact');
      state.clearCooldown(request.params.instance, body.contact);
      return { status: 'released' };
    });
    admin.post('/api/companies/:instance/preview', async request => {
      const company = editedCompany(getCompany(request.params.instance), request.body);
      await checkImage(company);
      if (company.messageFormat === 'image') return { text: buildReply(company), format: 'image', content: { imageUrl: company.imageId ? `/admin/api/images/${company.imageId}` : company.imageUrl || '/admin/example-banner.jpg' } };
      return { text: buildReply(company), format: company.messageFormat ?? 'text', content: buildDelivery(company).body };
    });
    admin.put('/api/companies/:instance', async (request, reply) => {
      const expected = request.headers['if-match'];
      if (!expected) throw configError(428, 'version_required');
      await checkImage(editedCompany(getCompany(request.params.instance), request.body));
      const version = await config.update(request.params.instance, request.body, /^"([a-f0-9]{64})"$/.exec(expected)?.[1] ?? 'invalid');
      return reply.header('etag', `"${version}"`).send({ status: 'saved' });
    });
    admin.put('/api/companies/:instance/status', async (request, reply) => {
      const expected = request.headers['if-match'];
      if (!expected) throw configError(428, 'version_required');
      const body = request.body;
      if (!body || Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') throw configError(422, 'invalid_enabled_value');
      const version = await config.setEnabled(request.params.instance, body.enabled, /^"([a-f0-9]{64})"$/.exec(expected)?.[1] ?? 'invalid');
      return reply.header('etag', `"${version}"`).send({ status: 'saved', enabled: body.enabled });
    });
  }, { prefix: '/admin' });
}
