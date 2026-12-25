import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../lib/index.js';

const cheso = 'https://cheso.example';
const embed = 'https://preview.example';
const project = `${cheso}/agent/project_demo`;
const projectFilesUrl = `${cheso}/api/v1/project/files/tree?project_id=project_demo`;
const globalCheso = 'https://cheso.ai';

function startHost({ ask, overlays, credentials, attachmentStore, processPathFromHostPath, webUrl, listBundles, token = 'test-token' } = {}) {
  const tools = new Map();
  const routes = new Map();
  const inboxListeners = new Set();
  let executeHook;
  let webRequestHook;
  const webServer = webUrl && { getOrigin: () => new URL(webUrl).origin, register() {} };
  let site = 'configured';
  apply({
    credentials,
    fiber: { entry: { options: { id: 'cheso', name: 'dsh-cheso-design' } } },
    tools: { register: tool => tools.set(tool.name, tool) },
    on(event, hook) {
      if (event === 'tools/execute') executeHook = hook;
      if (event === 'agent/inbox/inserted') {
        inboxListeners.add(hook);
        return () => inboxListeners.delete(hook);
      }
    },
    get(service) {
      if (service === 'webServer') return webServer;
      if (service === 'webApp' && webUrl) return { getAdvertisedUrl: () => webUrl };
      if (service === 'profileContext' && overlays) return { overlays };
      if (service === 'userQuestions' && ask) return { ask };
      if (service === 'attachments') return attachmentStore;
      if (service === 'fs' && processPathFromHostPath) return { processPathFromHostPath };
      if (service === 'approval') return { request: () => assert.fail('Unexpected upload approval') };
      if (service === 'pluginManager' && listBundles) return { listBundles };
    },
    inject(services, register) {
      if (services.includes('webServer') && webServer) {
        register({ webServer, effect: setup => setup(), on: (event, hook) => {
          assert.equal(event, 'webserver/request');
          webRequestHook = hook;
        } });
      }
      if (services.includes('connection')) {
        register({ connection: { fetch: { register: route => routes.set(route.path, route) } } });
      }
    },
  }, {
    site: { get: () => site },
    baseUrl: cheso,
    embedBaseUrl: embed,
    token,
    timeoutSec: 10,
  });
  return {
    siteOptions: () => routes.get('/api/cheso/site-options').fetch(),
    explore: (kind, params = {}) => {
      const route = `/api/cheso/explore/${kind}`;
      return routes.get(route).fetch(new Request(`http://dsh.local${route}?${new URLSearchParams(params)}`));
    },
    selectSite: value => { site = value; },
    hasTool: name => tools.has(name),
    call: (name, args, exec = {}) => {
      exec.name ??= name;
      exec.signal ??= new AbortController().signal;
      return tools.get(name).execute(args, exec);
    },
    output: name => tools.get(name).output,
    executeHook: (exec, next) => executeHook(exec, next),
    notifyInbox: (agent, message) => {
      for (const listener of inboxListeners) listener({ agent, message });
    },
    inboxListenerCount: () => inboxListeners.size,
    questionPreviews: callId => routes.get('/api/cheso/question-previews').fetch(
      new Request(`http://dsh.local/api/cheso/question-previews?${new URLSearchParams({ call_id: callId })}`),
    ),
    loginStatus: (siteUrl, action = 'check', entry) => routes.get('/api/cheso/login').fetch(new Request('http://dsh.local/api/cheso/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, site: siteUrl, entry }),
    })),
    async dispatchWebRequest(request) {
      let result;
      await webRequestHook(request, { writeHead(status, headers) {
        result = new Response(null, { status, headers });
        return { end() {} };
      } }, async () => { result = new Response('forbidden', { status: 403 }); });
      return result;
    },
    preview: params => routes.get('/api/cheso/preview').fetch(
      new Request(`http://dsh.local/api/cheso/preview?${new URLSearchParams(params)}`),
    ),
  };
}

test('Explore only fetches public community works and omits Cheso credentials', async t => {
  const host = startHost();
  const work = {
    compilation_id: 'compilation_demo', name: 'Demo', type: 'file', content_type: 'vimg',
    author: { username: 'Hank', avatar: 'avatar-beanie-red', user_id: 'user_demo' },
    tags: [{ tag_code: 'ads_campaigns', tag_label: '广告营销', tag_group: 'usage' }],
    refs: [{ download_url: 'https://example.test/file' }],
  };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.has('authorization'), false);
    assert.equal(options.headers.has('cookie'), false);
    assert.equal(options.headers.get('x-client-locale'), 'zh-CN');
    assert.equal(options.redirect, 'error');
    if (url.pathname.endsWith('/compilation_demo')) return Response.json({ code: 0, data: work });
    if (url.pathname.endsWith('/compilation-tags')) return Response.json({ code: 0, data: { tags: null } });
    return Response.json({
      code: 0,
      data: { compilations: [work], page_info: { page_current: 2, page_size: 24, total: 27 } },
    });
  });
  const locale = 'zh-CN';
  const response = await host.explore('list', {
    page: 2, locale, sort: 'most_favorite', keyword: ' 报告 ', tag: 'reporting_proposals',
    scope: 'mine', source: 'official', site: cheso,
  });
  assert.equal(response.status, 200);
  const feed = await response.json();
  assert.equal(feed.site, cheso);
  assert.equal(feed.compilations[0].content_type, 'vimg');
  assert.deepEqual(feed.compilations[0].author, { username: 'Hank', avatar: 'avatar-beanie-red' });
  assert.deepEqual(feed.compilations[0].tags, [{ tag_label: '广告营销' }]);
  const list = upstream.mock.calls[0].arguments[0];
  assert.equal(list.origin, cheso);
  assert.equal(list.pathname, '/api/v1/compilations');
  assert.deepEqual(Object.fromEntries(list.searchParams), {
    page: '2', page_size: '24', scope: 'all', source: 'community', sort_by: 'most_favorite',
    keyword: '报告', tag_codes: 'reporting_proposals',
  });
  const detail = await host.explore('detail', { id: work.compilation_id, locale, site: cheso });
  assert.deepEqual(await detail.json(), feed.compilations[0]);
  const tags = await host.explore('tags', { locale, site: cheso });
  assert.deepEqual(await tags.json(), { tags: [] });
  assert.equal((await host.explore('detail', { id: '../private', locale })).status, 400);
  host.selectSite('global');
  assert.equal((await host.explore('list', { page: 2, locale, site: cheso })).status, 409);
  assert.equal(upstream.mock.callCount(), 3);
  assert.equal((await host.explore('list', { page: 2, locale })).status, 200);
  assert.equal(upstream.mock.calls[3].arguments[0].origin, globalCheso);
});

test('Explore uses public video URLs and pins supported file previews to the published version', async t => {
  const host = startHost();
  const id = 'compilation_demo';
  const videoUrl = 'https://cdn.example/published-video.mp4?signature=demo';
  const files = [
    ['vmotion', 'animation.vmotion', 3],
    ['html', 'index.html', 1],
    ['vimg', 'poster.VIMG', 34],
    ['vppt', 'presentation.vppt', 61],
    ['png', 'image.png', 3],
    ['pdf', 'report.pdf', 1],
  ];
  let ref = { type: 'file', name: 'movie.mp4', download_url: videoUrl };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url instanceof URL) {
      assert.equal(url.href, `${cheso}/api/v1/compilations/${id}`);
      assert.equal(options.headers.has('x-cheso-token'), false);
      return Response.json({ code: 0, data: { compilation_id: id, name: 'Demo', type: 'file', refs: [ref] } });
    }
    assert.equal(url, `${cheso}/api/v1/files/download_url`);
    assert.equal(options.headers['X-Cheso-Compilation-Id'], id);
    assert.deepEqual(JSON.parse(options.body), { file_id: ref.file_id, version: ref.file_version, for_preview: true });
    return Response.json({ code: 0, data: { preview_session: 'preview-grant', version: ref.file_version } });
  });
  assert.deepEqual((await (await host.explore('detail', { id })).json()).preview, { kind: 'video', url: videoUrl });
  assert.equal((await host.preview({ compilation_id: id, site: cheso })).status, 404);
  for (const [format, name, version] of files) {
    ref = { type: 'file', name, file_id: `file_${format}`, file_version: version };
    const detail = await (await host.explore('detail', { id })).json();
    assert.deepEqual(detail.preview, { kind: 'embed', format, file_id: ref.file_id, version });
    const response = await host.preview({ compilation_id: id, site: cheso, file_id: 'file_other', version: 99 });
    assert.equal(response.status, 200);
    const grant = await response.json();
    assert.equal(grant.version, version);
    assert.equal(grant.embed_url, `${embed}/embed/preview`);
  }
  ref = { type: 'file', name: 'archive.zip', file_id: 'file_archive', file_version: 1 };
  assert.equal((await host.preview({ compilation_id: id, site: cheso })).status, 404);
  assert.equal(upstream.mock.callCount(), 3 + files.length * 3);
});

test('Explore sends Vedas content categories upstream before paginating', async t => {
  const host = startHost();
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 0,
    data: { compilations: [], page_info: { page_current: 2, page_size: 24, total: 0 } },
  }));
  const categories = {
    slide: 'ppt,vppt',
    image: 'image,vimg',
    video: 'video,vmotion',
    project: 'project',
    other: 'other,audio,excel,csv,vboard,code,html,word,pdf,markdown,text',
  };
  for (const [category, expected] of Object.entries(categories)) {
    const result = await host.explore('list', {
      category, tag: 'ads_campaigns', keyword: '季度报告', sort: 'most_favorite', page: 2,
    });
    assert.equal(result.status, 200);
    const [url] = upstream.mock.calls.at(-1).arguments;
    assert.equal(url.searchParams.get('content_type'), expected);
    assert.equal(url.searchParams.get('page'), '2');
    assert.equal(url.searchParams.get('keyword'), '季度报告');
    assert.equal(url.searchParams.get('sort_by'), 'most_favorite');
    assert.equal(url.searchParams.has('tag_codes'), false);
  }
  assert.equal((await host.explore('list', { category: 'toString' })).status, 400);
  assert.equal(upstream.mock.callCount(), Object.keys(categories).length);
});

test('startup configuration disables switching only when it owns the Cheso config', async () => {
  const cases = [
    { overlays: undefined, locked: false },
    { overlays: [{ id: 'cheso', disabled: false }, { id: 'another', config: {} }], locked: false },
    { overlays: [{ id: 'cheso', name: 'another-plugin', config: {} }], locked: false },
    { overlays: [{ id: 'cheso', config: { baseUrl: cheso } }], locked: true },
    { overlays: [{ id: 'cheso', name: 'dsh-cheso-design', config: {} }], locked: true },
    { overlays: [{ insert: [{ id: 'group', group: true, config: [{ id: 'cheso' }] }] }], locked: true },
  ];
  for (const { overlays, locked } of cases) {
    const response = await startHost({ overlays }).siteOptions();
    assert.equal(response.status, 200);
    const options = await response.json();
    assert.equal(options.lockedByStartupConfig, locked, JSON.stringify(overlays));
    assert.equal(options.configuredHost, 'cheso.example');
  }
});

function mockCheso(t, responses) {
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = `${options.method} ${url}`;
    assert.ok(Object.hasOwn(responses, key), `Unexpected Cheso request: ${key}`);
    const fixture = responses[key];
    const response = typeof fixture === 'function' ? await fixture(options) : fixture;
    return response instanceof Response ? response : Response.json({ code: 0, data: response });
  }).mock;
}

test('an account showing zero credits can submit a task directly to Cheso', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/whoami`]: { user: { username: 'member' } },
    [`GET ${cheso}/api/v1/billing/credits`]: { grants: [{ amount_available: 0 }] },
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_demo' },
  });
  assert.equal((await host.call('cheso_whoami', {})).credits, 0);
  const beforeCreate = requests.calls.length;
  const created = await host.call('cheso_create', { prompt: 'Draw the sky' });
  assert.equal(created.task_id, 'plan_demo');
  assert.deepEqual(requests.calls.slice(beforeCreate).map(call => call.arguments[0]), [`${cheso}/api/v1/plans/create`]);
});

test('chat remix sends the published file reference to plan creation on the work’s configured site', async t => {
  const host = startHost();
  host.selectSite('global');
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url instanceof URL) {
      assert.equal(url.href, `${cheso}/api/v1/compilations/compilation_demo`);
      assert.equal(options.headers.has('x-cheso-token'), false);
      return Response.json({ code: 0, data: {
        compilation_id: 'compilation_demo', name: 'Demo', type: 'file_collection',
        refs: [
          { type: 'file', file_id: 'file_first', compilation_ref_id: '400', file_version: 3 },
          { type: 'file', file_id: 'file_first', compilation_ref_id: '401', file_version: 7 },
        ],
      } });
    }
    assert.equal(url, `${cheso}/api/v1/plans/create`);
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.prompt, '做一页咖啡菜单');
    assert.equal(body.project_id, undefined);
    assert.equal(body.contexts.length, 1);
    assert.match(body.contexts[0].id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(body.contexts[0].meta, {
      compilation_id: 'compilation_demo',
      compilation_ref_id: '400',
      ref_file_id: 'file_first',
    });
    assert.equal(body.contexts[0].category, 'attachment');
    assert.equal(body.contexts[0].file_id, undefined);
    return Response.json({ code: 0, data: { plan_id: 'plan_remix' } });
  });
  const args = { prompt: '做一页咖啡菜单', remix_url: `${cheso}/explore/compilation_demo` };
  const created = await host.call('cheso_create', args);
  assert.equal(created.task_id, 'plan_remix');
  assert.equal(created.base_url, cheso);
  await assert.rejects(host.call('cheso_create', { ...args, remix_url: 'https://example.test/explore/compilation_demo' }), /站点/);
  await assert.rejects(host.call('cheso_create', { ...args, project_id: 'project_existing' }), /新建任务/);
  assert.equal(upstream.mock.callCount(), 2);
});

test('chat project remix copies the published project once and retries creation in its copy after login', async t => {
  let accessToken = 'first-authorization';
  const readGrant = () => accessToken ? {
    kind: 'grant', payload: { authorization: { accessToken, expiresAt: Date.now() + 3600_000 } },
  } : undefined;
  const credentials = {
    readRecord: async () => readGrant(),
    modifyRecord: async (_key, update) => await update(readGrant()) ?? readGrant(),
  };
  const host = startHost({ credentials, token: '' });
  const agent = { session: {} };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url instanceof URL) {
      assert.equal(url.href, `${cheso}/api/v1/compilations/compilation_project`);
      assert.equal(options.headers.has('x-cheso-token'), false);
      return Response.json({ code: 0, data: {
        compilation_id: 'compilation_project', name: 'Demo', type: 'project',
        refs: [{ type: 'project', project_id: 'project_source' }],
      } });
    }
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['x-cheso-token'], accessToken);
    if (url === `${cheso}/api/v1/projects/project_source/fork`) {
      assert.equal(options.headers['X-Cheso-Compilation-Id'], 'compilation_project');
      assert.deepEqual(JSON.parse(options.body), {});
      return Response.json({ code: 0, data: { project_id: 'project_copy', forked_from: 'project_source' } });
    }
    assert.equal(url, `${cheso}/api/v1/plans/create`);
    assert.equal(options.headers['X-Cheso-Compilation-Id'], undefined);
    assert.deepEqual(JSON.parse(options.body), { project_id: 'project_copy', prompt: '换成蓝色主题' });
    if (accessToken === 'first-authorization') {
      accessToken = undefined;
      return new Response(null, { status: 401 });
    }
    return Response.json({ code: 0, data: { plan_id: 'plan_remix' } });
  });
  const blocked = await host.call('cheso_create', {
    prompt: '请用 Cheso 参考探索作品「示例」做同款。 我的需求：换成蓝色主题',
    remix_url: `${cheso}/explore/compilation_project`,
  }, { agent });
  assert.equal(blocked.status, 'login_required');
  assert.equal(blocked.project_id, 'project_copy');
  assert.equal(blocked.project_url, `${cheso}/agent/project_copy`);
  assert.equal(typeof blocked.retry_call_id, 'string');
  assert.equal(upstream.mock.callCount(), 3);
  accessToken = 'renewed-authorization';
  host.selectSite('global');
  const result = await host.call('cheso_create', { retry_call_id: blocked.retry_call_id }, { agent });
  assert.equal(result.task_id, 'plan_remix');
  assert.equal(result.project_id, 'project_copy');
  assert.equal(upstream.mock.callCount(), 4);
});

test('a project remix draft without changes forks only and subsequent edits use the copy', async t => {
  const host = startHost();
  const url = `${cheso}/explore/compilation_project`;
  const draft = `请用 Cheso 参考探索作品「示例」做同款。\n${url}\n\n我的需求：`;
  const agent = { session: { deriveMessages: () => [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: draft }] },
  ] } };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url instanceof URL) return Response.json({ code: 0, data: {
      compilation_id: 'compilation_project', name: 'Demo', type: 'project',
      refs: [{ type: 'project', project_id: 'project_source' }],
    } });
    if (url === `${cheso}/api/v1/projects/project_source/fork`) {
      return Response.json({ code: 0, data: { project_id: 'project_copy' } });
    }
    assert.equal(url, `${cheso}/api/v1/plans/create`);
    assert.deepEqual(JSON.parse(options.body), { project_id: 'project_copy', prompt: '标题改成你好世界' });
    return Response.json({ code: 0, data: { plan_id: 'plan_edit' } });
  });
  const copied = await host.call('cheso_create', {
    remix_url: url, prompt: '参考原作品生成一份新 PPT',
  }, { agent });
  assert.equal(copied.status, 'project_forked');
  assert.equal(copied.project_id, 'project_copy');
  assert.equal(copied.project_url, `${cheso}/agent/project_copy`);
  assert.equal(copied.task_id, undefined);
  assert.equal(upstream.mock.callCount(), 2);
  assert.match(host.output('cheso_create').render({}, copied)[0].text, /等待用户说明要修改的内容/);
  const editing = await host.call('cheso_create', {
    project_id: copied.project_id, task_site: copied.base_url, prompt: '标题改成你好世界',
  }, { agent });
  assert.equal(editing.task_id, 'plan_edit');
  assert.equal(upstream.mock.callCount(), 3);
  const withoutPrompt = await host.call('cheso_create', { remix_url: url });
  assert.equal(withoutPrompt.status, 'project_forked');
  assert.equal(upstream.mock.callCount(), 5);
});

test('chat project remix offers the Cheso page when the token scope denies copying', async t => {
  const host = startHost();
  const upstream = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url instanceof URL) return Response.json({ code: 0, data: {
      compilation_id: 'compilation_project', name: 'Demo', type: 'project',
      refs: [{ type: 'project', project_id: 'project_source' }],
    } });
    assert.equal(url, `${cheso}/api/v1/projects/project_source/fork`);
    return Response.json({ code: 2410 }, { status: 403 });
  });
  const url = `${cheso}/explore/compilation_project`;
  await assert.rejects(host.call('cheso_create', { prompt: '做同款', remix_url: url }), error => {
    assert.ok(error.message.includes(url + '/remix'));
    return true;
  });
  assert.equal(upstream.mock.callCount(), 2);
});

test('creation errors return an upgrade link for the current site without resubmitting', async t => {
  const host = startHost();
  const responses = [
    Response.json({}, { status: 402 }),
    Response.json({ code: 1722 }),
    Response.json({ code: 2703 }, { status: 429 }),
    Response.json({ code: 2617 }, { status: 429 }),
  ];
  const requests = mockCheso(t, { [`POST ${cheso}/api/v1/plans/create`]: () => responses.shift() });
  const args = { prompt: '导出 PPTX', project_id: 'project_demo' };
  for (const reason of ['insufficient_credits', 'insufficient_credits', 'conversion_quota']) {
    const result = await host.call('cheso_create', args);
    assert.equal(result.upgrade_reason, reason);
    assert.equal(result.upgrade_url, `${cheso}/agent/subscribe`);
    assert.equal(result.project_url, project);
    const summary = host.output('cheso_create').render(args, result)[0].text.split('[cheso-card]')[0];
    assert.ok(summary.includes(`[升级 Cheso 套餐](${result.upgrade_url})`));
    assert.ok(summary.includes(reason === 'conversion_quota' ? '免费版每天可转换 1 次' : '积分不足'));
  }
  await assert.rejects(host.call('cheso_create', args), /2617/);
  assert.equal(requests.calls.length, 4);
});

test('free-form answers leave the upgrade decision to the model even on completed tasks', async t => {
  const host = startHost();
  const answer = '文件转换每人只有 1 次额度，已经用掉了。约 21 小时后恢复。';
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_demo', project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: { status: 'completed', result: { text: answer } },
  });
  await host.call('cheso_create', { prompt: '转换为 PPTX' });
  host.selectSite('global');
  const result = await host.call('cheso_wait', { task_id: 'plan_demo' });
  assert.equal(result.status, 'completed');
  assert.equal(result.upgrade_reason, undefined);
  assert.equal(result.upgrade_url, undefined);
  const summary = host.output('cheso_wait').render({}, result)[0].text;
  assert.ok(summary.includes(answer));
  assert.match(summary, /cheso_show_upgrade/);

  const args = { task_id: result.task_id, reason: 'conversion_quota' };
  const card = await host.call('cheso_show_upgrade', args);
  assert.equal(card.upgrade_reason, args.reason);
  assert.equal(card.upgrade_url, `${cheso}/agent/subscribe`);
  assert.equal(card.project_url, project);
  const text = host.output('cheso_show_upgrade').render(args, card)[0].text;
  assert.ok(text.includes('与积分余额分开计算'));
  assert.ok(text.includes(`[升级 Cheso 套餐](${card.upgrade_url})`));
  await assert.rejects(host.call('cheso_show_upgrade', { ...args, reason: 'unknown' }), /reason.*one of/);
  await assert.rejects(host.call('cheso_show_upgrade', { ...args, task_site: globalCheso }), /站点与原任务不一致/);
  assert.equal(requests.calls.length, 2);
});

test('only structured codes trigger an automatic upgrade while waiting', async t => {
  const host = startHost();
  const cases = [
    [{ status: 'failed', reason: 'insufficient_credits' }, 'insufficient_credits'],
    [{ status: 'conversion_quota' }, 'conversion_quota'],
    [{ status: 'failed', reason: 'LLM error: insufficient_credits (HTTP 402)' }, undefined],
    [{ status: 'failed', result: { text: '当前账户积分不足。' } }, undefined],
    [{ status: 'completed', result: { text: '文件转换额度已用完' } }, undefined],
    [{ status: 'failed', reason: 'File conversion quota exhausted' }, undefined],
    [Response.json({ code: 2703 }, { status: 429 }), 'conversion_quota'],
  ];
  const results = cases.map(([response]) => response);
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => results.shift(),
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  for (const [, reason] of cases) {
    const result = await host.call('cheso_wait', { task_id: 'plan_demo' });
    assert.equal(result.upgrade_reason, reason);
    assert.equal(result.upgrade_url, reason && `${cheso}/agent/subscribe`);
  }
  assert.equal(requests.calls.filter(call => call.arguments[0].endsWith('/result')).length, cases.length);
});

test('show_upgrade recovers the project from history and does not show a second card for the same task', async t => {
  const host = startHost();
  host.selectSite('global');
  const requests = mockCheso(t, {});
  const messages = [];
  function addResult(name, value) {
    const id = 'call_' + name;
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', name, id }] },
      { role: 'tool', source: { callId: id }, content: host.output(name).render({}, value) });
  }
  const agent = { session: { deriveMessages: () => [...messages] } };
  const args = { task_id: 'plan_demo', reason: 'insufficient_credits' };
  addResult('cheso_wait', { task_id: args.task_id, project_id: 'project_demo', base_url: cheso, status: 'failed' });
  const card = await host.call('cheso_show_upgrade', args, { agent });
  assert.equal(card.project_url, project);
  assert.equal(card.upgrade_url, `${cheso}/agent/subscribe`);
  assert.equal(card.upgrade_reason, args.reason);
  addResult('cheso_show_upgrade', card);
  const repeated = await host.call('cheso_show_upgrade', { ...args, task_site: cheso }, { agent });
  assert.equal(repeated.status, 'already_shown');
  assert.doesNotMatch(host.output('cheso_show_upgrade').render(args, repeated)[0].text, /\[cheso-card\]/);
  assert.equal(requests.calls.length, 0);
});

test('cheso_create rejects names, relative paths and attachment IDs before upload or creation', async t => {
  const attachment = { name: 'report.pdf', attachmentId: 'sha256:' + 'a'.repeat(64) };
  const agent = { session: { deriveMessages: () => [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment }],
  }] } };
  const host = startHost({ attachmentStore: { fileHostPath: () => join(tmpdir(), attachment.name) } });
  const requests = mockCheso(t, {});
  for (const path of [attachment.name, './report.pdf', '../report.pdf', attachment.attachmentId, '']) {
    await assert.rejects(host.call('cheso_create', { prompt: 'Use this', files: [path] }, { agent }), /绝对路径/);
  }
  assert.equal(requests.calls.length, 0);
});

test('a later turn can use a selected PDF and an extensionless image by DSH path without local approval', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-history-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pdf = join(directory, 'stored-pdf');
  const image = join(directory, 'stored-image');
  const visibleImage = join(directory, 'mounted-image');
  const digest = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
  await writeFile(pdf, 'selected PDF');
  await writeFile(image, 'normalized image');
  const user = (...content) => ({ role: 'user', source: { kind: 'user' }, content });
  const messages = [
    user({ type: 'file', attachment: { name: 'expired.pdf' } }),
    user({ type: 'file', attachment: { attachmentId: digest('selected PDF'), name: 'report.pdf' } }),
    user({ type: 'image', attachment: { attachmentId: digest('normalized image'), mediaType: 'image/png', name: 'cover.png' } }),
    user({ type: 'file', attachment: { attachmentId: digest('another PDF'), name: 'report.pdf' } }),
    user({ type: 'text', text: 'Use the first PDF and the cover' }),
  ];
  const agent = { session: { deriveMessages: () => messages } };
  const host = startHost({
    attachmentStore: {
      fileHostPath: ref => {
        if (!ref.attachmentId) throw new Error('Invalid reference');
        return ref.attachmentId === digest('selected PDF') ? pdf : join(directory, 'unused');
      },
      imageHostPath: () => image,
    },
    processPathFromHostPath: path => path === image ? visibleImage : path,
  });
  const uploads = [];
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: ({ body }) => {
      const { name, mime_type } = JSON.parse(body);
      uploads.push([name, mime_type]);
      return { file_id: 'file_' + uploads.length, instant: true };
    },
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body).contexts, [
        { file_id: 'file_1', category: 'attachment' }, { file_id: 'file_2', category: 'attachment' },
      ]);
      return { plan_id: 'plan_demo' };
    },
  });
  // Repeated paths and the host alias of the same image must preserve first-use order.
  const args = { prompt: 'Use the first PDF and the cover', files: [visibleImage, pdf, image, pdf, visibleImage] };
  assert.equal((await host.call('cheso_create', args, { agent })).task_id, 'plan_demo');
  assert.deepEqual(uploads, [['cover.png', 'image/png'], ['report.pdf', 'application/pdf']]);
});

test('DSH image upload names follow the normalized media type and keep matching extensions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-image-names-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cases = [
    ['cover.v2.png', 'image/jpeg', 'cover.v2.jpg'],
    ['photo.JPEG', 'image/jpeg', 'photo.JPEG'],
    ['logo.jpg', 'image/png', 'logo.png'],
    ['poster', 'image/webp', 'poster.webp'],
    [undefined, 'image/gif', 'image.gif'],
  ];
  const files = cases.map((_, i) => join(directory, String(i)));
  const content = [];
  for (const [i, [name, mediaType]] of cases.entries()) {
    const data = 'image-' + i;
    await writeFile(files[i], data);
    const attachmentId = 'sha256:' + createHash('sha256').update(data).digest('hex');
    content.push({ type: 'image', attachment: { name, mediaType, attachmentId } });
  }
  const agent = { session: { deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content }] } };
  const host = startHost({ attachmentStore: {
    imageHostPath: ref => files[content.findIndex(block => block.attachment === ref)],
  } });
  const uploads = [];
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: ({ body }) => {
      const { name, mime_type, file_path } = JSON.parse(body);
      uploads.push([name, mime_type, file_path]);
      return { file_id: 'file_' + uploads.length, instant: true };
    },
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_demo' },
  });
  await host.call('cheso_create', { prompt: 'Use the images', files, project_id: 'project_demo' }, { agent });
  assert.deepEqual(uploads, cases.map(([, mime, name]) => [name, mime, `attachments/${name}`]));
});

test('local @ references and DSH attachments upload together without an approval dialog', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-mixed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pdf = join(directory, 'reference book.pdf');
  const doc = join(directory, 'notes.txt');
  const image = join(directory, 'image-object');
  await Promise.all([writeFile(pdf, 'book'), writeFile(doc, 'notes'), writeFile(image, 'image')]);
  const attachmentId = 'sha256:' + createHash('sha256').update('image').digest('hex');
  const agent = { session: { deriveMessages: () => [
    { role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text: `@"${pdf}" @${doc}` },
      { type: 'image', attachment: { attachmentId, mediaType: 'image/jpeg', name: 'cover.png' } },
    ] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Use these three files' }] },
  ] } };
  const host = startHost({ attachmentStore: { imageHostPath: () => image } });
  const names = [];
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: ({ body }) => {
      names.push(JSON.parse(body).name);
      return { file_id: 'file_' + names.length, instant: true };
    },
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body).contexts.map(c => c.file_id), ['file_1', 'file_2', 'file_3']);
      return { plan_id: 'plan_demo' };
    },
  });
  const args = { prompt: 'Use these three files', files: [pdf, image, doc, pdf] };
  assert.equal((await host.call('cheso_create', args, { agent })).task_id, 'plan_demo');
  assert.deepEqual(names, ['reference book.pdf', 'cover.jpg', 'notes.txt']);
});

test('a user attachment uploads the verified host copy with the original filename', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-attachment-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'stored-object');
  const contents = 'reference material';
  await writeFile(file, contents);
  const attachmentId = 'sha256:' + createHash('sha256').update(contents).digest('hex');
  const agent = { session: { deriveMessages: () => [{
    role: 'user', source: { kind: 'user' },
    content: [{ type: 'file', attachment: { attachmentId, name: 'reference.txt', bytes: Buffer.byteLength(contents) } }],
  }] } };
  const host = startHost({ attachmentStore: {
    fileHostPath: ref => {
      assert.equal(ref.attachmentId, attachmentId);
      return file;
    },
  } });
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: async ({ body }) => {
      assert.equal(JSON.parse(body).name, 'reference.txt');
      // The uploaded bytes come from the private snapshot.
      await writeFile(file, 'later modification');
      return { file_id: 'file_reference', version: 1, upload_url: `${cheso}/storage` };
    },
    [`PUT ${cheso}/storage`]: async ({ body }) => {
      assert.equal(await body.text(), contents);
      return new Response(null, { status: 204 });
    },
    [`POST ${cheso}/api/v1/files/confirm`]: {},
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body).contexts, [{ file_id: 'file_reference', category: 'attachment' }]);
      return { plan_id: 'plan_demo' };
    },
  });
  assert.equal((await host.call('cheso_create', { prompt: 'Use the reference', files: [file] }, { agent })).task_id, 'plan_demo');
});

test('invalid batch members and path replacement abort before any attachment is uploaded', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-preflight-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = join(directory, 'first.txt');
  const second = join(directory, 'second.txt');
  await writeFile(first, 'first');
  await writeFile(second, 'second');
  const agent = { session: { deriveMessages: () => [] } };
  const host = startHost();
  const open = fs.open;
  const target = await realpath(second);
  t.mock.method(fs, 'open', async (filename, ...args) => {
    if (filename === target) {
      await rm(second);
      await symlink(first, second);
    }
    return open(filename, ...args);
  });
  const requests = mockCheso(t, {});
  const args = { prompt: 'Use the references', project_id: 'project_demo' };
  await assert.rejects(host.call('cheso_create', { ...args, files: [first, join(directory, 'missing.txt')] }, { agent }), /missing.txt/);
  await assert.rejects(host.call('cheso_create', { ...args, files: [first, directory] }, { agent }), /普通文件/);
  await assert.rejects(host.call('cheso_create', { ...args, files: [first, second] }, { agent }), /second.txt/);
  assert.equal(requests.calls.length, 0);
});

test('preflight detects file replacement or edits before the snapshot is opened', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-identity-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const selected = join(directory, 'reference.txt');
  const replacement = join(directory, 'replacement.txt');
  const timestamp = new Date('2000-01-01T00:00:00Z');
  await writeFile(replacement, 'changed');
  await utimes(replacement, timestamp, timestamp);
  const requests = mockCheso(t, {});
  const agent = { session: { deriveMessages: () => [] } };
  const mutations = [
    () => rename(replacement, selected),
    async () => {
      await writeFile(selected, 'changed');
      await utimes(selected, timestamp, timestamp);
    },
  ];
  const host = startHost();
  const open = fs.open;
  for (const mutate of mutations) {
    await writeFile(selected, 'initial');
    await utimes(selected, timestamp, timestamp);
    t.mock.method(fs, 'open', async (...args) => {
      await mutate();
      return open(...args);
    }, { times: 1 });
    await assert.rejects(
      host.call('cheso_create', { prompt: 'Read the reference', files: [selected] }, { agent }),
      /准备上传期间已变化/,
    );
  }
  assert.equal(requests.calls.length, 0);
});

test('a local file uploads once without asking for approval', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-local-file-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'reference.txt');
  await writeFile(file, 'local contents');
  const host = startHost();
  const agent = { session: { deriveMessages: () => [] } };
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: { file_id: 'file_reference', version: 1, upload_url: `${cheso}/storage` },
    [`PUT ${cheso}/storage`]: async ({ body }) => {
      assert.equal(await body.text(), 'local contents');
      return new Response(null, { status: 204 });
    },
    [`POST ${cheso}/api/v1/files/confirm`]: {},
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_demo' },
  });
  const result = await host.call('cheso_create', { prompt: 'Use the reference', files: [file, file] }, { agent });
  assert.equal(result.task_id, 'plan_demo');
  assert.equal(requests.calls.filter(call => call.arguments[1].method === 'PUT').length, 1);
  assert.equal(JSON.parse(requests.calls.at(-1).arguments[1].body).contexts.length, 1);
});

test('task routing recovers the original site from a saved tool result after restart', async t => {
  const original = startHost();
  mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_original', project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_original/result`]: { status: 'completed', result: { files: [{ file_id: 'file_demo' }] } },
    [`GET ${cheso}/api/v1/plans/plan_original`]: { project_id: 'project_demo', session_id: 'session_demo' },
  });
  const args = { prompt: 'Make a deck' };
  const created = await original.call('cheso_create', args);
  await original.call('cheso_wait', { task_id: created.task_id });
  const content = original.output('cheso_create').render(args, created);
  const agent = { session: { deriveMessages: () => [
    { role: 'assistant', content: [{ type: 'tool-call', name: 'cheso_create', id: 'call_original' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_original' }, content },
  ] } };
  const restarted = startHost();
  original.selectSite('global');
  restarted.selectSite('global');
  await assert.rejects(original.call('cheso_create', {
    prompt: 'Add a cover', follow_up_task_id: 'plan_original', task_site: globalCheso,
  }), /站点与原任务不一致/);
  for (const [host, exec] of [[original, {}], [restarted, { agent }]]) {
    const result = await host.call('cheso_create', { prompt: 'Add a cover', follow_up_task_id: 'plan_original' }, exec);
    assert.equal(result.base_url, cheso);
    assert.equal(result.project_url, project);
  }
});

test('task routing isolates the same ID across sites and uses the matching conversation history', async t => {
  const credentials = { readRecord: async () => ({
    kind: 'grant', payload: { authorization: { accessToken: 'global-fixture', expiresAt: Date.now() + 3600_000 } },
  }) };
  const host = startHost({ credentials });
  const taskId = 'plan_shared';
  const responses = {};
  for (const [site, label] of [[cheso, 'alpha'], [globalCheso, 'beta']]) {
    responses[`POST ${site}/api/v1/plans/create`] = { plan_id: taskId, project_id: `project_${label}` };
    responses[`GET ${site}/api/v1/plans/${taskId}/result`] = {
      status: 'completed', result: { files: [{ file_id: 'file_demo', name: `${label}.txt` }] },
    };
  }
  responses[`GET ${globalCheso}/api/v1/plans/${taskId}`] = { project_id: 'project_beta' };
  mockCheso(t, responses);
  const args = { prompt: 'Make a deck' };
  const alpha = await host.call('cheso_create', args);
  host.selectSite('global');
  const beta = await host.call('cheso_create', args);
  const history = (payload, callId) => [
    { role: 'assistant', content: [{ type: 'tool-call', name: 'cheso_create', id: callId }] },
    { role: 'tool', source: { kind: 'tool', callId }, content: host.output('cheso_create').render(args, payload) },
  ];
  const alphaHistory = history({ ...alpha, base_url: undefined }, 'call_alpha');
  const betaHistory = history({ ...beta, project_id: undefined, project_url: undefined }, 'call_beta');
  const alphaAgent = { session: { deriveMessages: () => [...alphaHistory] } };
  const bothAgent = { session: { deriveMessages: () => [...alphaHistory, ...betaHistory] } };
  const original = await host.call('cheso_wait', { task_id: taskId }, { agent: alphaAgent });
  assert.equal(original.base_url, cheso);
  assert.equal(original.artifacts[0].name, 'alpha.txt');
  await assert.rejects(host.call('cheso_wait', { task_id: taskId }), /多个 Cheso 站点/);

  const restarted = startHost({ credentials });
  await assert.rejects(restarted.call('cheso_wait', { task_id: taskId }, { agent: bothAgent }), /多个 Cheso 站点/);
  for (const instance of [host, restarted]) {
    for (const [site, label] of [[cheso, 'alpha'], [globalCheso, 'beta']]) {
      const result = await instance.call('cheso_wait', { task_id: taskId, task_site: site }, { agent: bothAgent });
      assert.equal(result.base_url, site);
      assert.equal(result.project_id, `project_${label}`);
      assert.equal(result.artifacts[0].name, `${label}.txt`);
    }
  }
});

test('text-only tasks do not include old project artifacts with an empty or omitted file list', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_empty/result`]: { status: 'completed', result: { text: 'Ready', files: [] } },
    [`GET ${cheso}/api/v1/plans/plan_legacy/result`]: { status: 'completed', result: { text: 'Ready' } },
    [`GET ${cheso}/api/v1/plans/plan_empty`]: { project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_legacy`]: { project_id: 'project_demo' },
    [`GET ${projectFilesUrl}`]: { tree: [{
      type: 'file', name: 'previous.vppt', file_id: 'file_previous', file: { category: 'result' },
    }] },
  });
  for (const taskId of ['plan_empty', 'plan_legacy']) {
    const result = await host.call('cheso_wait', { task_id: taskId });
    assert.equal(result.status, 'completed');
    assert.equal(result.answer, 'Ready');
    assert.equal(result.project_url, project);
    assert.deepEqual(result.artifacts, []);
  }
  assert.ok(requests.calls.every(call => call.arguments[0] !== projectFilesUrl));
  const listing = await host.call('cheso_project_files', { project: 'project_demo', show_card: true });
  assert.deepEqual(listing.artifacts.map(file => file.file_id), ['file_previous']);
});

test('the task stays completed when project metadata is unavailable', async t => {
  const host = startHost();
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: { status: 'completed', result: { text: 'Ready' } },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: Response.json({}, { status: 503 }),
  });
  const result = await host.call('cheso_wait', { task_id: 'plan_demo' });
  assert.equal(result.status, 'completed');
  assert.equal(result.answer, 'Ready');
  assert.deepEqual(result.artifacts, []);
});

test('reading an HTTP 200 response body can time out and be retried by the poller', async t => {
  const host = startHost();
  let polls = 0;
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => ++polls === 1
      ? new Response(new ReadableStream({ start: controller => controller.error(new DOMException('Timeout', 'TimeoutError')) }))
      : { status: 'completed', result: { files: [{ file_id: 'file_demo' }] } },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  assert.equal((await host.call('cheso_wait', { task_id: 'plan_demo' })).status, 'completed');
  assert.equal(polls, 2);
});

test('duplicate question text sends the user to Cheso without asking or submitting ambiguous answers', async t => {
  const host = startHost({ ask: async () => assert.fail('duplicate questions must not open a native card') });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: { status: 'interact', interaction: {
      tool_call_id: 'question_demo',
      questions: [{ header: 'Cover', question: 'Choose a color' }, { header: 'End', question: 'Choose a color' }],
    } },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: { inbox: { nextStep: [] } } });
  assert.equal(result.status, 'interact');
  assert.match(result.message, /请打开 Cheso 项目/);
  assert.ok(requests.calls.every(call => call.arguments[1].method === 'GET'));
});

test('login status uses the configured token and checks expired OAuth grants', async t => {
  const fixed = startHost();
  let record = { kind: 'grant', payload: { authorization: {
    accessToken: 'expired-test-token', refreshToken: 'expired-refresh', expiresAt: Date.now() - 60_000,
    clientId: 'client_demo', tokenEndpoint: `${cheso}/oauth/token`,
  } } };
  const oauth = startHost({ token: '', credentials: {
    readRecord: async () => record,
    modifyRecord: async (_, mutate) => (record = await mutate(record) ?? record),
  } });
  mockCheso(t, {
    [`GET ${cheso}/api/v1/whoami`]: options => {
      assert.equal(options.headers['x-cheso-token'], 'test-token');
      return { user: { username: 'fixture' } };
    },
    [`POST ${cheso}/oauth/token`]: Response.json({ error: 'invalid_grant' }, { status: 400 }),
  });
  assert.equal((await (await fixed.loginStatus()).json()).status, 'signed_in');
  assert.equal((await (await oauth.loginStatus()).json()).status, 'login_required');
});

test('the advertised OAuth callback handles a cross-site navigation before DSH route admission', async t => {
  let record;
  const webUrl = 'http://127.0.0.1:3080';
  const host = startHost({ webUrl, token: '', credentials: {
    readRecord: async () => record,
    modifyRecord: async (_, mutate) => (record = await mutate(record) ?? record),
  } });
  const requests = mockCheso(t, {
    [`GET ${cheso}/.well-known/oauth-authorization-server`]: Response.json({
      issuer: cheso, registration_endpoint: `${cheso}/oauth/register`,
      authorization_endpoint: `${cheso}/oauth/authorize`, token_endpoint: `${cheso}/oauth/token`,
    }),
    [`POST ${cheso}/oauth/register`]: Response.json({ client_id: 'client_demo' }),
    [`POST ${cheso}/oauth/token`]: ({ body }) => {
      assert.equal(body.get('code'), 'test-code');
      assert.equal(body.get('redirect_uri'), redirect.href);
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), authorization.searchParams.get('code_challenge'));
      return Response.json({ access_token: 'test-access', expires_in: 3600 });
    },
  });
  const login = await host.call('cheso_login', {});
  const authorization = new URL(login.verification_uri);
  const redirect = new URL(authorization.searchParams.get('redirect_uri'));
  assert.equal(redirect.href, `${webUrl}/cheso/oauth/callback`);
  const query = new URLSearchParams({ code: 'test-code', iss: cheso, state: authorization.searchParams.get('state') });
  const request = {
    method: 'GET', url: `${redirect.pathname}?${query}`,
    headers: { host: redirect.host, 'sec-fetch-site': 'cross-site' },
  };

  assert.equal((await host.dispatchWebRequest({ ...request, url: `/other${redirect.pathname}?${query}` })).status, 403);
  assert.equal((await host.dispatchWebRequest({ ...request, headers: { ...request.headers, host: 'other.example' } })).status, 403);
  assert.equal((await host.dispatchWebRequest({ ...request, method: 'POST' })).status, 405);
  const invalidQuery = new URLSearchParams(query);
  invalidQuery.set('state', 'wrong-state');
  const invalid = await host.dispatchWebRequest({ ...request, url: `${redirect.pathname}?${invalidQuery}` });
  assert.equal(new URL(invalid.headers.get('location')).searchParams.get('reason'), 'state_mismatch');
  assert.equal(requests.calls.length, 2);

  const response = await host.dispatchWebRequest(request);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('location'), `${cheso}/oauth/callback-result?status=success&client=dsh_cheso`);
  assert.equal(record.payload.authorization.accessToken, 'test-access');
  const replay = await host.dispatchWebRequest(request);
  assert.equal(new URL(replay.headers.get('location')).searchParams.get('reason'), 'state_mismatch');
  assert.equal(requests.calls.length, 3);
});

const chesoBundle = (name, enabled = true) => ({
  name, enabled, rows: [{ rowId: 'cheso', moduleName: 'dsh-cheso-design', entryId: 'include:cheso' }],
});

test('chat uses the sole active bundle and shares its OAuth client and sign-in with the account panel', async t => {
  let record;
  let bundles = [];
  const webUrl = 'http://127.0.0.1:3080';
  const host = startHost({ webUrl, token: '', listBundles: async () => bundles, credentials: {
    readRecord: async () => record,
    modifyRecord: async (_, mutate) => (record = await mutate(record) ?? record),
  } });
  const names = [];
  mockCheso(t, {
    [`GET ${cheso}/.well-known/oauth-authorization-server`]: () => Response.json({
      issuer: cheso, registration_endpoint: `${cheso}/oauth/register`,
      authorization_endpoint: `${cheso}/oauth/authorize`, token_endpoint: `${cheso}/oauth/token`,
    }),
    [`POST ${cheso}/oauth/register`]: ({ body }) => {
      const { client_name } = JSON.parse(body);
      names.push(client_name);
      return Response.json({ client_id: `client_${names.length}` });
    },
    [`POST ${cheso}/oauth/token`]: ({ body }) => {
      assert.equal(body.get('client_id'), 'client_2');
      return Response.json({ access_token: 'fixture-ppt-access', expires_in: 3600 });
    },
    [`GET ${cheso}/api/v1/whoami`]: ({ headers }) => {
      assert.equal(headers['x-cheso-token'], 'fixture-ppt-access');
      return { user: { username: 'fixture' } };
    },
  });

  assert.equal((await host.loginStatus(cheso, 'start', 'other')).status, 400);
  const agentFor = text => ({ session: { deriveMessages: () => [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
  }] } });
  const pptMention = { agent: agentFor('使用 dsh-cheso-ppt 查看账号') };
  const defaultLogin = await host.call('cheso_login', {}, pptMention);
  assert.equal(new URL(defaultLogin.verification_uri).searchParams.get('client_id'), 'client_1');
  assert.equal(defaultLogin.entry, 'dsh-cheso-design');
  assert.deepEqual(await (await host.loginStatus(cheso, 'check', 'ppt')).json(), { status: 'login_required', base_url: cheso });
  assert.deepEqual(names, ['DSH Cheso Design']);

  const design = chesoBundle('dsh-cheso-design');
  const ppt = chesoBundle('dsh-cheso-ppt');
  for (const enabled of [[design, ppt], [ppt, design]]) {
    bundles = enabled;
    assert.deepEqual(await host.call('cheso_login', {}, pptMention), defaultLogin);
  }

  bundles = [chesoBundle('dsh-cheso-design', false), ppt,
    { name: 'dsh-cheso-translate', enabled: true, rows: [{ rowId: 'translate', moduleName: 'dsh-cheso-translate' }] },
    { name: 'dsh-cheso-video', enabled: true, rows: [{ rowId: 'cheso', moduleName: 'dsh-cheso-design' }] },
  ];
  const agent = agentFor('使用 dsh-cheso-design 查看账号');
  const blocked = await host.call('cheso_create', { prompt: '做一份汇报' }, { agent });
  assert.equal(blocked.entry, 'dsh-cheso-ppt');
  assert.equal(blocked.status, 'login_required');
  const pptLogin = await host.call('cheso_login', {}, { agent });
  assert.equal(pptLogin.entry, 'dsh-cheso-ppt');
  assert.match(host.output('cheso_login').render({}, pptLogin)[0].text, /"entry":"dsh-cheso-ppt"/);
  const authorization = new URL(pptLogin.verification_uri);
  assert.equal(authorization.searchParams.get('client_id'), 'client_2');
  assert.equal((await (await host.loginStatus(cheso, 'start')).json()).verification_uri, pptLogin.verification_uri);
  assert.deepEqual(await (await host.loginStatus(cheso, 'resume', 'design')).json(), { status: 'login_required', base_url: cheso });
  assert.equal((await (await host.loginStatus(cheso, 'resume', 'ppt')).json()).verification_uri, pptLogin.verification_uri);
  assert.equal((await (await host.loginStatus(cheso, 'start', 'ppt')).json()).verification_uri, pptLogin.verification_uri);
  assert.deepEqual(names, ['DSH Cheso Design', 'DSH Cheso PPT']);
  assert.deepEqual(await (await host.loginStatus(cheso, 'check', 'design')).json(), { status: 'login_required', base_url: cheso });

  const callback = new URL(authorization.searchParams.get('redirect_uri'));
  const query = new URLSearchParams({ code: 'test-code', iss: cheso, state: authorization.searchParams.get('state') });
  const response = await host.dispatchWebRequest({ method: 'GET', url: `${callback.pathname}?${query}`, headers: { host: callback.host } });
  assert.equal(new URL(response.headers.get('location')).searchParams.get('status'), 'success');
  for (const entry of ['design', 'ppt']) {
    assert.deepEqual(await (await host.loginStatus(cheso, 'check', entry)).json(), { status: 'signed_in', base_url: cheso });
  }
});

test('new Cheso package names pick their OAuth titles in chat and account panels', async t => {
  let record;
  let enabledEntry;
  const host = startHost({ webUrl: 'http://127.0.0.1:3080', token: '', listBundles: async () => [chesoBundle(enabledEntry)], credentials: {
    readRecord: async () => record,
    modifyRecord: async (_, mutate) => (record = await mutate(record) ?? record),
  } });
  const names = [];
  mockCheso(t, {
    [`GET ${cheso}/.well-known/oauth-authorization-server`]: () => Response.json({
      issuer: cheso, registration_endpoint: `${cheso}/oauth/register`,
      authorization_endpoint: `${cheso}/oauth/authorize`, token_endpoint: `${cheso}/oauth/token`,
    }),
    [`POST ${cheso}/oauth/register`]: ({ body }) => {
      names.push(JSON.parse(body).client_name);
      return Response.json({ client_id: `client_${names.length}` });
    },
  });

  for (const suffix of ['image', 'video', 'poster', 'layout-studio']) {
    const entry = `dsh-cheso-${suffix}`;
    enabledEntry = entry;
    const chat = await host.call('cheso_login', {});
    const panel = await (await host.loginStatus(cheso, 'start', entry)).json();
    assert.equal(chat.entry, entry);
    assert.equal(panel.verification_uri, chat.verification_uri);
  }
  assert.deepEqual(names, ['DSH Cheso Image', 'DSH Cheso Video', 'DSH Cheso Poster', 'DSH Cheso Layout Studio']);
  assert.equal((await host.loginStatus(cheso, 'start', 'dsh-cheso-<invalid>')).status, 400);
});

test('a saved Design grant stays usable when an old pending link is replaced', async t => {
  const webUrl = 'http://127.0.0.1:3080';
  const redirectUri = `${webUrl}/cheso/oauth/callback`;
  const tokenEndpoint = `${cheso}/oauth/token`;
  const verificationUri = `${cheso}/oauth/authorize?client_id=legacy-client`;
  const authorization = {
    clientId: 'legacy-client', tokenEndpoint, accessToken: 'old-access', refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
  };
  let record = { kind: 'grant', payload: {
    authorization, clientId: 'legacy-client', tokenEndpoint,
    clientRedirect: redirectUri, clientLogoUri: 'https://www.deepseek.com/favicon.ico',
    browser: { redirectUri, verificationUri, state: 'legacy-state', expiresAt: Date.now() + 60_000 },
  } };
  const host = startHost({ webUrl, token: '', credentials: {
    readRecord: async () => record,
    modifyRecord: async (_, mutate) => (record = await mutate(record) ?? record),
  } });
  const requests = mockCheso(t, {
    [`GET ${cheso}/.well-known/oauth-authorization-server`]: Response.json({
      issuer: cheso, registration_endpoint: `${cheso}/oauth/register`,
      authorization_endpoint: `${cheso}/oauth/authorize`, token_endpoint: tokenEndpoint,
    }),
    [`POST ${cheso}/oauth/register`]: ({ body }) => {
      assert.equal(JSON.parse(body).client_name, 'DSH Cheso Design');
      return Response.json({ client_id: 'renamed-client' });
    },
    [`POST ${tokenEndpoint}`]: ({ body }) => {
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('client_id'), 'legacy-client');
      assert.equal(body.get('refresh_token'), 'old-refresh');
      return Response.json({ access_token: 'refreshed-access', expires_in: 3600 });
    },
    [`GET ${cheso}/api/v1/whoami`]: ({ headers }) => {
      assert.equal(headers['x-cheso-token'], 'refreshed-access');
      return { user: { username: 'fixture' } };
    },
  });

  const loginRequired = { status: 'login_required', base_url: cheso };
  assert.deepEqual(await (await host.loginStatus(cheso, 'resume', 'dsh-cheso-design')).json(), loginRequired);
  assert.deepEqual(await (await host.loginStatus(cheso, 'resume')).json(), loginRequired);
  assert.equal(requests.calls.length, 0);
  const login = await (await host.loginStatus(cheso, 'start')).json();
  assert.equal(new URL(login.verification_uri).searchParams.get('client_id'), 'renamed-client');
  assert.deepEqual(record.payload.authorization, authorization);
  assert.deepEqual(await (await host.loginStatus(cheso, 'check', 'dsh-cheso-ppt')).json(), { status: 'signed_in', base_url: cheso });
  assert.equal(record.payload.authorization.clientId, 'legacy-client');
});

test('the conversation checks the login card site after switching sites', async t => {
  const grants = new Map();
  const credentials = {
    readRecord: async key => grants.get(key),
    modifyRecord: async (key, update) => {
      const next = await update(grants.get(key));
      if (next) grants.set(key, next);
      return grants.get(key);
    },
  };
  const host = startHost({ token: '', credentials });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/whoami`]: options => {
      assert.equal(options.headers['x-cheso-token'], 'original-site-fixture');
      return { user: { username: 'fixture' } };
    },
  });
  const createArgs = { prompt: 'Make a presentation' };
  const card = await host.call('cheso_create', createArgs);
  assert.equal(card.status, 'login_required');
  assert.equal(card.base_url, cheso);
  const agent = { session: { deriveMessages: () => [
    { role: 'assistant', content: [{ type: 'tool-call', name: 'cheso_create', id: 'call_login' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_login' }, content: host.output('cheso_create').render(createArgs, card) },
  ] } };
  host.selectSite('global');
  const key = `cheso/site-${createHash('sha256').update(cheso).digest('hex')}`;
  grants.set(key, { kind: 'grant', payload: { authorization: {
    accessToken: 'original-site-fixture', expiresAt: Date.now() + 3600_000,
  } } });

  const signedIn = { status: 'signed_in', base_url: cheso };
  assert.deepEqual(await (await host.loginStatus(cheso)).json(), signedIn);
  assert.deepEqual(await host.call('cheso_login_wait', { base_url: card.base_url }), signedIn);
  assert.deepEqual(await host.call('cheso_login_wait', {}, { agent }), signedIn);
  assert.deepEqual(await host.call('cheso_login_wait', {}, {}), { status: 'login_required', base_url: globalCheso });
  await assert.rejects(host.call('cheso_login_wait', { base_url: 'https://unknown.example' }), /不在插件配置/);
  assert.equal(requests.calls.length, 3);
});

test('waiting follows a task handoff on the original site and returns its artifact', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_first', project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: { status: 'completed', next_plan_id: 'plan_second' },
    [`GET ${cheso}/api/v1/plans/plan_second/result`]: {
      status: 'completed',
      result: { files: [
        { file_id: 'file_deck', name: 'slides.vppt', version: 2 },
        { file_id: 'file_source', name: 'source.pdf', category: 'attachment' },
      ] },
    },
  });

  const created = await host.call('cheso_create', { prompt: 'Make a slide deck' });
  host.selectSite('global');
  const result = await host.call('cheso_wait', { task_id: created.task_id });

  assert.equal(result.task_id, 'plan_second');
  assert.equal(result.status, 'completed');
  assert.equal(result.project_url, project);
  assert.equal(result.embed_base_url, embed);
  assert.deepEqual(result.artifacts, [
    { file_id: 'file_deck', name: 'slides.vppt', format: 'vppt', version: 2, category: 'result' },
  ]);
  assert.deepEqual(requests.calls.map(call => call.arguments[0]), [
    `${cheso}/api/v1/plans/create`,
    `${cheso}/api/v1/plans/plan_first/result`,
    `${cheso}/api/v1/plans/plan_second/result`,
  ]);
});

test('a Cheso hard stop returns only task artifacts for a final reply', async t => {
  const host = startHost();
  const agent = { session: {} };
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: {
      status: 'terminated', reason: 'hard_stopped', next_plan_id: 'plan_next',
      result: { files: [
        { file_id: 'file_deck', name: 'slides.vppt', version: 1 },
        { file_id: 'file_source', name: 'source.pdf', category: 'attachment' },
      ] },
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  const args = { task_id: 'plan_demo' };
  const result = await host.call('cheso_wait', args, {
    agent,
    concludeTurn: () => assert.fail('The agent needs a model step to summarize the stop'),
  });
  assert.equal(result.task_id, args.task_id);
  assert.equal(result.status, 'terminated');
  assert.equal(result.message, undefined);
  assert.equal(result.project_url, project);
  assert.deepEqual(result.artifacts.map(file => [file.file_id, file.version]), [['file_deck', 1]]);
  assert.deepEqual(requests.calls.map(call => `${call.arguments[1].method} ${call.arguments[0]}`), [
    `GET ${cheso}/api/v1/plans/plan_demo/result`, `GET ${cheso}/api/v1/plans/plan_demo`,
  ]);
  const summary = host.output('cheso_wait').render(args, result)[0].text;
  assert.match(summary, /任务已停止.*任务结果列出的成品/);
  assert.match(summary, /slides\.vppt/);
  assert.match(summary, /不要再查询项目文件、继续等待或重新提交任务/);
});

test('a stopped task with no confirmed artifacts does not fall back to the project file list', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: { status: 'terminated' },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  const args = { task_id: 'plan_demo' };
  const result = await host.call('cheso_wait', args);
  assert.equal(result.status, 'terminated');
  assert.equal(result.project_url, project);
  assert.deepEqual(result.artifacts, []);
  assert.equal(requests.calls.some(call => call.arguments[0] === projectFilesUrl), false);
  assert.match(host.output('cheso_wait').render(args, result)[0].text, /Cheso 任务已停止/);
});

test('creating a task without authorization directs the user to the DSH login card', async () => {
  const host = startHost({ token: '', credentials: { readRecord: async () => undefined, modifyRecord: async () => undefined } });
  const args = { prompt: '制作一个 PPT' };
  const result = await host.call('cheso_create', args);
  assert.equal(result.status, 'login_required');
  assert.equal(result.base_url, cheso);
  assert.match(host.output('cheso_create').render(args, result)[0].text, /DSH 登录卡/);
});

test('a login retry preserves the original task, site and user attachment after switching sites', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-login-retry-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const contents = 'original attached reference';
  const file = join(directory, 'stored-reference');
  await writeFile(file, contents);
  const attachmentId = 'sha256:' + createHash('sha256').update(contents).digest('hex');
  const grants = new Map();
  const credentials = {
    readRecord: async key => grants.get(key),
    modifyRecord: async (key, update) => {
      const next = await update(grants.get(key));
      if (next) grants.set(key, next);
      return grants.get(key);
    },
  };
  const host = startHost({
    token: '', credentials,
    attachmentStore: { fileHostPath: ref => {
      assert.equal(ref.attachmentId, attachmentId);
      return file;
    } },
  });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/whoami`]: { user: { username: 'original-account' } },
    [`POST ${cheso}/api/v1/files/presign`]: ({ body }) => {
      assert.equal(JSON.parse(body).name, 'reference.txt');
      return { file_id: 'file_original', version: 1, upload_url: `${cheso}/storage` };
    },
    [`PUT ${cheso}/storage`]: async ({ body }) => {
      assert.equal(await body.text(), contents);
      return new Response(null, { status: 204 });
    },
    [`POST ${cheso}/api/v1/files/confirm`]: {},
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body), {
        prompt: 'Use this reference', project_id: 'project_demo', agent_type: 'image_edit',
        contexts: [{ file_id: 'file_original', category: 'attachment' }],
      });
      return { plan_id: 'plan_original', project_id: 'project_demo' };
    },
  });
  const original = { role: 'user', source: { kind: 'user' }, content: [
    { type: 'file', attachment: { attachmentId, name: 'reference.txt', bytes: Buffer.byteLength(contents) } },
  ] };
  let messages = [original];
  const agent = { session: { deriveMessages: () => [...messages] } };
  const args = { prompt: 'Use this reference', files: [file], project_id: 'project_demo', agent_type: 'image_edit' };
  const blocked = await host.call('cheso_create', args, { agent });
  assert.equal(blocked.status, 'login_required');
  assert.equal(blocked.base_url, cheso);
  assert.equal(typeof blocked.retry_call_id, 'string');
  assert.match(host.output('cheso_create').render(args, blocked)[0].text, /retry_call_id/);
  const retry = { retry_call_id: blocked.retry_call_id };
  host.selectSite('global');
  assert.deepEqual(await host.call('cheso_create', retry, { agent }), blocked);
  for (const site of [cheso, globalCheso]) {
    const key = `cheso/site-${createHash('sha256').update(site).digest('hex')}`;
    grants.set(key, { kind: 'grant', payload: { authorization: {
      accessToken: 'site-fixture', expiresAt: Date.now() + 3600_000,
    } } });
  }
  messages = [original, { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '已授权，请继续' }] }];
  assert.deepEqual(await host.call('cheso_login_wait', { base_url: blocked.base_url }, { agent }), {
    status: 'signed_in', base_url: cheso,
  });
  assert.equal(requests.calls.length, 1);
  await assert.rejects(host.call('cheso_create', retry, { agent: { session: {} } }), /不可恢复/);
  await assert.rejects(host.call('cheso_create', { ...retry, task_site: globalCheso }, { agent }), /沿用原站点和原请求/);
  await assert.rejects(host.call('cheso_create', { ...retry, files: ['another.txt'] }, { agent }), /沿用原站点和原请求/);
  const running = host.call('cheso_create', retry, { agent });
  await assert.rejects(host.call('cheso_create', retry, { agent }), /正在重试/);
  const result = await running;
  assert.equal(result.task_id, 'plan_original');
  assert.equal(result.base_url, cheso);
  await assert.rejects(host.call('cheso_create', retry, { agent }), /已处理/);
  assert.equal(requests.calls.filter(call => call.arguments[0] === `${cheso}/api/v1/plans/create`).length, 1);

  // The resumed request still checks the digest in the current session.
  const originalKey = `cheso/site-${createHash('sha256').update(cheso).digest('hex')}`;
  const originalGrant = grants.get(originalKey);
  grants.delete(originalKey);
  messages = [original];
  const secondBlocked = await host.call('cheso_create', { ...args, task_site: cheso }, { agent });
  grants.set(originalKey, originalGrant);
  await writeFile(file, 'modified since upload to DSH');
  const beforeRetry = requests.calls.length;
  await assert.rejects(host.call('cheso_create', { retry_call_id: secondBlocked.retry_call_id }, { agent }), /附件.*已变化/);
  assert.equal(requests.calls.length, beforeRetry);
});

test('a login retry uses the original local path when the attachment has left the session', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cheso-retry-local-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'reference.txt');
  await writeFile(file, 'reference');
  const attachmentId = 'sha256:' + createHash('sha256').update('reference').digest('hex');
  let messages = [{ role: 'user', source: { kind: 'user' }, content: [
    { type: 'file', attachment: { attachmentId, name: 'reference.txt' } },
  ] }];
  const agent = { session: { deriveMessages: () => messages } };
  let grant;
  const host = startHost({
    token: '', credentials: { readRecord: async () => grant, modifyRecord: async () => undefined },
    attachmentStore: { fileHostPath: () => file },
  });
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/presign`]: ({ body }) => {
      assert.equal(JSON.parse(body).name, 'reference.txt');
      return { file_id: 'file_local', instant: true };
    },
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body).contexts, [{ file_id: 'file_local', category: 'attachment' }]);
      return { plan_id: 'plan_local' };
    },
  });
  const blocked = await host.call('cheso_create', { prompt: 'Use this', files: [file] }, { agent });
  assert.equal(blocked.status, 'login_required');
  grant = { kind: 'grant', payload: { authorization: { accessToken: 'fixture', expiresAt: Date.now() + 3600_000 } } };
  messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }];
  const retry = { retry_call_id: blocked.retry_call_id };
  assert.equal((await host.call('cheso_create', retry, { agent })).task_id, 'plan_local');
});

test('fresh creation can explicitly select the original site without a follow-up task ID', async t => {
  const host = startHost();
  host.selectSite('global');
  mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_original' },
  });
  const result = await host.call('cheso_create', { prompt: 'Make a presentation', task_site: cheso });
  assert.equal(result.base_url, cheso);
  await assert.rejects(host.call('cheso_create', { prompt: 'Make a presentation', task_site: 'https://unknown.example' }), /不在插件配置/);
});

test('a rejected fixed API token prompts configuration changes and never starts OAuth', async t => {
  const host = startHost({ credentials: {
    readRecord: async () => assert.fail('OAuth credentials must not be used'),
    modifyRecord: async () => assert.fail('OAuth must not be started'),
  } });
  const rejectFixedToken = options => {
    assert.equal(options.headers['x-cheso-token'], 'test-token');
    return new Response(null, { status: 401 });
  };
  mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: rejectFixedToken,
    [`GET ${cheso}/api/v1/whoami`]: rejectFixedToken,
    [`POST ${cheso}/api/v1/files/download_url`]: rejectFixedToken,
  });
  const message = /更新或移除 DSH 配置中的 token 或启动环境中的 CHESO_API_TOKEN/;
  for (const tool of ['cheso_create', 'cheso_login', 'cheso_login_wait', 'cheso_whoami']) {
    await assert.rejects(host.call(tool, tool === 'cheso_create' ? { prompt: 'Make a presentation' } : {}), message);
  }
  for (const action of ['check', 'start']) {
    const response = await host.loginStatus(cheso, action);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.code, 'fixed_token_rejected');
    assert.match(body.error, message);
    assert.equal(body.verification_uri, undefined);
  }
  const preview = await host.preview({ project_url: project, embed_base_url: embed, file_id: 'file_demo' });
  assert.equal(preview.status, 401);
  assert.deepEqual(await preview.json(), { error: 'fixed_token_rejected' });
});

test('user steering releases a Cheso wait and sends a correction into the original conversation', async t => {
  const host = startHost();
  const polling = Promise.withResolvers();
  let firstPoll = true;
  const submissions = [];
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      submissions.push(JSON.parse(body));
      return submissions.length === 1 ? { plan_id: 'plan_first', project_id: 'project_demo' }
        : { queued: true, project_id: 'project_demo', session_id: 'session_demo', message: { message_id: 'msg_correction' } };
    },
    [`GET ${cheso}/api/v1/plans/plan_second`]: { project_id: 'project_demo', session_id: 'session_demo' },
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: { status: 'completed', next_plan_id: 'plan_second' },
    [`GET ${cheso}/api/v1/plans/plan_second/result`]: ({ signal }) => {
      if (!firstPoll) return { status: 'in_progress' };
      firstPoll = false;
      polling.resolve(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    [`POST ${cheso}/api/v1/messages/send_now`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body), { message_id: 'msg_correction' });
      return { plan_id: 'plan_corrected', project_id: 'project_demo', plan_status: 'pending' };
    },
    [`GET ${cheso}/api/v1/plans/plan_corrected/result`]: {
      status: 'completed', result: { files: [{ file_id: 'file_poster', name: 'poster.vimg' }] },
    },
  });
  const { task_id } = await host.call('cheso_create', { prompt: '做一张鹈鹕汽车的海报', agent_type: 'image_edit' });
  host.selectSite('global');
  const agent = { inbox: { nextStep: [], nextTurn: [] } };
  const controller = new AbortController();
  const waiting = host.call('cheso_wait', { task_id }, { agent, signal: controller.signal });
  const pollSignal = await polling.promise;

  const userMessage = { id: 'user', source: { kind: 'user' } };
  agent.inbox.nextTurn.push(userMessage);
  host.notifyInbox(agent, userMessage);
  host.notifyInbox({ inbox: { nextStep: [userMessage] } }, userMessage);
  const context = { id: 'context', source: { kind: 'plugin' } };
  agent.inbox.nextStep.push(context);
  host.notifyInbox(agent, context);
  assert.equal(pollSignal.aborted, false);

  agent.inbox.nextStep.push(agent.inbox.nextTurn.pop());
  host.notifyInbox(agent, userMessage);
  const yielded = await waiting;
  assert.equal(pollSignal.aborted, true);
  assert.equal(controller.signal.aborted, false);
  assert.equal(host.inboxListenerCount(), 0);
  assert.equal(yielded.status, 'running');
  assert.equal(yielded.task_id, 'plan_second');
  assert.equal(yielded.project_url, project);
  assert.match(yielded.message, /处理用户插话/);
  assert.deepEqual(agent.inbox.nextStep, [context, userMessage]);
  assert.equal(requests.calls.filter(call => call.arguments[1].method === 'POST').length, 1);

  const correction = '说错了，是鹈鹕骑车';
  const corrected = await host.call('cheso_create', { prompt: correction, follow_up_task_id: yielded.task_id }, { signal: controller.signal });
  assert.equal(corrected.task_id, 'plan_corrected');
  assert.equal(corrected.status, 'pending');
  assert.equal(corrected.project_url, project);
  assert.deepEqual(submissions[1], {
    prompt: correction, project_id: 'project_demo', session_id: 'session_demo', on_running: 'queue', agent_type: 'image_edit',
  });
  const completed = await host.call('cheso_wait', { task_id: corrected.task_id });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.artifacts[0].file_id, 'file_poster');
  assert.deepEqual(requests.calls.filter(call => call.arguments[1].method === 'POST').map(call => call.arguments[0]), [
    `${cheso}/api/v1/plans/create`,
    `${cheso}/api/v1/plans/create`,
    `${cheso}/api/v1/messages/send_now`,
  ]);
});

test('a follow-up starts directly in the original conversation if Cheso is idle', async t => {
  const host = startHost();
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo', session_id: 'session_demo' },
    [`POST ${cheso}/api/v1/plans/create`]: ({ body }) => {
      assert.deepEqual(JSON.parse(body), {
        prompt: 'Add a cover', project_id: 'project_demo', session_id: 'session_demo', on_running: 'queue',
      });
      return { plan_id: 'plan_follow_up', plan_status: 'in_progress' };
    },
  });
  const next = await host.call('cheso_create', { prompt: 'Add a cover', follow_up_task_id: 'plan_demo' });
  assert.equal(next.task_id, 'plan_follow_up');
  assert.equal(next.status, 'in_progress');
  assert.equal(next.project_url, project);
});

test('a follow-up remains queued when its Cheso authorization denies immediate sending', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo', session_id: 'session_demo' },
    [`POST ${cheso}/api/v1/plans/create`]: { queued: true, message: { message_id: 'msg_follow_up' } },
    [`POST ${cheso}/api/v1/messages/send_now`]: Response.json({ code: 2410 }, { status: 403 }),
  });
  const result = await host.call('cheso_create', { prompt: 'Add a cover', follow_up_task_id: 'plan_demo' });
  assert.equal(result.status, 'queued');
  assert.equal(result.task_id, undefined);
  assert.equal(result.project_url, project);
  assert.match(result.message, /当前 Cheso 授权未开放立即发送/);
  assert.equal(requests.calls.length, 3);
});

test('stopping follows a task handoff on the original site and confirms the remote result', async t => {
  const host = startHost();
  let stopped = false;
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_first', project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: { status: 'completed', next_plan_id: 'plan_current' },
    [`GET ${cheso}/api/v1/plans/plan_current/result`]: () => stopped
      ? { status: 'terminated', result: { files: [{ file_id: 'file_deck', name: 'saved.vppt' }] } }
      : { status: 'interact' },
    [`POST ${cheso}/api/v1/plans/plan_current/terminate`]: () => {
      stopped = true;
      return Response.json({ code: 0 });
    },
  });
  const { task_id } = await host.call('cheso_create', { prompt: 'Make a slide deck' });
  host.selectSite('global');
  const args = { task_id };
  const result = await host.call('cheso_stop', args);
  assert.equal(result.task_id, 'plan_current');
  assert.equal(result.status, 'terminated');
  assert.equal(result.project_url, project);
  assert.deepEqual(result.artifacts.map(file => file.file_id), ['file_deck']);
  assert.match(host.output('cheso_stop').render(args, result)[0].text, /saved\.vppt/);
  assert.deepEqual(await host.call('cheso_stop', args), result);
  assert.equal(requests.calls.filter(call => call.arguments[0].endsWith('/terminate')).length, 1);
  assert.equal(requests.calls.some(call => call.arguments[0] === projectFilesUrl), false);
});

test('stopping a follow-up during handoff uses the running task in the same chain', async t => {
  const host = startHost();
  let stopped = false;
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_previous`]: { project_id: 'project_demo', session_id: 'session_demo' },
    [`POST ${cheso}/api/v1/plans/create`]: { queued: true, message: { message_id: 'msg_follow_up' } },
    [`POST ${cheso}/api/v1/messages/send_now`]: { plan_id: 'plan_pending', plan_status: 'pending' },
    [`GET ${cheso}/api/v1/plans/plan_pending/result`]: () => ({ status: stopped ? 'terminated' : 'pending' }),
    [`GET ${cheso}/api/v1/plans/plan_previous/result`]: { status: 'completed', next_plan_id: 'plan_running' },
    [`GET ${cheso}/api/v1/plans/plan_running/result`]: { status: 'in_progress' },
    [`POST ${cheso}/api/v1/plans/plan_running/terminate`]: () => {
      stopped = true;
      return Response.json({ code: 0 });
    },
  });
  const { task_id } = await host.call('cheso_create', { prompt: 'Add a cover', follow_up_task_id: 'plan_previous' });
  assert.equal(task_id, 'plan_pending');
  const result = await host.call('cheso_stop', { task_id });
  assert.equal(result.task_id, task_id);
  assert.equal(result.status, 'terminated');
});

test('stopping an already hard-stopped task does not send a terminate request', async t => {
  const host = startHost();
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: { status: 'hard_stopped' },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: {},
  });
  const args = { task_id: 'plan_demo' };
  const result = await host.call('cheso_stop', args);
  assert.equal(result.status, 'terminated');
  assert.ok(requests.calls.every(call => call.arguments[1].method === 'GET'));
});

test('stopping reports completion when the task finishes before Cheso can stop it', async t => {
  const host = startHost();
  let completed = false;
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => ({ status: completed ? 'completed' : 'in_progress' }),
    [`POST ${cheso}/api/v1/plans/plan_demo/terminate`]: () => {
      completed = true;
      return Response.json({ code: 1101 }, { status: 409 });
    },
  });
  const args = { task_id: 'plan_demo' };
  const result = await host.call('cheso_stop', args);
  assert.deepEqual(result, { task_id: 'plan_demo', status: 'completed', base_url: cheso });
  assert.match(host.output('cheso_stop').render(args, result)[0].text, /任务已完成/);
});

test('a stopping result preserves the original site for its new task ID after restart', async t => {
  const host = startHost();
  let acknowledged = false;
  let completed = false;
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: { status: 'completed', next_plan_id: 'plan_new' },
    [`GET ${cheso}/api/v1/plans/plan_new/result`]: () => {
      if (completed) return { status: 'completed' };
      return acknowledged ? Response.json({}, { status: 403 }) : { status: 'in_progress' };
    },
    [`POST ${cheso}/api/v1/plans/plan_new/terminate`]: () => {
      acknowledged = true;
      return {};
    },
  });
  const args = { task_id: 'plan_first' };
  const result = await host.call('cheso_stop', args);
  assert.deepEqual(result, { task_id: 'plan_new', status: 'stopping', base_url: cheso });
  const content = host.output('cheso_stop').render(args, result);
  const agent = { session: { deriveMessages: () => [
    { role: 'assistant', content: [{ type: 'tool-call', name: 'cheso_stop', id: 'call_stop' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_stop' }, content },
  ] } };
  const restarted = startHost();
  restarted.selectSite('global');
  completed = true;
  assert.deepEqual(await restarted.call('cheso_stop', { task_id: result.task_id }, { agent }), {
    task_id: 'plan_new', status: 'completed', base_url: cheso,
  });
  assert.equal(requests.calls.filter(call => call.arguments[1].method === 'POST').length, 1);
});

test('stopping retries a new active target when the original stage just handed off', async t => {
  const host = startHost();
  let handedOff = false;
  let stopped = false;
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: () => handedOff
      ? { status: 'completed', next_plan_id: 'plan_new' }
      : { status: 'in_progress' },
    [`POST ${cheso}/api/v1/plans/plan_first/terminate`]: () => {
      handedOff = true;
      return Response.json({ code: 1101 }, { status: 409 });
    },
    [`GET ${cheso}/api/v1/plans/plan_new/result`]: () => ({ status: stopped ? 'terminated' : 'in_progress' }),
    [`POST ${cheso}/api/v1/plans/plan_new/terminate`]: () => {
      stopped = true;
      return {};
    },
    [`GET ${cheso}/api/v1/plans/plan_new`]: { project_id: 'project_demo' },
  });
  const result = await host.call('cheso_stop', { task_id: 'plan_first' });
  assert.equal(result.status, 'terminated');
  assert.equal(result.task_id, 'plan_new');
  assert.deepEqual(requests.calls.filter(call => call.arguments[1].method === 'POST').map(call => call.arguments[0]), [
    `${cheso}/api/v1/plans/plan_first/terminate`,
    `${cheso}/api/v1/plans/plan_new/terminate`,
  ]);
});

test('steering while a question is open closes the local question without submitting an answer', async t => {
  const shown = Promise.withResolvers();
  const host = startHost({
    ask({ signal }) {
      shown.resolve(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: {
      status: 'interact', interaction: { tool_call_id: 'question_first', questions: [{ question: 'Style?' }] },
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  const agent = { inbox: { nextStep: [] } };
  const waiting = host.call('cheso_wait', { task_id: 'plan_demo' }, { agent, signal: new AbortController().signal });
  const questionSignal = await shown.promise;
  const userMessage = { id: 'user', source: { kind: 'user' } };
  agent.inbox.nextStep.push(userMessage);
  host.notifyInbox(agent, userMessage);
  const yielded = await waiting;
  assert.equal(questionSignal.aborted, true);
  assert.equal(yielded.status, 'running');
  assert.equal(yielded.project_url, project);
  assert.equal(requests.calls.some(call => call.arguments[1].method === 'POST'), false);
});

test('Cheso waits for native user answers and skips, then resumes the same task', async t => {
  const asks = Array.from({ length: 2 }, () => ({
    shown: Promise.withResolvers(),
    answer: Promise.withResolvers(),
  }));
  let askIndex = 0;
  const host = startHost({
    ask(request) {
      const ask = asks[askIndex++];
      ask.shown.resolve(request);
      return ask.answer.promise;
    },
  });
  const agent = {};
  const { signal } = new AbortController();
  const callId = 'call_wait';
  const resultPath = `GET ${cheso}/api/v1/plans/plan_second/result`;
  const replyUrl = `${cheso}/api/v1/plans/plan_second/interact`;
  const html = '<h1 style="color:navy">Natural style</h1>';
  const firstQuestions = [
    { question: 'Style?', header: 'Design', multi_select: true, options: [
      { label: 'Natural', description: 'Light colors', html_preview: html },
    ] },
    { question: 'Use the 11-page outline?' },
    { question: 'Any notes?' },
  ];
  const confirmation = { question: 'Generate the revised 6-page outline?', options: [{ label: 'Confirm' }] };
  let next = { status: 'interact', interaction: { tool_call_id: 'question_first', questions: firstQuestions } };
  const submissions = [];
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/plans/create`]: { plan_id: 'plan_first', project_id: 'project_demo' },
    [`GET ${cheso}/api/v1/plans/plan_first/result`]: { status: 'completed', next_plan_id: 'plan_second' },
    [resultPath]: () => next,
    [`POST ${replyUrl}`]: ({ body }) => {
      submissions.push(JSON.parse(body));
      next = submissions.length === 1
        ? { status: 'interact', interaction: { tool_call_id: 'question_second', questions: [confirmation] } }
        : { status: 'completed', result: { files: [{ file_id: 'file_deck', name: 'slides.vppt' }] } };
      return {};
    },
  });
  const created = await host.call('cheso_create', { prompt: 'Make a slide deck' });
  const result = host.call('cheso_wait', { task_id: created.task_id }, { agent, signal, callId });
  const first = await asks[0].shown.promise;
  assert.equal(first.agent, agent);
  assert.equal(first.signal.aborted, false);
  assert.deepEqual(first.questions, [
    { id: '1', question: 'Style?', header: 'Design', multiSelect: true, options: [{ label: 'Natural', description: 'Light colors' }] },
    { id: '2', question: 'Use the 11-page outline?', multiSelect: false },
    { id: '3', question: 'Any notes?', multiSelect: false },
  ]);
  assert.deepEqual(await (await host.questionPreviews(callId)).json(), { previews: [{ label: 'Natural', html }], receipts: [] });
  assert.equal(host.hasTool('cheso_reply'), false);
  assert.equal(requests.calls.filter(call => call.arguments[0] === replyUrl).length, 0);
  host.selectSite('global');

  asks[0].answer.resolve({ answers: [
    { id: '1', selected: ['Natural'], custom: 'with watercolor' },
    { id: '2', selected: [], custom: '6 pages is enough' },
    { id: '3', selected: [] },
  ] });
  const second = await asks[1].shown.promise;
  assert.deepEqual(second.questions, [{ ...confirmation, id: '1', multiSelect: false }]);
  const firstReceipt = { answers: [
    { label: 'Design', question: 'Style?', values: ['Natural', 'with watercolor'] },
    { label: 'Use the 11-page outline?', values: ['6 pages is enough'] },
    { label: 'Any notes?', values: [] },
  ] };
  assert.deepEqual(await (await host.questionPreviews(callId)).json(), { previews: [], receipts: [firstReceipt] });
  assert.deepEqual(submissions, [{
    args: {
      tool_call_id: 'question_first',
      answers: { 'Style?': 'Natural,with watercolor', 'Use the 11-page outline?': '6 pages is enough' },
    },
    skip: false,
  }]);

  asks[1].answer.resolve({ answers: [{ id: '1', selected: [] }] });
  const completed = await result;
  assert.deepEqual(await (await host.questionPreviews(callId)).json(), { previews: null, receipts: [] });
  assert.deepEqual(submissions[1], { args: { tool_call_id: 'question_second' }, skip: true });
  assert.equal(completed.task_id, 'plan_second');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.artifacts[0].name, 'slides.vppt');
  const output = host.output('cheso_wait');
  assert.deepEqual(output.presentationMeta({}, completed), {
    cheso_question_receipts: [firstReceipt, { answers: [{ label: confirmation.question, values: [] }] }],
  });
  assert.equal(output.render({}, completed)[0].text.includes('6 pages is enough'), false);
});

test('Cheso restores recommendation suffixes from native answers and prefers exact options', async t => {
  const topic = 'DeepSeek Harness（推荐）';
  const style = 'Concise (Recommended)';
  const questions = [
    { question: 'Topic?', options: [{ label: topic }, { label: 'Other' }] },
    { question: 'Style?', options: [{ label: style }] },
    { question: 'Format?', options: [{ label: 'Slides (Recommended)' }, { label: 'Slides' }] },
  ];
  const host = startHost({
    async ask() {
      return { answers: [
        { id: '1', selected: ['DeepSeek Harness'] },
        { id: '2', selected: ['Concise'] },
        { id: '3', selected: ['Slides'] },
      ] };
    },
  });
  let submission;
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => submission
      ? { status: 'completed' }
      : { status: 'interact', interaction: { tool_call_id: 'question_first', questions } },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
    [`POST ${cheso}/api/v1/plans/plan_demo/interact`]: ({ body }) => {
      submission = JSON.parse(body);
      return {};
    },
  });

  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} });
  assert.equal(result.status, 'completed');
  assert.deepEqual(submission, {
    args: { tool_call_id: 'question_first', answers: { 'Topic?': topic, 'Style?': style, 'Format?': 'Slides' } },
    skip: false,
  });
});

test('Cheso rejects an answer that could refer to multiple recommended options', async t => {
  const host = startHost({
    ask: async () => ({ answers: [{ id: '1', selected: ['Slides'] }] }),
  });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: {
      status: 'interact',
      interaction: {
        questions: [{ question: 'Format?', options: [{ label: 'Slides（推荐）' }, { label: 'Slides (Recommended)' }] }],
      },
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });

  await assert.rejects(host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} }), /Cheso 问答收到无效的用户回复/);
  assert.equal(requests.calls.some(call => call.arguments[1].method === 'POST'), false);
});

test('Cheso auto-skip closes the open question and resumes without submitting a skip', async t => {
  const host = startHost({
    ask({ signal }) {
      current = { status: 'in_progress' };
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        questionClosed = true;
        reject(signal.reason);
      }, { once: true }));
    },
  });
  let questionClosed = false;
  let current = {
    status: 'interact',
    interaction: { tool_call_id: 'question_first', timeout: 300, questions: [{ question: 'Style?' }] },
  };
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => {
      const snapshot = current;
      if (snapshot.status === 'in_progress') {
        current = { status: 'completed', result: { files: [{ file_id: 'file_deck', name: 'slides.vppt' }] } };
      }
      return snapshot;
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });

  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} });
  assert.equal(result.status, 'completed');
  assert.equal(questionClosed, true);
  assert.equal(requests.calls.some(call => call.arguments[1].method === 'POST'), false);
});

test('stopping the wait keeps answers that Cheso already accepted', async t => {
  const cancel = new AbortController();
  const host = startHost({
    ask: async () => ({ answers: [{ id: '1', selected: [], custom: '8 pages' }] }),
  });
  const args = { task_id: 'plan_demo' };
  const exec = { name: 'cheso_wait', agent: {}, signal: cancel.signal };
  let submitted = false;
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => {
      if (submitted) {
        cancel.abort();
        return { status: 'in_progress' };
      }
      return { status: 'interact', interaction: { tool_call_id: 'question_first', questions: [{ question: 'Page count?' }] } };
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
    [`POST ${cheso}/api/v1/plans/plan_demo/interact`]: () => {
      submitted = true;
      return {};
    },
  });

  const aborted = { isError: true, content: [{ type: 'text', text: 'Error: tool call aborted' }] };
  const outcome = await host.executeHook(exec, async () => {
    await assert.rejects(host.call('cheso_wait', args, exec), { name: 'AbortError' });
    return aborted;
  });
  assert.deepEqual(outcome, {
    ...aborted,
    meta: { cheso_question_receipts: [{ answers: [{ label: 'Page count?', values: ['8 pages'] }] }] },
  });
});

test('an answer sent just as a Cheso question expires resumes polling', async t => {
  let asks = 0;
  const host = startHost({
    async ask() {
      asks += 1;
      return { answers: [{ id: '1', selected: [], custom: 'Natural' }] };
    },
  });
  let current = {
    status: 'interact',
    interaction: { tool_call_id: 'question_first', timeout: 300, questions: [{ question: 'Style?' }] },
  };
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => current,
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
    [`POST ${cheso}/api/v1/plans/plan_demo/interact`]: () => {
      current = { status: 'completed', result: { files: [{ file_id: 'file_deck', name: 'slides.vppt' }] } };
      return Response.json({ code: 1101 }, { status: 409 });
    },
  });

  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} });
  assert.equal(result.status, 'completed');
  assert.equal(asks, 1);
  assert.equal(host.output('cheso_wait').presentationMeta({}, result), null);
});

test('a stale answer is never sent after Cheso has moved on', async t => {
  const host = startHost({
    async ask({ questions }) {
      assert.equal(questions[0].question, 'Use this outline?');
      current = { status: 'completed', result: { files: [{ file_id: 'file_deck', name: 'slides.vppt' }] } };
      return { answers: [{ id: '1', selected: ['Yes'] }] };
    },
  });
  let current = {
    status: 'interact',
    interaction: { tool_call_id: 'question_old', questions: [{ question: 'Use this outline?', options: [{ label: 'Yes' }] }] },
  };
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: () => current,
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });

  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} });
  assert.equal(result.status, 'completed');
});

test('an unavailable user question card leaves Cheso paused', async t => {
  const host = startHost({ ask: async () => { throw new Error('No connected client'); } });
  mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: {
      status: 'interact',
      interaction: { tool_call_id: 'question_first', questions: [{ question: 'Style?', options: [{ label: 'Natural' }] }] },
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });
  const result = await host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {} });
  assert.equal(result.status, 'interact');
  assert.equal(result.project_url, project);
  assert.match(result.message, /Style\?（Natural）/);
});

test('cancelling the wait does not become a skip', async t => {
  const controller = new AbortController();
  const host = startHost({
    async ask() {
      controller.abort();
      return { answers: [{ id: '1', selected: [] }] };
    },
  });
  const requests = mockCheso(t, {
    [`GET ${cheso}/api/v1/plans/plan_demo/result`]: {
      status: 'interact',
      interaction: { tool_call_id: 'question_first', questions: [{ question: 'Style?' }] },
    },
    [`GET ${cheso}/api/v1/plans/plan_demo`]: { project_id: 'project_demo' },
  });

  await assert.rejects(
    host.call('cheso_wait', { task_id: 'plan_demo' }, { agent: {}, signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(requests.calls.some(call => call.arguments[1].method === 'POST'), false);
});

test('preview uses the project site and requests the version from the card', async t => {
  const host = startHost();
  const token = 'test-preview-grant';
  const requests = mockCheso(t, {
    [`POST ${cheso}/api/v1/files/download_url`]: { preview_session: token, version: 2 },
  });

  host.selectSite('global');
  const response = await host.preview({
    project_url: project,
    embed_base_url: globalCheso,
    file_id: 'file_deck',
    version: '2',
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const data = await response.json();
  assert.equal(data.preview_session, token);
  assert.equal(data.content_url, undefined);
  assert.deepEqual(JSON.parse(requests.calls[0].arguments[1].body), {
    file_id: 'file_deck', version: 2, for_preview: true,
  });
  assert.equal(data.version, 2);
  assert.equal(data.embed_url, `${embed}/embed/preview`);
  assert.equal(requests.callCount(), 1);
  assert.equal(requests.calls[0].arguments[1].headers['x-cheso-token'], 'test-token');
});

test('preview requires a grant even if Manager returns a legacy download URL', async t => {
  const host = startHost();
  mockCheso(t, {
    [`POST ${cheso}/api/v1/files/download_url`]: { download_url: 'https://cdn.example/file', version: 2 },
  });
  const response = await host.preview({ file_id: 'file_deck', project_url: project });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'missing_preview_session' });
});

test('preview rejects an unconfigured site before making a Cheso request', async t => {
  const host = startHost();
  const requests = mockCheso(t, {});

  const response = await host.preview({
    project_url: 'https://unconfigured.example/agent/project_demo',
    embed_base_url: embed,
    file_id: 'file_deck',
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'unknown_cheso_site' });
  assert.equal(requests.callCount(), 0);
});
