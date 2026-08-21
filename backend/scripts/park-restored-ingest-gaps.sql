-- Park the RESTORED (laptop-era) ingest gaps so GapReplayer stops grinding
-- them on the box's slower core while the LIVE tail needs the CPU.
--
-- 2026-08-21: the dump carried 1,513 pending gap rows (5.8M blocks, oldest at
-- ~34.5M) from the laptop's skip history. Replaying them saturated the
-- indexer's event loop (100%+ CPU, live tape starved into skip-ahead loops).
-- status='parked' is the drain loop's own sideline state (IngestGapRepository;
-- Database.ts ingest_gaps DDL) — nothing is deleted, and un-parking is the
-- mirror UPDATE below. Today's small box-era gaps (from_block >= 42.4M) stay
-- pending and drain normally.
--
-- Apply:    UPDATE ingest_gaps SET status='parked'  WHERE from_block < 42400000 AND status='pending';
-- Un-park (quiet hours, staged: lowest ranges first if desired):
--           UPDATE ingest_gaps SET status='pending' WHERE from_block < 42400000 AND status='parked';

UPDATE ingest_gaps
SET status = 'parked'
WHERE from_block < 42400000
  AND status = 'pending';

SELECT status, count(*) AS rows, sum(to_block - from_block) AS blocks
FROM ingest_gaps
GROUP BY status;
