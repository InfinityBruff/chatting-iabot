// Run with Node 22: node scripts/check-chat-performance.mjs
// All HTTP-shaped calls run in process against the fixture below.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createLiveHandler } from '../supabase/functions/bruff-live/handler.js';
import { createHistoryReader } from '../src/history-reader.js';
import { createInboxWindow } from '../src/inbox-window.js';
import { pageReadBackground, pageReadPriority, liveReadArgs, scheduleLiveRead } from '../src/live-read-priority.js';
import { createReadScheduler } from '../src/live-read-scheduler.js';
import { createPageLoader } from '../src/page-loader.js';
import { createFanSectionDemand, fanRecordPriority, fanSectionNeedsRead } from '../src/fan-record-state.js';
import { scrollAheadDistance } from '../src/scroll-prefetch.js';
import { captureThreadAnchor, nearHistoryStart, restoreThreadAnchor } from '../src/thread-scroll.js';

const workspace = '10000000-0000-4000-8000-000000000001';
const authOrigin = 'https://auth.fixture.invalid';
const providerOrigin = 'https://api.ofmapi.com'; // Handler URL matched by the in-process fixture.
const models = [25, 70, 120].map((delayMs, index) => ({
  id: `20000000-0000-4000-8000-00000000000${index + 1}`,
  name: `Modelo ficticia ${index + 1}`,
  binding: `acct_fixture_${index + 1}`,
  delayMs,
  spend: (index + 1) * 10,
}));
const fan = '101'; // Intentionally identical IDs on all three accounts.
const rpcDelayMs = 3;
const now = () => performance.now();
const round = number => Math.round(number * 10) / 10;
const date = index => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
const json = (value, status = 200) => Response.json(value, {status});
const rows = (first, count, make) => Array.from({length: count}, (_, index) => make(first + index));

function createFixture() {
  const providerCalls = [], receipts = new Map(), transport = [];
  const byBinding = new Map(models.map(model => [model.binding, model]));
  const handler = createLiveHandler({
    url: authOrigin,
    anonKey: 'fixture-anon',
    serviceKey: 'fixture-service',
    providerKey: 'fixture-provider',
    writeEnabled: true,
    readSlotEnabled: true,
    fetcher: async (rawUrl, options) => {
      const url = new URL(rawUrl);
      const method = options.method || 'GET';
      if (url.origin === authOrigin) {
        transport.push({kind: 'auth or RPC', delayMs: rpcDelayMs});
        await delay(rpcDelayMs, undefined, {signal: options.signal});
        if (url.pathname === '/auth/v1/user') {
          assert.equal(options.headers.Authorization, 'Bearer fixture-session');
          return json({id: 'fixture-worker', email_confirmed_at: date(0)});
        }
        const input = JSON.parse(options.body);
        if (input.w && input.w !== workspace) return json({}, 403);
        const account = models.find(model => model.id === input.c);
        switch (url.pathname.split('/').at(-1)) {
          case 'bruff_live_authorize': return account ? json(account.binding) : json({}, 403);
          case 'bruff_message_read_context': return account?.binding === input.expected_binding
            ? json({binding: account.binding, authors: Object.fromEntries(input.ids.map(id => [id, 'Operador ficticio']))})
            : json({}, 403);
          case 'bruff_message_read_turn': return json({allowed: true, lease: input.lease_id, gateChecked: true});
          case 'bruff_provider_read_slot': return json({allowed: true, lease: input.lease_id});
          case 'bruff_provider_read_gate': return json({allowed: true});
          case 'bruff_chat_screen': return json({allowed: true, blocked: false});
          case 'bruff_message_begin': return json({name: 'Operador ficticio', messageId: receipts.get(input.request_id) ?? null});
          case 'bruff_message_finish':
            assert.equal(options.headers.Authorization, 'Bearer fixture-service');
            receipts.set(input.request_id, input.message_id);
            return json(null);
          default: assert.fail(`Unmodelled RPC: ${url.pathname}`);
        }
      }

      assert.equal(url.origin, providerOrigin, `Unmodelled origin: ${url.origin}`);
      assert.equal(options.headers.Authorization, 'Bearer fixture-provider');
      const [, version, accounts, binding, ...parts] = url.pathname.split('/');
      assert.deepEqual([version, accounts], ['v1', 'accounts']);
      const account = byBinding.get(binding), path = parts.join('/'), cursor = url.searchParams.get('cursor');
      assert.ok(account);
      providerCalls.push({binding, method, path, cursor});
      transport.push({kind: 'provider', delayMs: account.delayMs});
      await delay(account.delayMs, undefined, {signal: options.signal});

      if (method === 'GET' && path === 'inbox') {
        const first = {null: 101, [`${binding}-inbox-2`]: 121, [`${binding}-inbox-3`]: 141}[cursor];
        assert.ok(first, 'Inbox cursor must come from this model');
        return json({
          conversations: rows(first, 20, id => ({userId: String(id), name: `${account.name}, fan ${id}`, lastMessage: 'Vista ficticia', lastMessageTime: date(id)})),
          hasMore: first < 141,
          cursor: first < 141 ? `${binding}-inbox-${first === 101 ? 2 : 3}` : null,
        });
      }
      if (method === 'GET' && path === `conversations/${fan}`) {
        const first = {null: 25, [`${binding}-history-2`]: 13, [`${binding}-history-3`]: 1}[cursor];
        assert.ok(first, 'History cursor must come from this model');
        return json({
          messages: rows(first, 12, id => ({id: String(id), text: `${account.name}, mensaje ${id}`, isFromMe: id % 2 === 0, createdAt: date(id)})),
          hasMore: first > 1,
          cursor: first > 1 ? `${binding}-history-${first === 25 ? 2 : 3}` : null,
        });
      }
      if (method === 'GET' && path === `user/${fan}`) return json({id: fan, name: `${account.name}, ficha`, subscribedBy: true});
      if (method === 'GET' && path === 'fans/spend') {
        assert.equal(url.searchParams.get('ids'), fan);
        return json({fans: [{fanId: fan, available: true, total: account.spend}]});
      }
      if (method === 'POST' && path === `conversations/${fan}/messages`) {
        assert.match(options.headers['Idempotency-Key'], /^bruff-/);
        assert.equal(JSON.parse(options.body).text, `${account.name}, envío ficticio`);
        return json({id: String(900 + account.spend), createdAt: date(37)});
      }
      assert.fail(`Unmodelled operation: ${method} ${path}`);
    },
  });
  return {handler, providerCalls, transport};
}

function waitFor(read, subscribe, predicate, label) {
  if (predicate(read())) return Promise.resolve(read());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {unsubscribe(); reject(Error(`Timeout: ${label}`));}, 5000);
    const unsubscribe = subscribe(() => {
      const snapshot = read();
      if (!predicate(snapshot)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(snapshot);
    });
  });
}

function threadViewport(messages) {
  let nodes = [];
  const element = {
    scrollTop: 60, scrollHeight: 0, clientHeight: 430,
    getBoundingClientRect: () => ({top: 0}),
    querySelectorAll: () => nodes,
  };
  const render = messages => {
    let offset = 0;
    nodes = [...messages].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(message => {
      const top = offset, height = 42 + Number(message.id) % 4 * 18;
      offset += height;
      return {dataset: {messageId: message.id}, getBoundingClientRect: () => ({top: top - element.scrollTop, bottom: top + height - element.scrollTop})};
    });
    element.scrollHeight = offset;
  };
  render(messages);
  return {element, render};
}

async function checkModel(model) {
  const {handler, providerCalls, transport} = createFixture();
  const scheduler = createReadScheduler({backgroundIdle: 4000, startupGrace: 1500, maxConcurrent: 2, now});
  const calls = [], steps = [];
  const measure = async (action, run) => {
    const start = now();
    const value = await run();
    steps.push({action, elapsedMs: round(now() - start)});
    return value;
  };
  const request = (operation, args = {}, options = {}) => {
    const requestedAt = now();
    const body = liveReadArgs(operation, args, options);
    return scheduleLiveRead(scheduler, operation, async () => {
      const startedAt = now();
      options.onStart?.();
      const response = await handler(new Request('https://edge.fixture.invalid', {
        method: 'POST', signal: options.signal,
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer fixture-session'},
        body: JSON.stringify({workspace_id: workspace, creator_id: model.id, operation, ...body}),
      }));
      const value = await response.json();
      calls.push({operation, cursor: args.cursor ?? null, priority: options.priority ?? null, queueMs: round(startedAt - requestedAt), localHandlerMs: round(now() - startedAt), status: response.status});
      if (!response.ok) throw Object.assign(Error(value.error ?? 'Fixture request failed'), {status: response.status});
      return value;
    }, options, body);
  };
  function pageRead(operation, args) {
    return (cursor, background, active, onStart, preparing, signal, readOptions) => {
      const priority = pageReadPriority(operation, {cursor, background, preparing, priority: readOptions?.priority});
      const isBackground = pageReadBackground(operation, {cursor, background, priority});
      return request(operation, {...args, ...(cursor ? {cursor} : {}), ...(isBackground ? {background: true} : {})}, {priority, active, onStart, signal});
    };
  }

  const inbox = createPageLoader({now, field: 'conversations', retain: true, cancelReads: true, read: pageRead('inbox', {fast: true})});
  const inboxInput = () => ({...inbox.getSnapshot(), rows: inbox.getSnapshot().result?.data.conversations ?? []});
  const inboxWindow = createInboxWindow({load: inbox.load, initial: inboxInput()});
  const unsubscribeInbox = inbox.subscribe(() => {inboxWindow.setInput(inboxInput()); inboxWindow.commit();});
  const visibleFans = () => inboxInput().rows.slice(0, inboxWindow.getSnapshot().visibleLimit);
  const history = createHistoryReader({read: pageRead('messages', {conversation_id: fan}), now});
  const thread = createPageLoader({now, field: 'messages', retain: true, cancelReads: true, read: history.read, write: value => history.prepare(value)});
  const waitInbox = count => waitFor(inboxWindow.getSnapshot, inboxWindow.subscribe, state => !state.pending && visibleFans().length >= count, `inbox ${count}`);
  try {
    await measure('inbox visible, two native pages', async () => {
      inboxWindow.start();
      inboxWindow.commit();
      inbox.start();
      await waitInbox(40);
    });
    assert.equal(visibleFans().length, 40);
    assert.equal(visibleFans()[0].name, `${model.name}, fan ${fan}`);
    assert.equal(providerCalls.filter(call => call.path === 'inbox').length, 2);

    const demand = createFanSectionDemand();
    demand.set('profile', 'summary', true);
    demand.set('spend', 'spend', true);
    const loadDetail = (kind, operation) => measure(`fan ${kind}`, () => {
      assert.ok(demand.has(kind) && fanSectionNeedsRead(null, null));
      return request(operation, {conversation_id: fan}, {priority: fanRecordPriority(kind)});
    });
    const first = await measure('selected conversation opens', async () => {
      history.start();
      thread.start();
      return waitFor(thread.getSnapshot, thread.subscribe, state => state.result, 'thread head');
    });
    assert.equal(first.result.data.messages.length, 12);
    assert.ok(first.result.data.messages.every(message => message.text.startsWith(model.name + ',')));
    const profile = loadDetail('profile', 'fan_profile');
    const spend = loadDetail('spend', 'fan_spend');
    const moreInbox = measure('scroll down reveals next 15 chats', async () => {
      const viewport = 500, scrollHeight = visibleFans().length * 56, scrollTop = 1400;
      assert.ok(scrollTop > 0 && scrollHeight - scrollTop - viewport < scrollAheadDistance({viewport, latencyMs: inbox.getSnapshot().latencyMs}));
      assert.equal(inboxWindow.loadMore(), true);
      assert.equal(inboxWindow.loadMore(), false, 'One scroll gesture must not enqueue twice');
      inboxWindow.commit();
      await waitInbox(55);
      assert.equal(visibleFans().length, 55);
      assert.equal(inboxInput().rows.length, 60);
      assert.equal(providerCalls.filter(call => call.path === 'inbox').length, 3);
    });

    const viewport = threadViewport(first.result.data.messages);
    const loadOlder = async expected => {
      const before = captureThreadAnchor(viewport.element);
      const state = thread.getSnapshot();
      assert.ok(nearHistoryStart(viewport.element, scrollAheadDistance({kind: 'history', viewport: viewport.element.clientHeight, latencyMs: state.latencyMs})));
      assert.equal(await thread.load(state.result.data.cursor), true);
      const messages = thread.getSnapshot().result.data.messages;
      viewport.render(messages);
      restoreThreadAnchor(viewport.element, before);
      const after = captureThreadAnchor(viewport.element);
      assert.deepEqual({id: after.id, offset: after.offset}, {id: before.id, offset: before.offset});
      assert.equal(messages.length, expected);
      assert.equal(new Set(messages.map(message => message.id)).size, expected);
    };
    await measure('scroll up, history cursor on demand', () => loadOlder(24));
    const [profileResult, spendResult] = await Promise.all([profile, spend, moreInbox]);
    assert.equal(profileResult.data.name, `${model.name}, ficha`);
    assert.equal(spendResult.data.total, model.spend);

    const beforeBuffered = providerCalls.length;
    await measure('scroll down reveals five buffered chats', async () => {
      assert.equal(inboxWindow.loadMore(), true);
      inboxWindow.commit();
      await waitInbox(60);
      assert.equal(visibleFans().length, 60);
      assert.equal(inboxWindow.getSnapshot().hasMore, false);
    });
    assert.equal(providerCalls.length, beforeBuffered, 'Buffered chats must not repeat the provider request');

    await measure('wait for scheduled history read-ahead', () => waitFor(history.getSnapshot, history.subscribe, status => status === 'ready', 'history preload'));
    viewport.element.scrollTop = 60;
    const beforeWarm = providerCalls.length;
    await measure('scroll up, consume prepared history page', () => loadOlder(36));
    assert.equal(providerCalls.length, beforeWarm, 'Prepared history must not repeat a provider call');
    assert.equal(thread.getSnapshot().result.data.hasMore, false);
    assert.equal(providerCalls.filter(call => call.path === `conversations/${fan}`).length, 3);

    // A fresh/foreign scope cannot consume a ticket from this model. Both the
    // valid send and its idempotent replay use the real handler with fake HTTP.
    const beforeWrite = providerCalls.length;
    const prepared = await measure('prepare review ticket', () => request('prepare_send', {conversation_id: fan, text: `${model.name}, envío ficticio`, attachments: []}));
    const ticket = prepared.data.ticket;
    assert.equal(providerCalls.length, beforeWrite, 'Preparation must not send');
    const differentModel = models.find(other => other !== model);
    await assert.rejects(request('send_message', {ticket, creator_id: differentModel.id}), {status: 400});
    const sent = await measure('confirm simulated send', () => request('send_message', {ticket}));
    const replay = await measure('simulated replay, existing receipt', () => request('send_message', {ticket}));
    assert.equal(sent.data.status, 'sent');
    assert.equal(String(sent.data.id), String(replay.data.id));
    assert.equal(providerCalls.filter(call => call.method === 'POST').length, 1);
    await assert.rejects(request('inbox', {workspace_id: '10000000-0000-4000-8000-000000000099', fast: true}), {status: 403});
    assert.ok(providerCalls.every(call => call.binding === model.binding));

    return {
      model: model.name,
      steps,
      readsAndWrites: calls,
      fixtureTransport: Object.fromEntries(['auth or RPC', 'provider'].map(kind => {
        const values = transport.filter(call => call.kind === kind);
        return [kind, {calls: values.length, configuredDelayPerCallMs: values[0]?.delayMs ?? 0}];
      })),
      simulatedProviderPosts: providerCalls.filter(call => call.method === 'POST').length,
    };
  } finally {
    unsubscribeInbox();
    inboxWindow.stop();
    inbox.stop();
    history.stop();
    thread.stop();
  }
}

async function checkIncomingPoll(arrivedAtMs) {
  // The active messages interval comes from useLivePage.js. Advance a virtual
  // clock so inbox activity and actual timers don't affect this check.
  const intervalMs = 5000, timers = new Map();
  let at = 0, visibleAtMs = null;
  const loader = createPageLoader({
    field: 'messages', retain: true, pollInterval: intervalMs, now: () => at,
    schedule(fn, wait) {const key = Symbol(); timers.set(key, {fn, at: at + wait}); return key;},
    cancel: key => timers.delete(key),
    async read() {
      const messages = [{id: '1', text: 'Inicio ficticio', isFromMe: true}];
      if (at >= arrivedAtMs) messages.push({id: '2', text: 'Respuesta ficticia', isFromMe: false});
      return {data: {messages, hasMore: false, cursor: null}};
    },
  });
  const unsubscribe = loader.subscribe(() => {
    if (loader.getSnapshot().result?.data.messages.some(message => message.id === '2')) visibleAtMs ??= at;
  });
  try {
    loader.start();
    await Promise.resolve();
    assert.equal(loader.getSnapshot().result.data.messages.length, 1);
    assert.equal(timers.size, 1);
    const [key, next] = timers.entries().next().value;
    timers.delete(key);
    assert.equal(next.at, intervalMs);
    assert.equal(visibleAtMs, null);
    at = next.at;
    await next.fn();
    assert.equal(visibleAtMs, intervalMs);
    return {intervalMs, arrivedAtMs, visibleAtMs, waitUntilPollMs: visibleAtMs - arrivedAtMs};
  } finally {
    unsubscribe();
    loader.stop();
  }
}

const results = [];
for (const model of models) results.push(await checkModel(model));
console.log(JSON.stringify({
  scenario: 'Three fictional model accounts, isolated in-process HTTP fixtures, synthetic viewport',
  timing: 'Elapsed and queue values use the local monotonic clock. Handler intervals include the configured fixture delays. No browser rendering, external transport or production latency is measured.',
  outwardNetworkCalls: 0,
  incomingMessages: {clock: 'virtual', fixtureTransportMs: 0, cases: [await checkIncomingPoll(1), await checkIncomingPoll(4999)]},
  results,
}, null, 2));
