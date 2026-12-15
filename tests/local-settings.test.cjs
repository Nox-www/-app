// Run with node --test tests/local-settings.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');

function load(name, modules = {}) {
  const { outputText } = ts.transpileModule(readFileSync('src/core/database/' + name + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, id => {
    if (!(id in modules)) throw Error('Missing stub ' + id);
    return modules[id];
  });
  return exports;
}

const localSettings = load('localSettings');
const ai = 'ext-ai-coach::ai_coach_settings_v1';
const dav = '__sync__::webdav_config';
const id = '__core__::device_id';
const cursor = '__sync__::sync_state';
const media = 'ext-miraa-studio::ep:123';
const mirror = 'ext-miraa-studio::prefs';

function simulateImport(existing, incoming) {
  const txn = {
    getFirstAsync: async (sql, [plugin, key]) => {
      const value = existing[plugin + '::' + key];
      return value === undefined ? null : { json_value: JSON.stringify(value) };
    },
    runAsync: async (sql, [plugin, key, json]) => {
      assert.match(sql, /INSERT OR REPLACE INTO plugin_kv/);
      existing[plugin + '::' + key] = JSON.parse(json);
    },
  };
  const repository = load('userCenterRepository', {
    './localSettings': localSettings,
    './schema': { withExclusiveTransaction: fn => fn(txn) },
    './PluginKVStore': {},
    'react-native': {},
  });
  return repository.importFullPersonalBackupJson(JSON.stringify({
    format: 'parro_full_backup_v1',
    plugin_kv: Object.entries(incoming).map(([record, value]) => {
      const [plugin_id, key] = record.split('::');
      return { plugin_id, key, json_value: JSON.stringify(value) };
    }),
  }));
}

test('sync excludes credential-bearing variants and device identity, keeps episodes', () => {
  for (const key of [ai, dav, id, cursor, mirror, 'user_center::api_key_vault_v1', 'user_center::skill_cloud_config_v1']) {
    assert.ok(localSettings.isLocalSetting(...key.split('::')), key);
  }
  assert.equal(localSettings.isLocalSetting(...media.split('::')), false);
});

test('restore does not replace existing connections with changed or empty credentials', async () => {
  const local = {
    [ai]: { apiKey: 'local', baseUrl: 'local-url' },
    [dav]: { password: 'local', username: 'user', remoteDir: 'remote' },
    [mirror]: { ai: { apiKey: 'local' } },
    [id]: 'this-tablet',
    [cursor]: { lastPushedSeq: 13 },
  };
  const before = structuredClone(local);
  const counts = await simulateImport(local, {
    [ai]: { apiKey: 'foreign', baseUrl: 'different' },
    [dav]: { password: '' },
    [mirror]: { ai: {} },
    [id]: 'other-device',
    [cursor]: { lastPushedSeq: 1000 },
    [media]: { title: 'Video' },
  });
  assert.equal(counts.kv, 1);
  assert.deepEqual(local, { ...before, [media]: { title: 'Video' } });
});

test('restore allows migrating saved connections onto a clean installation', async () => {
  const local = { [ai]: { apiKey: '' }, [dav]: { baseUrl: '', password: '' } };
  const saved = { [ai]: { apiKey: 'saved' }, [dav]: { password: 'saved', baseUrl: 'dav' } };
  await simulateImport(local, saved);
  assert.deepEqual(local, saved);
});
