const initRedis = require("./redis_instance");
const { take_queue, return_to_queue } = require("./take_queue");
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../utils/logger/enums");

async function add_to_redis_queue(job_id, run_log, system) {
  let note = {
    job_id,
    system_id: system.id
  };
  await addLogEvent(I, run_log, "add_to_redis_queue", cal, note, null);

  const redisClient = await initRedis(
    process.env.REDIS_PORT,
    process.env.REDIS_HOST
  );
  try {
    await redisClient.sendCommand([
      "RPUSH",
      "ip:queue",
      JSON.stringify(system)
    ]);
    await redisClient.quit();
    let note = {
      job_id,
      system_id: system.id,
      queue: "ip:queue",
      message: "Sent to Redis queue"
    };
    await addLogEvent(I, run_log, "add_to_redis_queue", det, note, null);
  } catch (error) {
    console.log(error);
    await redisClient.quit();
    let note = {
      job_id,
      system_id: system.id,
      queue: "ip:queue",
      message: "Queue insert failed"
    };
    await addLogEvent(E, run_log, "add_to_redis_queue", cat, note, error);
  }
}

// Every entry becomes one parallel retry, so a backlog is worked off over
// several runs. Entries past the limit stay queued.
const IP_QUEUE_MAX_TAKE = 1000;

// Atomically takes the oldest entries: { entries, malformed }.
async function take_redis_ip_queue() {
  return take_queue("ip:queue", IP_QUEUE_MAX_TAKE);
}

async function return_to_redis_ip_queue(entries) {
  await return_to_queue("ip:queue", entries);
}

async function add_system_reset_totalizer(job_id, run_log, system) {
  console.log("add_system_reset_totalizer");
  console.log(system);
  let note = {
    job_id,
    system_id: system.id
  };
  await addLogEvent(I, run_log, "add_system_reset_totalizer", cal, note, null);

  const redisClient = await initRedis(
    process.env.REDIS_PORT,
    process.env.REDIS_HOST
  );

  try {
    await redisClient.sendCommand([
      "RPUSH",
      "system_reset_totalizer:queue",
      JSON.stringify(system)
    ]);
    await redisClient.quit();
    let note = {
      job_id,
      system_id: system.id,
      queue: "system_reset_totalizer:queue",
      message: "Sent to Redis queue"
    };
    await addLogEvent(
      I,
      run_log,
      "add_system_reset_totalizer",
      det,
      note,
      null
    );
  } catch (error) {
    console.log(error);
    await redisClient.quit();
    let note = {
      job_id,
      system_id: system.id,
      queue: "system_reset_totalizer:queue",
      message: "Queue insert failed"
    };
    await addLogEvent(
      E,
      run_log,
      "add_system_reset_totalizer",
      cat,
      note,
      error
    );
  }
}

// Atomically takes the whole queue: { entries, malformed }. No limit: the
// consumer only updates Postgres and counts each system once per run.
async function take_redis_system_total_queue() {
  return take_queue("system_reset_totalizer:queue", Number.MAX_SAFE_INTEGER);
}

module.exports = {
  add_to_redis_queue,
  take_redis_ip_queue,
  return_to_redis_ip_queue,
  add_system_reset_totalizer,
  take_redis_system_total_queue
};
