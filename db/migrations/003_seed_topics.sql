-- 003_seed_topics.sql — starter topic backlog. Safe to re-run.
BEGIN;

INSERT INTO social.topic_queue (title, angle, source_url) VALUES
  ('What a legacy integration layer actually costs',
   'Practical cost of maintaining point-to-point integrations vs a governed interface layer.', NULL),
  ('Why data contracts beat documentation',
   'Contracts are executable; documentation drifts. Use a concrete before/after.', NULL),
  ('The quiet failure mode of event-driven systems',
   'Nobody owns the dead-letter queue until it is full.', NULL)
ON CONFLICT DO NOTHING;

COMMIT;