-- 01_conteo_eventos.sql
-- Pregunta: ¿Cuántos eventos hay y cuántos de cada tipo?
-- Fuente: data/raw/telemetria_minecraft_2.jsonl

SELECT
    event_type,
    count(*) AS total
FROM read_json_auto('data/raw/date=2026-11-09/telemetria.jsonl')
GROUP BY event_type
ORDER BY total DESC;

