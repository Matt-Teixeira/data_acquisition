SELECT
    sys.id,
    sys.manufacturer,
    sys.modality,
    ac.host_ip,
    ac.vpn,
    ac.acqu_point,
    ac.debian_server_path,
    ac.credentials_group,
    ac.acquisition_script,
    ac.host_path,
    ac.cerb_file
FROM
    systems sys
    JOIN config.acquisition ac ON sys.id = ac.system_id
WHERE
    process_log = true
    AND sys.id IN ('SME15218','SME01429','SME21855','SME16618','SME18536','SME02412','SME08640','SME16377','SME19647','SME21914','SME21920');