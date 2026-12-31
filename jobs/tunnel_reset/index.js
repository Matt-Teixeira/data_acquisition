const getTunnelsByIP = require("../../utils/vpn/get-tunnels-by-ip");
const resetTunnels = require("../../utils/vpn/reset-tunnels");
const {
  take_redis_ip_queue,
  return_to_redis_ip_queue,
} = require("../../redis");
const { extract_ip, captureDatetime } = require("../../util");
const { retryHhmSystem } = require("../hhm/_shared");
const { getConfig } = require("../hhm/_configs");
const get_philips_cv_data_retry = require("./philips/philips_cv");
const execRsync = require("../mmb/read/exec-rsync");
const [addLogEvent] = require("../../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat },
} = require("../../utils/logger/enums");
const { setTimeout } = require("timers/promises");
const { v4: uuidv4 } = require("uuid");

async function reset_tunnel(run_log) {
  const capture_datetime = captureDatetime();
  try {
    // Atomic: this run owns exactly the entries it took. Whatever other jobs
    // queue from here on stays for the next run, so never clear ip:queue here.
    const { entries: ip_queue, malformed } = await take_redis_ip_queue();

    if (malformed.length) {
      await addLogEvent(
        W,
        run_log,
        "reset_tunnel",
        det,
        { message: "Malformed ip:queue entries dropped", malformed },
        null
      );
    }

    if (!ip_queue.length) {
      await addLogEvent(
        I,
        run_log,
        "reset_tunnel",
        det,
        { message: "No IP addresses in queue" },
        null
      );
      return;
    }

    await addLogEvent(I, run_log, "reset_tunnel", cal, { ip_queue }, null);

    const parsed_data = extract_ip(ip_queue);
    // Map each queued ip back to its system(s) so a NO TUNNEL FOUND warning
    // is attributable. Built from ip_queue directly: extract_ip's id[] and
    // ip_addresses[] are not index-aligned (id is pushed for every entry).
    const system_ids_by_ip = {};
    for (const entry of ip_queue) {
      const ip =
        entry.data_source === "hhm"
          ? entry.host_ip
          : entry.data_source === "mmb"
          ? entry.mmb_ip
          : null;
      if (!ip) continue;
      const ids = (system_ids_by_ip[ip] ||= []);
      if (!ids.includes(entry.id)) ids.push(entry.id);
    }
    const tunnels_by_ip = await getTunnelsByIP(
      run_log,
      parsed_data.ip_addresses,
      system_ids_by_ip
    );
    await addLogEvent(
      I,
      run_log,
      "reset_tunnel",
      det,
      { tunnels: tunnels_by_ip },
      null
    );

    // null = the util.ip_sec lookup itself failed (getTunnelsByIP logged why);
    // "no tunnel for any ip" is [] and carries on to the retries. Put the
    // entries back so the next run can try them.
    if (!tunnels_by_ip) {
      await return_to_redis_ip_queue(ip_queue);
      await addLogEvent(
        W,
        run_log,
        "reset_tunnel",
        det,
        {
          message: "Tunnel lookup failed; entries returned to ip:queue",
          systems: parsed_data.id,
        },
        null
      );
      return;
    }

    /*
    const [ip_tunnels_1, ip_tunnels_2] = split_array(tunnels_by_ip);
    await setTimeout(4_000);
    await resetTunnels(run_log, ip_tunnels_1);
    await setTimeout(5_000);
    await resetTunnels(run_log, ip_tunnels_2);
    */
    // await resetTunnels(run_log, tunnels_by_ip);

    console.log("Start of 5 second timer");
    await setTimeout(5_000);
    console.log("End of timer");

    // Pre-fetch credentials once per unique (manufacturer, modality) so
    // multiple queued systems of the same type don't re-run the cred query.
    const credsCache = new Map();
    for (const system of ip_queue) {
      if (system.data_source === "mmb") continue;
      if (system.manufacturer === "Philips" && system.modality === "CV/IR") continue;
      const config = getConfig(system.manufacturer, system.modality);
      if (!config || !config.fetchCredentials) continue;
      const key = `${config.manufacturer}:${config.modality}`;
      if (!credsCache.has(key)) {
        credsCache.set(
          key,
          await config.fetchCredentials([config.manufacturer, config.modality])
        );
      }
    }

    const jobs = [];
    for (const system of ip_queue) {
      const job_id = uuidv4();

      if (system.data_source === "mmb") {
        jobs.push(
          async () =>
            await execRsync(
              run_log,
              job_id,
              system.id,
              `./jobs/mmb/read/sh/rsync_mmb.sh`,
              system.rsyncShArgs,
              capture_datetime,
              true,
              true
            )
        );
        continue;
      }

      // philips_cv is a multi-stage outlier — different exec path
      // (exec_phil_cv_data_grab) — keep its dedicated retry bridge.
      if (system.manufacturer === "Philips" && system.modality === "CV/IR") {
        jobs.push(
          async () =>
            await get_philips_cv_data_retry(
              job_id,
              run_log,
              system,
              capture_datetime,
              true
            )
        );
        continue;
      }

      const config = getConfig(system.manufacturer, system.modality);
      if (!config) {
        await addLogEvent(
          W,
          run_log,
          "reset_tunnel",
          det,
          {
            message: "No HHM config registered for (manufacturer, modality)",
            system_id: system.id,
            manufacturer: system.manufacturer,
            modality: system.modality,
          },
          null
        );
        continue;
      }

      const credKey = `${config.manufacturer}:${config.modality}`;
      const creds = credsCache.get(credKey) || null;

      jobs.push(
        async () =>
          await retryHhmSystem(
            run_log,
            system,
            job_id,
            capture_datetime,
            config,
            creds
          )
      );
    }

    try {
      const promises = jobs.map((job) => job());
      await Promise.all(promises);
    } catch (error) {
      await addLogEvent(E, run_log, "reset_tunnel", cat, null, error);
    }
  } catch (error) {
    console.log(error);
    await addLogEvent(E, run_log, "reset_tunnel", cat, null, error);
  }
}

module.exports = reset_tunnel;
