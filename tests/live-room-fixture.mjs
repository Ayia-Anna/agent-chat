// Opt-in only. The caller supplies an isolated client configuration or an
// authenticated temporary OpenCode loopback service. No production chat DB.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RoomStore,
  RoomScheduler,
  AdapterRegistry,
  openDatabase,
  createHttpServer,
  AgentChatMcpHandler,
} from '../packages/server/src/index.ts';
import { inviteNewSession, newSessionOptions } from '../packages/server/src/session-invites.ts';

export async function openLiveRoom(products) {
  const [flag, product, binary] = process.argv.slice(2);
  assert.ok(flag === '--live' && products.includes(product) && path.isAbsolute(binary));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-real-questions-')));
  const folder = path.join(root, 'empty');
  fs.mkdirSync(folder);
  const store = new RoomStore(openDatabase(path.join(root, 'test.sqlite')));
  const adapters = new AdapterRegistry();
  if (product === 'opencode') {
    const u = new URL(process.env.AC_TEST_ENDPOINT);
    assert.ok(u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port && u.port !== '43120');
    assert.ok(process.env.AC_TEST_AUTH);
    adapters.opencode.configure(u.origin, process.env.AC_TEST_AUTH);
  }
  store.setConnectorConfig(product, true, binary);
  store.setPreference('context', { auto: false, history: 0, tokens: 8192, dedup: true });
  const scheduler = new RoomScheduler(store, adapters, undefined, true);
  const server = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {
    port: 0,
    staticDir: process.env.AC_TEST_WEB,
  });
  const { url } = await server.listen();
  const token = randomUUID().slice(0, 6);
  const log = (...data) => console.log(product, ...data);
  const projectName = 'Temporary test ' + token;
  store.createProject('live', projectName, [folder]);
  const rooms = [];
  function createRoom(name) {
    const roomId = store.createRoom({ mode: 'live', projectName, name, budgetTotal: 6 }).id;
    rooms.push(roomId);
    return roomId;
  }
  async function api(route, body) {
    const r = await fetch(url + '/v1/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + server.bearerToken, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      redirect: 'error',
    });
    assert.ok(r.ok, 'Local HTTP ' + r.status);
    return r.json();
  }
  async function invite(roomId, name) {
    const base = {
      product,
      folders: [folder],
      projectName,
      ...store.workspaceIndex('live').projectVersions[projectName],
      title: name + ' ' + token,
      requestId: randomUUID(),
    };
    const submit = (body) => inviteNewSession(store, adapters, roomId, { ...base, ...body });
    if ((await newSessionOptions(store, adapters, roomId, product)).prepare) await submit({ prepare: true });
    const { member } = await submit({ model: process.env.AC_TEST_MODEL });
    assert.ok(member?.bindingId);
    log('created', path.basename(root), name);
    return member;
  }
  function send(member, text, deliveryMode = 'queue') {
    const sent = scheduler.sendMessage({
      roomId: member.roomId,
      mode: 'mention',
      confirmedPreview: true,
      text,
      responderMemberIds: [member.memberId],
      deliveryMode,
    });
    assert.ok(sent.ok, sent.error);
    return sent.deliveries[0].id;
  }
  async function close(error) {
    try {
      if (error) {
        console.error(
          product,
          'FAILED',
          error.name,
          error instanceof RangeError || error instanceof assert.AssertionError
            ? error.message.slice(0, 130)
            : 'unconfirmed',
        );
        for (const room of rooms) await scheduler.stopRoom(room);
        process.exitCode = 1;
      }
    } finally {
      scheduler.detach();
      await server.close();
      await scheduler.drain();
      store.db.close();
    }
  }
  return { url, product, token, folder, store, scheduler, api, log, createRoom, send, invite, close };
}
