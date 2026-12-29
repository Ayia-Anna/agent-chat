import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AdapterRegistry, openDatabase, RoomScheduler, RoomStore } from '../packages/server/src/index.ts';
import { answerInteraction, listInteractions } from '../packages/server/src/interactions.ts';
import type { syncOpenCodeQuestions } from '../packages/server/src/adapters/opencode-questions.ts';

const source = { messageID: 'msg_own', id: 'tool-test' };
const sessionId = 'ses_current';
const form = {
  id: 'frm_1',
  sessionID: sessionId,
  title: 'Options',
  metadata: { kind: 'plugin', tool: source },
  fields: [{ key: 'ok', type: 'boolean', required: true }],
};
async function fixture(t: TestContext) {
  const db = openDatabase(':memory:'),
    store = new RoomStore(db),
    adapters = new AdapterRegistry(),
    scheduler = new RoomScheduler(store, adapters);
  const roomId = store.createRoom({ name: 'test', mode: 'live', projectName: '', budgetTotal: 3 }).id;
  const binding = store.upsertBinding({
    product: 'opencode',
    surface: 'test',
    nativeSessionId: sessionId,
    projectPath: process.cwd(),
    nativeTitle: 'OpenCode',
    displayName: 'test',
    origin: 'original',
    onlineState: 'auto_reply',
    isDemo: false,
    capabilities: {
      discover: 'list',
      deliver: 'http_v2',
      wake: 'unverified',
      reply: 'http_poll',
      stream: false,
      cancel: 'queue_only',
      idempotentSend: true,
      toolIsolation: 'host_policy',
    },
  });
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = store.listMembers(roomId).find((m) => m.bindingId)!;
  adapters.opencode.submit = async ({ deliveryId }) => ({
    state: 'accepted',
    nativeRequestId: 'msg_' + deliveryId,
  });
  const sent = scheduler.sendMessage({
    roomId,
    mode: 'mention',
    text: 'test',
    responderMemberIds: [member.memberId],
  });
  assert.ok(sent.ok, sent.error);
  await scheduler.drain();
  const id = sent.deliveries![0].id;
  const entries: Parameters<typeof syncOpenCodeQuestions>[3] = [
    {
      type: 'assistant',
      id: source.messageID,
      content: [{ type: 'tool', id: source.id, name: 'test', state: { status: 'running' } }],
    },
    { type: 'user', id: 'msg_' + id },
  ];
  const pending = () => listInteractions(store, roomId);

  t.after(() => {
    scheduler.detach();
    db.close();
  });
  const forms: unknown[] = [];
  const replies: { url: string; method: string; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const pathname = new URL(url).pathname;
    const path = pathname.slice(('/api/session/' + sessionId + '/').length);
    if (!pathname.startsWith('/api/session/' + sessionId + '/')) throw Error('wrong session');
    if (path === 'inbox' || path === 'permission') return Response.json({ data: [] });
    if (path === 'message') return Response.json({ data: entries });
    if (path === 'form') return Response.json({ data: forms });
    replies.push({
      url: path,
      method: String(opts.method),
      body: opts.body ? JSON.parse(String(opts.body)) : null,
    });
    return new Response(null, { status: 204 });
  });
  return {
    entries,
    forms,
    replies,
    pending,
    sync: () => scheduler.pollNativeReplies(),
    send: (id: string, answers: Record<string, string[]>) => answerInteraction(store, id, { answers }),
    skip: (id: string) => answerInteraction(store, id, { skip: true }),
  };
}

test('OpenCode converts typed values, applies conditions to labels and omits inactive or optional fields', async (t) => {
  const { forms, replies, pending, sync, send } = await fixture(t);
  forms.push({
    ...form,
    fields: [
      {
        key: 'choice',
        type: 'string',
        minLength: 6,
        required: true,
        options: [{ value: 'manual', label: '手动' }],
      },
      {
        key: 'confirm',
        type: 'boolean',
        required: true,
        when: [{ key: 'choice', op: 'eq', value: 'manual' }],
      },
      {
        key: 'count',
        type: 'integer',
        required: true,
        minimum: 1,
        maximum: 5,
        when: [{ key: 'confirm', op: 'eq', value: false }],
      },
      { key: 'scale', type: 'number', required: true, when: [{ key: 'count', op: 'eq', value: 2 }] },
      {
        key: 'modes',
        type: 'multiselect',
        required: true,
        minItems: 1,
        maxItems: 1,
        options: [
          { label: '桌面', value: 'desktop' },
          { label: '手机', value: 'mobile' },
        ],
      },
      {
        key: 'email',
        type: 'string',
        format: 'email',
        required: true,
        when: [{ key: 'modes', op: 'neq', value: 'mobile' }],
      },
      {
        key: 'link',
        type: 'string',
        format: 'uri',
        required: true,
        when: [{ key: 'confirm', op: 'eq', value: true }],
      },
      {
        key: 'about',
        type: 'string',
        required: true,
        when: [{ key: 'link', op: 'neq', value: 'https://example.org' }],
      },
      { key: 'date', type: 'string', format: 'date', default: '2026-01-01' },
    ],
  });
  await sync();
  const [q] = pending();
  assert.equal(q.kind, 'question');
  assert.equal(q.questions[1].when?.[0].value, '手动');
  assert.equal(q.questions[4].maxItems, 1);
  assert.equal(q.questions[6].inputType, 'url');
  assert.equal(q.questions[8].optional, true);
  assert.equal(replies.length, 0);
  const answer = {
    choice: ['手动'],
    confirm: ['否'],
    count: ['2.0'],
    scale: ['0.25'],
    modes: ['桌面'],
    email: ['local@example.org'],
    link: [],
    about: [],
    date: [],
  };
  for (const invalid of [
    { count: ['2.5'] },
    { count: ['8'] },
    { modes: ['手机', '桌面'] },
    { email: ['bad'] },
    { link: ['https://example.org'] },
    { about: ['stale'] },
    { date: ['2026-02-30'] },
  ]) {
    assert.throws(() => send(q.id, { ...answer, ...invalid }));
  }
  assert.ok(send(q.id, answer));
  await sync();
  assert.deepEqual(replies, [
    {
      url: 'form/frm_1/reply',
      method: 'POST',
      body: {
        answer: {
          choice: 'manual',
          confirm: false,
          count: 2,
          scale: 0.25,
          modes: ['desktop'],
          email: 'local@example.org',
        },
      },
    },
  ]);
});

test('OpenCode presents both provider dialogs for an unambiguous active web search', async (t) => {
  const { forms, entries, pending, replies, sync, send } = await fixture(t);
  const search = {
    ...form,
    metadata: { kind: 'websearch.provider' },
    fields: [
      { key: 'choice', type: 'string', required: true, options: [{ label: '选择提供商', value: 'choose' }] },
    ],
  };
  forms.push(search);
  await sync();
  assert.deepEqual(pending(), []);
  const tool = entries[0].content![0];
  tool.name = 'websearch';
  entries[0].content!.push({ ...tool, id: 'other' });
  await sync();
  assert.deepEqual(pending(), []);
  entries[0].content!.pop();
  await sync();
  assert.ok(send(pending()[0].id, { choice: ['选择提供商'] }));
  await sync();
  forms[0] = {
    ...search,
    id: 'frm_next',
    fields: [
      { key: 'provider', type: 'string', required: true, options: [{ label: 'Search A', value: 'a' }] },
    ],
  };
  tool.name = 'execute';
  tool.state!.metadata = { toolCalls: [{ tool: 'websearch', status: 'running' }] };
  await sync();
  assert.ok(send(pending()[0].id, { provider: ['Search A'] }));
  await sync();
  assert.deepEqual(
    replies.map((r) => r.body),
    [{ answer: { choice: 'choose' } }, { answer: { provider: 'a' } }],
  );
});

test('OpenCode ignores global, cross-session and mismatched tools and expires stale answers', async (t) => {
  const { forms, entries, pending, replies, sync, send } = await fixture(t);
  forms.push(
    { ...form, sessionID: 'global' },
    { ...form, sessionID: 'ses_other' },
    { ...form, metadata: { tool: { ...source, id: 'other' } } },
    { ...form, metadata: { tool: { ...source, messageID: 'foreign' } } },
  );
  await sync();
  assert.deepEqual(pending(), []);
  const choice = (value: string) => ({
    ...form,
    fields: [{ key: 'q', type: 'string', options: [{ label: 'choice', value }] }],
  });
  forms.push(choice('one'));
  await sync();
  const [old] = pending();
  assert.ok(send(old.id, { q: ['choice'] }));
  forms[forms.length - 1] = choice('changed');
  await sync();
  assert.deepEqual(replies, []);
  const [current] = pending();
  assert.notEqual(current.id, old.id);
  entries[0].content![0].state!.status = 'completed';
  await sync();
  assert.deepEqual(pending(), []);
  assert.equal(send(current.id, { q: ['choice'] }), false);
});

test('OpenCode keeps external and hidden fields in the native app and skips only the chosen request', async (t) => {
  const { forms, pending, replies, sync, skip } = await fixture(t);
  forms.push(
    { ...form, fields: [{ key: 'auth', type: 'external', url: 'https://example.invalid/' }] },
    {
      ...form,
      id: 'frm_hidden',
      fields: [{ key: 'hidden', type: 'string', hidden: true, default: 'not on the card' }],
    },
    { ...form, id: 'frm_skip' },
  );
  await sync();
  const cards = pending();
  assert.deepEqual(
    cards.map((c) => c.kind),
    ['external', 'external', 'question'],
  );
  assert.ok(!JSON.stringify(cards).includes('example.invalid'));
  assert.ok(!JSON.stringify(cards).includes('not on the card'));
  assert.ok(skip(cards[2].id));
  await sync();
  assert.deepEqual(replies, [{ url: 'form/frm_skip', method: 'DELETE', body: null }]);
});
