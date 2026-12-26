// Lua bodies for the shared recovery ramp. Kept apart from the gate class so
// the state machine can be read in one place and the class stays under the
// file-size ceiling. All fields live in one hash per pool; `admitted_total`
// counts only admissions made during a recovery phase and is cumulative so
// the warning can use it as a counter across recovery resets.

const CLOCK = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

const OPEN_TOKEN_HELPERS = `
local function parse_open_tokens(raw)
  local kept = {}
  if raw ~= '' then
    for item in string.gmatch(raw, '([^,]+)') do
      local token, expiry = string.match(item, '^([^:]+):(%d+)$')
      if token and tonumber(expiry) > now then
        table.insert(kept, token .. ':' .. expiry)
      end
    end
  end
  return kept
end
`;

// One atomic admission decision: initialise missing state, apply a fresh
// process's reset without adding tokens, prune expired breaker holds, advance
// at most one phase, refill and spend one token.
export const AI_SERVICE_RECOVERY_ACQUIRE_SCRIPT = `${CLOCK}
local phase_count = tonumber(ARGV[2])
local function rate_of(index) return tonumber(ARGV[2 + index]) end
local function burst_of(index) return tonumber(ARGV[2 + phase_count + index]) end
local function min_obs_of(index) return tonumber(ARGV[2 + 2 * phase_count + index]) end
${OPEN_TOKEN_HELPERS}
local fields = redis.call('HMGET', KEYS[1],
  'generation', 'phase', 'phase_started_ms', 'phase_success',
  'open_tokens', 'tokens', 'tokens_updated_ms', 'admitted_total')
local generation, phase, phase_started_ms, phase_success, open_tokens
local tokens, tokens_updated_ms, admitted_total
if not fields[1] then
  generation = 1
  phase = 0
  phase_started_ms = now
  phase_success = 0
  open_tokens = ''
  tokens = 0
  tokens_updated_ms = now
  admitted_total = 0
else
  generation = tonumber(fields[1])
  phase = tonumber(fields[2])
  phase_started_ms = tonumber(fields[3])
  phase_success = tonumber(fields[4])
  open_tokens = fields[5] or ''
  tokens = tonumber(fields[6]) or 0
  tokens_updated_ms = tonumber(fields[7]) or now
  admitted_total = tonumber(fields[8]) or 0
  if ARGV[1] == '1' then
    -- A fresh process restarts the lowest shared phase. It never adds tokens:
    -- it refills the existing bucket at the lowest phase's rate up to that
    -- phase's burst, and leaves other slots' open breaker holds in place.
    local lowest_rate = rate_of(1)
    local lowest_burst = burst_of(1)
    local elapsed = math.max(0, now - tokens_updated_ms)
    tokens = math.min(lowest_burst, tokens + elapsed * lowest_rate / 1000)
    tokens_updated_ms = now
    generation = generation + 1
    phase = 0
    phase_started_ms = now
    phase_success = 0
  end
end

-- An expired hold only removes the wait for another slot; advancement still
-- requires elapsed observation time and a successful dispatch.
open_tokens = table.concat(parse_open_tokens(open_tokens), ',')

local function persist()
  redis.call('HSET', KEYS[1],
    'generation', generation,
    'phase', phase,
    'phase_started_ms', phase_started_ms,
    'phase_success', phase_success,
    'open_tokens', open_tokens,
    'tokens', tostring(tokens),
    'tokens_updated_ms', tokens_updated_ms,
    'admitted_total', admitted_total)
end

if phase < phase_count and phase_success == 1 and open_tokens == '' and
  now - phase_started_ms >= min_obs_of(phase + 1) then
  -- Credit the time accrued at the old phase's rate and burst before moving
  -- on, then cap the bucket at the new phase's burst.
  local old_rate = rate_of(phase + 1)
  local old_burst = burst_of(phase + 1)
  local elapsed = math.max(0, now - tokens_updated_ms)
  tokens = math.min(old_burst, tokens + elapsed * old_rate / 1000)
  phase = phase + 1
  phase_started_ms = now
  phase_success = 0
  if phase < phase_count then
    local next_burst = burst_of(phase + 1)
    if tokens > next_burst then tokens = next_burst end
  end
  tokens_updated_ms = now
end

if phase >= phase_count then
  -- Steady admission is ordinary traffic, not recovery evidence, so it is
  -- not counted in admitted_total.
  persist()
  return { 1, 0, generation, phase }
end

local rate = rate_of(phase + 1)
local burst = burst_of(phase + 1)
local elapsed = math.max(0, now - tokens_updated_ms)
tokens = math.min(burst, tokens + elapsed * rate / 1000)
tokens_updated_ms = now
if tokens < 1 then
  local retry_after_ms = math.max(1, math.ceil((1 - tokens) * 1000 / rate))
  persist()
  return { 0, retry_after_ms, generation, phase }
end
tokens = tokens - 1
admitted_total = admitted_total + 1
persist()
return { 1, 0, generation, phase }
`;

// A result advances only while its permit belongs to the current recovery and
// phase. A provider failure while a ramp phase is active returns the pool to
// the lowest phase under a new generation, fencing every earlier permit.
export const AI_SERVICE_RECOVERY_OUTCOME_SCRIPT = `${CLOCK}
local fields = redis.call('HMGET', KEYS[1],
  'generation', 'phase', 'phase_started_ms', 'phase_success',
  'open_tokens', 'tokens', 'tokens_updated_ms', 'admitted_total')
if not fields[1] then return 0 end
local generation = tonumber(fields[1])
local phase = tonumber(fields[2])
local phase_count = tonumber(ARGV[4])
if tonumber(ARGV[2]) ~= generation then return 0 end
if ARGV[1] == 'success' then
  if phase >= phase_count or tonumber(ARGV[3]) ~= phase then return 0 end
  redis.call('HSET', KEYS[1], 'phase_success', 1)
  return 1
end
if phase >= phase_count then return 0 end
redis.call('HSET', KEYS[1],
  'generation', generation + 1,
  'phase', 0,
  'phase_started_ms', now,
  'phase_success', 0,
  'tokens', 0,
  'tokens_updated_ms', now)
return 1
`;

// A breaker opening starts a new recovery at the lowest phase. Each token is
// stored with an expiry and renewed when the same breaker reopens, so a
// process that dies or stays idle cannot hold the pool forever.
export const AI_SERVICE_RECOVERY_BREAKER_OPENED_SCRIPT = `${CLOCK}
local ttl = tonumber(ARGV[2])
local fields = redis.call('HMGET', KEYS[1],
  'generation', 'open_tokens', 'admitted_total')
local generation = 1
local admitted_total = 0
local open_tokens = ''
if fields[1] then
  generation = tonumber(fields[1])
  open_tokens = fields[2] or ''
  admitted_total = tonumber(fields[3]) or 0
end
local token = ARGV[1]
local expiry = now + ttl
local kept = {}
local present = false
if open_tokens ~= '' then
  for item in string.gmatch(open_tokens, '([^,]+)') do
    local name, item_expiry = string.match(item, '^([^:]+):(%d+)$')
    if name == token then
      present = true
      table.insert(kept, name .. ':' .. expiry)
    elseif name and tonumber(item_expiry) > now then
      table.insert(kept, name .. ':' .. item_expiry)
    end
  end
end
if not present then table.insert(kept, token .. ':' .. expiry) end
redis.call('HSET', KEYS[1],
  'generation', generation + 1,
  'phase', 0,
  'phase_started_ms', now,
  'phase_success', 0,
  'open_tokens', table.concat(kept, ','),
  'tokens', 0,
  'tokens_updated_ms', now,
  'admitted_total', admitted_total)
return 1
`;

// The matching close proves the probe succeeded. Restarting the phase clock
// when the last hold is removed means phase 0 begins advancing only after a
// successful probe closed the breaker, not when the breaker opened.
export const AI_SERVICE_RECOVERY_BREAKER_CLOSED_SCRIPT = `${CLOCK}
local open_tokens = redis.call('HMGET', KEYS[1], 'open_tokens')[1]
if not open_tokens then return 0 end
local token = ARGV[1]
local kept = {}
local removed = false
for item in string.gmatch(open_tokens, '([^,]+)') do
  local name, expiry = string.match(item, '^([^:]+):(%d+)$')
  if name == token then
    removed = true
  elseif name and tonumber(expiry) > now then
    table.insert(kept, item)
  end
end
if not removed then return 0 end
local remaining = table.concat(kept, ',')
if remaining == '' then
  redis.call('HSET', KEYS[1], 'open_tokens', '', 'phase_started_ms', now)
else
  redis.call('HSET', KEYS[1], 'open_tokens', remaining)
end
return 1
`;

export const AI_SERVICE_RECOVERY_SNAPSHOT_SCRIPT = `
local result = {}
for index = 1, #KEYS do
  local state = redis.call('HMGET', KEYS[index], 'phase', 'admitted_total')
  result[#result + 1] = state[1] or ''
  result[#result + 1] = state[2] or ''
end
return result
`;
