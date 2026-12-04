-- LunarCrush readings and trending topics. The measurements and candidates tables first allowed
-- only the sources of their time; each constraint is replaced once, when it does not name LunarCrush
-- yet, so this runs on every start without rewriting anything. The lookup is by the table in this
-- connection's schema (`::regclass` follows the search path), never by name across the database,
-- where another schema's constraint may be dropped while it is read.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'measurements'::regclass AND conname = 'measurements_source_check' AND pg_get_constraintdef(oid) LIKE '%lunarcrush%') THEN
    ALTER TABLE measurements DROP CONSTRAINT IF EXISTS measurements_source_check;
    ALTER TABLE measurements ADD CONSTRAINT measurements_source_check CHECK (source IN ('lunarcrush', 'elfa', 'gdelt', 'nansen', 'wikipedia', 'bluesky', 'hn'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'candidates'::regclass AND conname = 'candidates_source_check' AND pg_get_constraintdef(oid) LIKE '%lunarcrush_topic%') THEN
    ALTER TABLE candidates DROP CONSTRAINT IF EXISTS candidates_source_check;
    ALTER TABLE candidates ADD CONSTRAINT candidates_source_check CHECK (source IN ('lunarcrush_topic', 'elfa_trending', 'elfa_narrative', 'wikipedia_top', 'bluesky_trend', 'coingecko_trending', 'geckoterminal_trending', 'link', 'seed', 'manual'));
  END IF;
END $$;
