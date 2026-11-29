export const DEFAULT_EXECUTE_ALL_NODE_DELAY_SECONDS = 5;
export const MAX_EXECUTE_ALL_NODE_DELAY_SECONDS = 2_147_483.647;

export interface WorkflowExecutionSettings {
  backtest_execution_history_enabled: boolean;
  execute_all_node_delay_seconds: number;
}

export function defaultBacktestExecutionHistory(): boolean {
  return process.env.BACKTEST_EXECUTION_HISTORY_ENABLED === "true";
}

export function resolveWorkflowExecutionSettings(values: {
  backtest_execution_history_enabled?: boolean | null;
  execute_all_node_delay_seconds?: number;
}): WorkflowExecutionSettings {
  return {
    backtest_execution_history_enabled: values.backtest_execution_history_enabled ?? defaultBacktestExecutionHistory(),
    execute_all_node_delay_seconds: values.execute_all_node_delay_seconds ?? DEFAULT_EXECUTE_ALL_NODE_DELAY_SECONDS,
  };
}
