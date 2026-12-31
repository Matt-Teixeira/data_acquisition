const initRedis = require("./redis_instance");

// Atomic queue drain (audit BUG-002). Producers RPUSH at any moment, so a
// consumer must never read a queue and then DEL the key: whatever was pushed in
// between is deleted unread. LPOP <count> (Redis >= 6.2) returns the entries
// and removes exactly those in one command; later pushes stay for the next run.
//
// The entries are gone from Redis once this returns, so one malformed entry
// must not cost the rest: entries are parsed one by one and the bad ones are
// handed back raw for the caller to log. A Redis failure throws.
async function take_queue(queue, max_entries) {
  const redisClient = await initRedis(
    process.env.REDIS_PORT,
    process.env.REDIS_HOST
  );
  let raw_entries;
  try {
    raw_entries = await redisClient.sendCommand([
      "LPOP",
      queue,
      String(max_entries)
    ]);
  } finally {
    // A failed quit must not lose the entries already taken.
    await redisClient.quit().catch((error) => console.log(error));
  }

  const entries = [];
  const malformed = [];
  // LPOP answers null when the queue is empty
  for (const raw of raw_entries ?? []) {
    let entry = null;
    try {
      entry = JSON.parse(raw);
    } catch {
      // handled below
    }
    if (entry && typeof entry === "object") entries.push(entry);
    else malformed.push(raw);
  }
  return { entries, malformed };
}

// Puts taken entries back at the HEAD of the queue in their original order,
// ahead of anything pushed since.
async function return_to_queue(queue, entries) {
  if (!entries.length) return;
  const redisClient = await initRedis(
    process.env.REDIS_PORT,
    process.env.REDIS_HOST
  );
  try {
    await redisClient.sendCommand([
      "LPUSH",
      queue,
      ...entries.map((entry) => JSON.stringify(entry)).reverse()
    ]);
  } finally {
    await redisClient.quit().catch((error) => console.log(error));
  }
}

module.exports = { take_queue, return_to_queue };
