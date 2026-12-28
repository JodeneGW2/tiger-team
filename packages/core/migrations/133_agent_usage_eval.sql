CREATE TABLE agent_run_usage (
  run_key       BLOB PRIMARY KEY,
  day           TEXT NOT NULL,
  kind          TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL,
  cached_input  INTEGER NOT NULL,
  cache_write   INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  model_rounds  INTEGER NOT NULL,
  tool_calls    INTEGER NOT NULL,
  elapsed_ms    INTEGER NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('reply', 'budget', 'error'))
);

CREATE INDEX agent_run_usage_day ON agent_run_usage(day);

CREATE TABLE agent_eval_runs (
  revision     TEXT PRIMARY KEY,
  started_at   TEXT NOT NULL,
  case_count   INTEGER NOT NULL,
  finished_at  TEXT
);

CREATE TABLE agent_eval_cases (
  revision      TEXT NOT NULL REFERENCES agent_eval_runs(revision),
  case_id       TEXT NOT NULL,
  checks_passed INTEGER NOT NULL,
  checks_total  INTEGER NOT NULL,
  judge_passed  INTEGER CHECK (judge_passed IN (0, 1)),
  PRIMARY KEY (revision, case_id)
);
