import { spawnSync } from 'child_process';
import {
  RedisModelState,
  TtsBatchRedisModel,
} from '@/shared/testing/tts-batch-redis-model';
import { MARK_FAILED_SCRIPT, UPDATE_META_SCRIPT } from './tts-batch-scripts';

const luajit = spawnSync('luajit', ['-v']).status === 0;
const d = luajit ? describe : describe.skip;

const SHIM = `
local hashes, sets = STATE.hashes, STATE.sets
redis = {}
function redis.call(cmd, key, ...)
  local a = {...}
  cmd = string.upper(cmd)
  if cmd == 'EXISTS' then
    return (hashes[key] or sets[key]) and 1 or 0
  elseif cmd == 'HGET' then
    local h = hashes[key]
    if h and h[a[1]] ~= nil then return h[a[1]] end
    return false
  elseif cmd == 'HEXISTS' then
    local h = hashes[key]
    return (h and h[a[1]] ~= nil) and 1 or 0
  elseif cmd == 'HSET' then
    hashes[key] = hashes[key] or {}
    for i = 1, #a, 2 do hashes[key][a[i]] = a[i + 1] end
    return 1
  elseif cmd == 'SADD' then
    sets[key] = sets[key] or {}
    sets[key][a[1]] = true
    return 1
  elseif cmd == 'EXPIRE' then
    return 1
  end
  error('unsupported command ' .. cmd)
end
`;

const luaString = (value: string) => `[==[${value}]==]`;
const luaList = (values: string[]) => `{${values.map(luaString).join(',')}}`;

const runLua = (
  script: string,
  state: RedisModelState,
  keys: string[],
  argv: string[],
) => {
  const hashes = Object.entries(state.hashes)
    .map(
      ([key, hash]) =>
        `[ ${luaString(key)} ]={${Object.entries(hash)
          .map(([f, v]) => `[ ${luaString(f)} ]=${luaString(v)}`)
          .join(',')}}`,
    )
    .join(',');
  const sets = Object.entries(state.sets)
    .map(
      ([key, members]) =>
        `[ ${luaString(key)} ]={${members.map((m) => `[ ${luaString(m)} ]=true`).join(',')}}`,
    )
    .join(',');
  const program = `
STATE = { hashes = {${hashes}}, sets = {${sets}} }
${SHIM}
KEYS = ${luaList(keys)}
ARGV = ${luaList(argv)}
local function script() ${script}
end
local result = script()
print('RESULT ' .. tostring(result))
for key, hash in pairs(STATE.hashes) do
  for field, value in pairs(hash) do print('H', key, field, value) end
end
for key, set in pairs(STATE.sets) do
  for member in pairs(set) do print('S', key, member) end
end
`;
  const out = spawnSync('luajit', ['-'], { input: program, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(out.stderr);
  const result: RedisModelState = { hashes: {}, sets: {} };
  let returned = NaN;
  for (const line of out.stdout.trim().split('\n')) {
    const [tag, key, field, value] = line.split('\t');
    if (line.startsWith('RESULT ')) returned = Number(line.slice(7));
    else if (tag === 'H') (result.hashes[key] ??= {})[field] = value;
    else if (tag === 'S') (result.sets[key] ??= []).push(field);
  }
  for (const key of Object.keys(result.sets)) result.sets[key].sort();
  return { returned, state: result };
};

const META = 'tts-batch:b:meta';
const COMPLETED = 'tts-batch:b:completed';
const FAILED = 'tts-batch:b:failed';

const scenarios: Array<{
  name: string;
  script: string;
  state: RedisModelState;
  keys: string[];
  argv: string[];
  returned: number;
}> = [
  {
    name: 'a first write records the writing generation',
    script: UPDATE_META_SCRIPT,
    state: { hashes: { [META]: { status: 'processing' } }, sets: {} },
    keys: [META],
    argv: ['0', '1800', 'status', 'completed', 'finalized', '1'],
    returned: 1,
  },
  {
    name: 'a newer generation overwrites an older one',
    script: UPDATE_META_SCRIPT,
    state: {
      hashes: {
        [META]: { status: 'completed', writtenGeneration: '0', finalized: '0' },
      },
      sets: {},
    },
    keys: [META],
    argv: ['1', '1800', 'status', 'completed', 'finalized', '1'],
    returned: 1,
  },
  {
    name: 'a stale generation cannot overwrite a newer finalized state',
    script: UPDATE_META_SCRIPT,
    state: {
      hashes: {
        [META]: { status: 'completed', writtenGeneration: '1', finalized: '1' },
      },
      sets: {},
    },
    keys: [META],
    argv: ['0', '1800', 'status', 'failed', 'finalized', '0'],
    returned: -1,
  },
  {
    name: 'an expired batch is not recreated',
    script: UPDATE_META_SCRIPT,
    state: { hashes: {}, sets: {} },
    keys: [META],
    argv: ['0', '1800', 'status', 'failed', 'finalized', '1'],
    returned: 0,
  },
  {
    name: 'a failure is recorded for a paragraph that has not completed',
    script: MARK_FAILED_SCRIPT,
    state: {
      hashes: { [COMPLETED]: { _placeholder: '' } },
      sets: { [FAILED]: ['_placeholder'] },
    },
    keys: [FAILED, COMPLETED, META],
    argv: ['3', '1800'],
    returned: 1,
  },
  {
    name: 'a late failure cannot mark a paragraph a newer generation completed',
    script: MARK_FAILED_SCRIPT,
    state: {
      hashes: { [COMPLETED]: { _placeholder: '', '3': 'https://audio/3' } },
      sets: { [FAILED]: ['_placeholder'] },
    },
    keys: [FAILED, COMPLETED, META],
    argv: ['3', '1800'],
    returned: 0,
  },
];

d('TTS batch Lua scripts, executed by LuaJIT against the test model', () => {
  it.each(scenarios)('$name', ({ script, state, keys, argv, returned }) => {
    const model = TtsBatchRedisModel.from(state);
    const modelReturned = model.run(script, keys, argv);
    const lua = runLua(script, state, keys, argv);

    expect(lua.returned).toBe(returned);
    expect(modelReturned).toBe(returned);
    expect(lua.state).toEqual(model.state());
  });
});
