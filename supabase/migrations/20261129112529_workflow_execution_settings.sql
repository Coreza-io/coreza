ALTER TABLE public.workflows
  ADD COLUMN backtest_execution_history_enabled boolean,
  ADD COLUMN execute_all_node_delay_seconds double precision NOT NULL DEFAULT 5,
  ADD CONSTRAINT workflows_execute_all_node_delay_seconds_check
    CHECK (execute_all_node_delay_seconds BETWEEN 0 AND 2147483.647);
