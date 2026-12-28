import assert from 'node:assert/strict';
import http from 'node:http';
import { test, type TestContext } from 'node:test';
import { OpenCodeAdapter } from '../packages/server/src/adapters/opencode.ts';

const directory = 'E:/源目录/组 & 库';
const input = { title: '新对话', projectName: '同名项目', folders: [directory] };

async function fixture(t: TestContext) {
  const options = {
    scratch: false, legacy: false, root: directory, canonical: directory,
    unexpectedProject: false, unexpectedModel: false, reject: false, otherClone: false,
  };
  const requests: string[] = [];
  const sessions: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url!, 'http://127.0.0.1');
    const route = req.method + ' ' + url.pathname;
    requests.push(route);
    const reply = (body: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(body));
    if (req.headers.authorization !== 'Basic test-token') return reply({}, 401);
    if (route === 'GET /api/model') return reply({ data: [
      { providerID: 'provider', id: 'org/model', variants: [{ id: 'medium' }, { id: 'high' }] },
      { providerID: 'provider', id: 'hidden', enabled: false },
    ] });
    if (route === 'POST /api/experimental/location/scratch')
      return options.scratch ? reply({ directory: 'E:/scratch/test' }) : reply({}, 403);
    if (route === 'GET /api/location') {
      if (options.legacy) return reply({}, 404);
      const selected = url.searchParams.get('location[directory]');
      return reply({ directory: selected, project: {
        id: 'p', directory: options.root, canonical: options.canonical,
      } });
    }
    if (route === 'GET /api/project')
      return reply([{ id: 'other', name: input.projectName, canonical: 'E:/unrelated' },
        { id: 'p', name: '已有项目', canonical: options.otherClone ? 'E:/other-clone' : options.canonical }]);
    if (route === 'GET /api/session') return reply({ data: sessions });
    if (route === 'POST /api/session') {
      if (options.reject) return reply({ detail: 'private body' }, 500);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      data.projectID = options.scratch ? 'scratch-test' : options.unexpectedProject ? 'wrong-id' : 'p';
      if (options.unexpectedModel) delete data.model;
      sessions.push(data);
      return reply({ data });
    }
    return reply({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const { port } = server.address() as { port: number };
  const client = new OpenCodeAdapter({ baseUrl: 'http://127.0.0.1:' + port, authHeader: 'Basic test-token' });
  return { requests, sessions, options, client };
}

test('OpenCode resolves an exact root and creates an empty session with the chosen model and variant', async t => {
  const { requests, sessions, options, client } = await fixture(t);
  const [option, disabled] = await client.creationModels();
  assert.equal(disabled, undefined);
  assert.equal(option.id, 'provider/org/model');
  assert.deepEqual(option.efforts, ['medium', 'high']);
  options.root = directory.toLowerCase() + '/';
  const result = await client.createSession({ ...input, model: option.id, effort: 'high' });
  assert.deepEqual(requests, ['GET /api/model', 'GET /api/location', 'GET /api/project', 'POST /api/session']);
  assert.match(result.nativeSessionId, /^ses_/);
  assert.deepEqual(sessions[0], {
    id: result.nativeSessionId, title: input.title, projectID: 'p', location: { directory },
    model: { providerID: 'provider', id: 'org/model', variant: 'high' },
  });
  assert.equal(result.model, option.id);
  assert.equal(result.effort, 'high');
  assert.equal(result.projectPath, directory);
  assert.deepEqual(await client.discover(directory), [result]);
  assert.deepEqual(await client.discover('E:/unrelated'), []);
});

test('OpenCode default uses scratch when available, otherwise an explicit internal project', async t => {
  const { requests, options, client } = await fixture(t);
  const defaults = { ...input, folders: [], defaultDirectory: 'E:/internal' };
  options.scratch = true;
  const scratch = await client.createSession(defaults);
  assert.equal(scratch.projectPath, 'E:/scratch/test');
  assert.deepEqual(requests, ['POST /api/experimental/location/scratch', 'POST /api/session']);
  options.scratch = false;
  options.root = options.canonical = defaults.defaultDirectory;
  const internal = await client.createSession(defaults);
  assert.equal(internal.projectPath, defaults.defaultDirectory);
  assert.notEqual(scratch.nativeSessionId, internal.nativeSessionId);
});

test('OpenCode rejects multiple roots, repo subdirectories and other canonical checkouts before creating', async t => {
  const { requests, client, options } = await fixture(t);
  await assert.rejects(client.createSession({ ...input, folders: [directory, 'E:/second'] }), /一个源文件夹/);
  await assert.rejects(client.createSession({ ...input, effort: 'high' }), /模型/);
  assert.equal(requests.length, 0);
  options.root = 'E:/源目录';
  await assert.rejects(client.createSession(input), /根目录/);
  options.root = directory;
  options.canonical = 'E:/other-clone';
  await assert.rejects(client.createSession(input), /根目录/);
  options.canonical = directory;
  options.otherClone = true;
  await assert.rejects(client.createSession(input), /无法确认/);
  assert.deepEqual(requests, ['GET /api/location', 'GET /api/location', 'GET /api/location', 'GET /api/project']);
});

test('Older OpenCode only reuses an exact canonical match, regardless of title', async t => {
  const { client, options, sessions } = await fixture(t);
  options.legacy = true;
  await client.createSession(input);
  options.canonical = 'E:/other';
  await assert.rejects(client.createSession(input), /无法确认/);
  assert.equal(sessions.length, 1);
});

test('OpenCode does not return a binding or retry when native results differ or fail', async t => {
  const { client, options, requests } = await fixture(t);
  options.unexpectedProject = true;
  await assert.rejects(client.createSession(input), /未入群/);
  options.unexpectedProject = false;
  options.unexpectedModel = true;
  await assert.rejects(client.createSession({ ...input, model: 'org/model' }), /未入群/);
  options.reject = true;
  await assert.rejects(client.createSession(input), /原生端核对 500$/);
  assert.equal(requests.filter(entry => entry.startsWith('POST')).length, 3);
});
