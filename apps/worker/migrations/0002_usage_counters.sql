-- Daily usage per caller, for the limits in src/limits.ts.
create table usage_counters (
  key text not null,
  day text not null,
  count integer not null default 0,
  primary key (key, day)
);
