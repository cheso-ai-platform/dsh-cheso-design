import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const artifactsKey = 'dsh-cheso-design-artifacts';

function startClient({ fetch } = {}) {
  const element = (type, props) => ({ type, props });
  const views = new Map();
  const definitions = new Map();
  let disposeDetail;
  vm.runInNewContext(bundle, { URL, fetch, window: { __ModuleLoader__: { load({ factory }) {
    factory(() => ({
      jsx: element,
      jsxs: element,
      useEffect(setup) { disposeDetail = setup(); },
      useState(initial) { return [initial, () => {}]; },
    })).apply({
      locale: { bind: () => key => key },
      configForms: { get: () => ({}) },
      effect() {},
      slots: {
        inject(name, setup) {
          if (['plugins.bundle.config', 'plugins.detail.section', 'conversation.input.dock', 'tool.call.toolview', 'conversation.chat.turnTail'].includes(name)) return setup();
        },
        register(options, view) {
          const key = options.id ?? options.key;
          views.set(key, view);
          return () => views.delete(key);
        },
      },
      uiConversation: { events: { register(definition) { definitions.set(definition.kind, definition); } } },
    });
  } } } });
  return {
    views,
    artifacts: definitions.get(artifactsKey),
    openDetail(subject) {
      disposeDetail?.();
      assert.equal(views.get('cheso-account-config')({ subject }), null);
    },
    closeDetail() { disposeDetail?.(); },
  };
}

const resultContent = payload => [{ type: 'text', text: 'Task status\n[cheso-card]' + JSON.stringify(payload) }];
const designComponent = { rowId: 'cheso', moduleName: 'dsh-cheso-design', enabled: true };
const bundleDetail = (name, overrides = {}) => ({
  kind: 'bundle', pkg: { name, rows: [designComponent], installed: true, enabled: true, ...overrides },
});

test('each matching Cheso detail opens the account panel in its upper bundle slot', () => {
  const { views, openDetail, closeDetail } = startClient();
  openDetail(bundleDetail('dsh-cheso-design'));
  const props = { t: key => key };
  const account = views.get('dsh-cheso-design')(props);
  assert.equal(account.props.entry, 'dsh-cheso-design');
  for (const name of ['dsh-cheso-ppt', 'dsh-cheso-image', 'dsh-cheso-video', 'dsh-cheso-poster', 'dsh-cheso-future']) {
    openDetail(bundleDetail(name));
    const panel = views.get(name)(props);
    assert.equal(panel.type, account.type);
    assert.equal(panel.props.form, account.props.form);
    assert.equal(panel.props.entry, name);
    assert.equal(views.has('dsh-cheso-design'), false);
  }
  closeDetail();
  assert.equal(views.has('dsh-cheso-future'), false);
});

test('an installed Cheso bundle shows account settings while its shared Design component runs', () => {
  const { views, openDetail } = startClient();
  openDetail(bundleDetail('dsh-cheso-design', { enabled: false }));
  assert.equal(typeof views.get('dsh-cheso-design'), 'function');
  for (const subject of [
    bundleDetail('dsh-cheso-video', { installed: false }),
    bundleDetail('dsh-cheso-poster', { rows: [{ ...designComponent, enabled: false }] }),
    bundleDetail('dsh-cheso-translate', { rows: [{ ...designComponent, moduleName: 'dsh-cheso-translate' }] }),
    bundleDetail('other-design'),
  ]) {
    openDetail(subject);
    assert.equal(views.has(subject.pkg.name), false);
  }
  openDetail(bundleDetail('dsh-cheso-ppt'));
  openDetail({ kind: 'row' });
  assert.equal(views.has('dsh-cheso-ppt'), false);
});

test('requesting a new link from a Cheso chat login card retains the full package name', () => {
  const requests = [];
  const { views } = startClient({ fetch: async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ status: 'waiting' });
  } });
  const tool = views.get('cheso_login')({
    phase: 'result', t: key => key,
    block: { content: resultContent({ status: 'login_required', entry: 'dsh-cheso-video', base_url: 'https://cheso.example' }) },
  });
  const artifact = tool.type(tool.props);
  const login = artifact.type(artifact.props);
  const pending = [login.type(login.props)];
  while (pending.length) {
    const node = pending.pop();
    if (node?.type === 'button' && node.props.children === 'loginGetLink') {
      node.props.onClick();
      break;
    }
    const children = node?.props?.children;
    if (Array.isArray(children)) pending.push(...children);
    else if (children) pending.push(children);
  }
  assert.deepEqual(requests, [{ url: '/api/cheso/login', body: { action: 'start', site: 'https://cheso.example', entry: 'dsh-cheso-video' } }]);
});

test('upgrade actions stay visible at the end of the turn without artifacts or technical errors', () => {
  const { views, artifacts } = startClient();
  const site = 'https://cheso.example';
  const url = `${site}/agent/subscribe`;
  const project = `${site}/agent/project_demo`;
  function card(payload) {
    const callId = 'wait';
    const state = artifacts.start({}, { event: { type: 'tool/call', data: { callId, name: 'cheso_wait', turn: 1 } } });
    const updated = artifacts.update({ state }, { event: {
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, message: { source: { callId }, content: resultContent({
        task_id: 'plan_demo', base_url: site, upgrade_url: url, project_url: project, artifacts: [], ...payload,
      }) } },
    } });
    const turn = { status: 'closed', data: new Map([[artifactsKey, updated]]) };
    const tail = views.get(artifactsKey)({ turn, t: key => key });
    const [item] = tail.type(tail.props);
    return item.type(item.props);
  }
  for (const [status, upgrade_reason, hint] of [
    ['completed', 'conversion_quota', 'conversionUpgradeHint'],
    ['failed', 'insufficient_credits', 'creditsUpgradeHint'],
  ]) {
    const rendered = card({ status, upgrade_reason, message: 'raw technical error' });
    assert.equal(rendered.props['data-status'], upgrade_reason);
    assert.ok(JSON.stringify(rendered).includes(hint));
    assert.ok(!JSON.stringify(rendered).includes('raw technical error'));
    const [upgrade, open] = rendered.props.children.at(-1).props.children;
    assert.equal(upgrade.type, 'a');
    assert.equal(upgrade.props.children, 'upgradePlan');
    assert.equal(upgrade.props.href, url);
    assert.equal(upgrade.props.target, '_blank');
    assert.equal(open.props.href, project);
  }
  const invalid = card({ status: 'failed', upgrade_reason: 'insufficient_credits', upgrade_url: 'https://other.example/agent/subscribe' });
  assert.ok(!JSON.stringify(invalid).includes('other.example'));
});

test('only tool cards trigger upgrades, even when the final reply links to the subscription page', () => {
  const { views, artifacts } = startClient();
  assert.equal(typeof views.get('cheso_show_upgrade'), 'function');
  const site = 'https://cheso.example';
  const url = `${site}/agent/subscribe`;
  const task = { task_id: 'plan_demo', base_url: site, project_url: `${site}/agent/project_demo`, artifacts: [] };
  let state;
  function add(callId, name, payload) {
    const event = { type: 'tool/call', data: { turn: 1, name, callId } };
    assert.ok(artifacts.match(event));
    state = state ? artifacts.update({ state }, { event }) : artifacts.start({}, { event });
    const content = resultContent({ ...task, ...payload });
    state = artifacts.update({ state }, { event: {
      type: 'tool/result', surfaceOp: 'append', data: { turn: 1, message: { source: { callId }, content } },
    } });
  }
  function cards() {
    const location = artifacts.buildLocationData({ id: '1', state }, 'turn', null);
    const turn = { status: 'closed', data: new Map([[location.key, location.value]]) };
    const tail = views.get(artifactsKey)({ turn, t: key => key });
    return tail.type(tail.props).filter(Boolean).map(item => item.type(item.props));
  }
  add('create', 'cheso_create', { status: 'in_progress' });
  add('wait', 'cheso_wait', { status: 'completed', answer: '文件转换额度已用完。' });
  add('failed', 'cheso_wait', { status: 'failed', message: 'LLM error: insufficient_credits' });
  assert.equal(artifacts.match({ type: 'assistant/message', surfaceOp: 'append', data: {
    turn: 1, message: { content: [{ type: 'text', text: `无法转换，可[升级 Cheso 额度](${url})。` }] },
  } }), null);
  assert.equal(cards().length, 0);

  const upgrade = { status: 'conversion_quota', upgrade_reason: 'conversion_quota', upgrade_url: url };
  add('show', 'cheso_show_upgrade', upgrade);
  add('duplicate', 'cheso_show_upgrade', upgrade);
  const rendered = cards();
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].props['data-status'], 'conversion_quota');
  assert.equal(rendered[0].props.children.at(-1).props.children[0].props.href, url);
});

test('progress links distinguish tasks with the same ID on different sites', () => {
  const { views, artifacts } = startClient();
  const taskId = 'plan_shared';
  const sites = ['https://cheso.example', 'https://cheso.ai'];
  const projectUrls = sites.map((site, index) => `${site}/agent/project_${index}`);
  const turn = 1;
  const toolCall = callId => ({ type: 'tool/call', data: { callId, name: 'cheso_create', turn } });
  let state = artifacts.start({}, { event: toolCall('create_0') });
  for (const [index, site] of sites.entries()) {
    const callId = `create_${index}`;
    state = artifacts.update({ state }, { event: toolCall(callId) });
    state = artifacts.update({ state }, { event: {
      type: 'tool/result', surfaceOp: 'append', data: { turn, message: {
        source: { callId }, content: resultContent({
          task_id: taskId, status: 'in_progress', base_url: index === 0 ? undefined : site, project_url: projectUrls[index],
        }),
      } },
    } });
  }
  assert.equal(state.cards.size, 2);
  const dock = views.get('dsh-cheso-design-progress');
  function progressLink(site) {
    const snapshot = {
      timeline: { turns: new Map([[turn, { data: new Map([[artifactsKey, state]]) }]]) },
      legacy: { runningCalls: [{
        name: 'cheso_wait', phase: 'start', callId: 'wait', subCalls: [], turn,
        argsRaw: JSON.stringify({ task_id: taskId, task_site: site }),
      }] },
    };
    const progress = dock({ t: key => key, useChat: selector => selector(snapshot) }).props.children[0];
    return progress.type(progress.props).props.children[1]?.props.href;
  }
  assert.equal(progressLink(sites[0]), projectUrls[0]);
  assert.equal(progressLink(sites[1]), projectUrls[1]);
  assert.equal(progressLink(undefined), undefined);
});

test('the persisted stopping result keeps the existing text-only presentation', () => {
  const { views } = startClient();
  const view = views.get('cheso_stop');
  const element = view({
    phase: 'result', t: key => key,
    block: { content: resultContent({ task_id: 'plan_new', status: 'stopping', base_url: 'https://cheso.example' }) },
  });
  assert.equal(element.type(element.props), null);
});
