SELECT
    agent_id,
    count(*) AS total
FROM read_json_auto('data/raw/date=2026-11-09/telemetria.jsonl')
GROUP BY agent_id
ORDER BY total DESC;