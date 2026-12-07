SELECT
    sys.id,
    ac.mmb_ip,
    ac.host,
    ac.user_id,
    ac.vpn,
    json_build_object(
        'system_id',
        mag.system_id,
        'file_name',
        mag.file_name,
        'regex_models',
        mag.regex_models,
        'pg_tables',
        mag.pg_tables,
        'schedule',
        mag.schedule
    ) AS config
FROM
    systems sys
    JOIN config.acquisition ac ON sys.id = ac.system_id
    JOIN config.mag mag ON sys.id = mag.system_id
WHERE
    sys.id IN ('SME21922','SME11221','SME01136','SME18359','SME16940','SME21920','SME16377','SME18354','SME10250','SME21916','SME10231')
    AND
    sys.process_mag IS TRUE
    AND
    NOT (sys.manufacturer = 'Philips' AND sys.modality = 'MRI')
GROUP BY
    sys.id,
    ac.system_id,
    mag.system_id,
    mag.file_name,
    mag.regex_models,
    mag.pg_tables,
    mag.schedule;
