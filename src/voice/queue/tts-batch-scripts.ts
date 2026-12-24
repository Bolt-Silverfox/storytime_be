export const UPDATE_META_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local written = tonumber(redis.call('HGET', KEYS[1], 'writtenGeneration') or '-1')
if written > tonumber(ARGV[1]) then return -1 end
redis.call('HSET', KEYS[1], 'writtenGeneration', ARGV[1], unpack(ARGV, 3))
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return 1
`;

export const MARK_FAILED_SCRIPT = `
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[2]))
return 1
`;
