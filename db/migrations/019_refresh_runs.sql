-- One row per run of `npm run refresh` (scripts/refresh.ts), whether it is run by hand or by the scheduled
-- workflow. The cron posts a month only when a fully successful run that covered the month finished recently
-- and after the month had a week to settle (src/server/cron.ts); this table is how it knows.
--
-- success is null while a run is in progress, and stays null if the run died before it could record its end;
-- only `true` counts. failed_step is the name of the step that failed and nothing else: no error text, no
-- secrets and no data. first_month and last_month are the full calendar months the run asked backfill for
-- (first day of each), so a run with --months 2 on 7 November covers September and October.
--
-- Additive: no existing table, view or function changes.

create table refresh_runs (
  id          bigint generated always as identity primary key,
  started_at  timestamptz not null,
  finished_at timestamptz,
  success     boolean,
  failed_step text,
  first_month date not null,
  last_month  date not null,
  constraint refresh_runs_months check (first_month <= last_month),
  constraint refresh_runs_outcome check (
    (success is null and finished_at is null and failed_step is null)
    or (success is true and finished_at is not null and failed_step is null)
    or (success is false and finished_at is not null and failed_step is not null)
  )
);

create index refresh_runs_success_idx on refresh_runs (finished_at desc) where success;
