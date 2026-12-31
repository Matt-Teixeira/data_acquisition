const initRedis = require("./redis_instance");
const { take_queue } = require("./take_queue");
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../utils/logger/enums");

async function add_to_online_queue(job_id, run_log, system) {
  //const ipAddressRegex = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;

  let note = {
    job_id,
    system_id: system.system_id
  };
  await addLogEvent(I, run_log, "add_to_online_queue", cal, note, null);

  const redisClient = await initRedis(
    process.env.REDIS_PORT,
    process.env.REDIS_HOST
  );
  try {
    const payload = {
      ...system,
      acq_run_id: run_log && run_log.run_id,
      app_name: run_log && run_log.run_group,
      manufacturer: run_log && run_log.manufacturer,
      modality: run_log && run_log.modality,
    };
    await redisClient.sendCommand([
      "RPUSH",
      "online:queue",
      JSON.stringify(payload)
    ]);
    await redisClient.quit();
    // Surface the classification fields the caller passed in so audits of
    // the JSON log can read category/success without dumping Redis. The
    // payload itself carries the full system shape; we only need the two
    // fields that drive downstream interpretation.
    let note = {
      job_id,
      system_id: system.id,
      queue: "online:queue",
      message: "Sent to redis online queue",
      error_category: system.error_category ?? null,
      successful_acquisition: system.successful_acquisition ?? null
    };
    await addLogEvent(I, run_log, "add_to_online_queue", det, note, null);
  } catch (error) {
    console.log(error);
    await redisClient.quit();
    let note = {
      job_id,
      system_id: system.id,
      queue: "online:queue",
      message: "Online queue insert failed"
    };
    await addLogEvent(E, run_log, "add_to_online_queue", cat, note, error);
  }
}

// Atomically takes the whole queue: { entries, malformed }. No limit: the
// consumer only writes to Postgres, and each run must see every entry of a
// system to keep the latest one.
async function take_redis_online_queue() {
  return take_queue("online:queue", Number.MAX_SAFE_INTEGER);
}

module.exports = {
  take_redis_online_queue,
  add_to_online_queue
};
