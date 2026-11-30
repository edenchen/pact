import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .at(-1)[1].replace(/\binit\(\);\s*$/, '');

function setup({ creator = 'owner', confirm = true, deleted, error } = {}) {
  const calls = { deletes: [], confirmations: [], toasts: [], routes: [] };
  const org = { id: 'group', name: 'Morning Runners', created_by: creator };
  const elements = { app: {}, 'pact-content': {} };
  const button = { disabled: false, textContent: 'Delete Group' };
  const client = {
    from(table) {
      assert.equal(table, 'orgs');
      return {
        select() {
          return { eq(column, value) {
            assert.equal(column, 'id');
            assert.equal(value, org.id);
            return { single: async () => ({ data: org, error: null }) };
          } };
        },
        delete() {
          const filters = [];
          calls.deletes.push(filters);
          const query = {
            eq(column, value) { filters.push([column, value]); return query; },
            async select() { return { data: deleted ?? [{ id: org.id }], error }; },
          };
          return query;
        },
      };
    },
  };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { getElementById: id => elements[id] },
    confirm(message) { calls.confirmations.push(message); return confirm; },
    client, org, button, calls,
  });
  vm.runInContext(script, context);
  vm.runInContext(`
    sb = client;
    state.user = { id: 'owner' };
    state.orgs = [org, { id: 'other' }];
    _editChallenges = { pact: { org_id: 'group' }, otherPact: { org_id: 'other' } };
    showToast = (message, type) => calls.toasts.push({ message, type });
    navigate = path => calls.routes.push(path);
    renderShell = content => content;
    escapeHtml = value => String(value);
    fetchOrgDetails = async () => ({ org, challenges: [], members: [], profiles: [], checkIns: [], pactMembers: [] });
  `, context);
  return {
    calls, elements, button,
    run: code => vm.runInContext(code, context),
    remove: () => vm.runInContext("deleteGroup('group', button)", context),
  };
}

test('only the group creator sees the delete button', async () => {
  for (const [creator, visible] of [['owner', true], ['other', false]]) {
    const app = setup({ creator });
    await app.run("renderPactView('group')");
    assert.equal(app.elements['pact-content'].innerHTML.includes('Delete Group'), visible);
  }
});

test('cancel names the group and consequences without deleting anything', async () => {
  const app = setup({ confirm: false });
  await app.remove();
  assert.match(app.calls.confirmations[0], /Morning Runners/);
  assert.match(app.calls.confirmations[0], /all its pacts, and all check in history for every member/);
  assert.match(app.calls.confirmations[0], /cannot be undone/);
  assert.equal(app.calls.deletes.length, 0);
  assert.equal(app.calls.routes.length, 0);
  assert.equal(app.button.disabled, false);
  assert.equal(app.button.textContent, 'Delete Group');
});

test('calling delete directly as a member is rejected before confirmation', async () => {
  const app = setup({ creator: 'other' });
  await app.remove();
  assert.equal(app.calls.confirmations.length, 0);
  assert.equal(app.calls.deletes.length, 0);
  assert.equal(app.calls.toasts[0].type, 'error');
});

test('confirmed deletion targets the creator and returns to the dashboard', async () => {
  const app = setup();
  await app.remove();
  assert.deepEqual(app.calls.deletes, [[['id', 'group'], ['created_by', 'owner']]]);
  assert.deepEqual(app.calls.routes, ['/dashboard']);
  assert.equal(app.run('state.orgs.length'), 1);
  assert.equal(app.run('state.orgs[0].id'), 'other');
  assert.equal(app.run("'pact' in _editChallenges"), false);
  assert.equal(app.run("'otherPact' in _editChallenges"), true);
  assert.equal(app.calls.toasts[0].type, 'success');
});

test('database errors and denied deletions preserve the group and allow retry', async () => {
  for (const result of [{ deleted: [] }, { error: { message: 'Connection lost' } }]) {
    const app = setup(result);
    await app.remove();
    assert.equal(app.calls.routes.length, 0);
    assert.equal(app.calls.toasts[0].type, 'error');
    assert.equal(app.run('state.orgs.length'), 2);
    assert.equal(app.button.disabled, false);
    assert.equal(app.button.textContent, 'Delete Group');
  }
});

test('a pending deletion cannot be submitted twice', async () => {
  const app = setup();
  await Promise.all([app.remove(), app.remove()]);
  assert.equal(app.calls.deletes.length, 1);
});

test('demo group deletion removes its dependent data while preserving other groups', async () => {
  const app = setup();
  app.run('sb = createDemoClient(); state.user = { id: "demo-user-1" };');
  await app.run("deleteGroup('org-1', button)");
  assert.equal(app.calls.toasts[0].type, 'success');
  for (const [table, column, value] of [
    ['orgs', 'id', 'org-1'],
    ['org_members', 'org_id', 'org-1'],
    ['challenges', 'org_id', 'org-1'],
    ['check_ins', 'challenge_id', 'ch-1'],
  ]) {
    const result = await app.run(`sb.from('${table}').select('*').eq('${column}', '${value}')`);
    assert.equal(result.data.length, 0, table);
  }
  const remaining = await app.run("sb.from('orgs').select('*')");
  assert.equal(remaining.data.length, 2);
});
