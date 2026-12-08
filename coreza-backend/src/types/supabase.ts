import type { ReportingTables } from "../reporting/database";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

export interface Database {
  public: {
    Tables: ReportingTables & {
      workflows: {
        Row: {
          id: string;
          user_id: string;
          name: string;
          nodes: any;
          edges: any;
          node_clusters: any;
          backtest_execution_history_enabled: boolean | null;
          execute_all_node_delay_seconds: number;
          revision: number;
          is_active: boolean;
          schedule_cron: string | null;
          project_id: string | null;
          active_execution_id: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          name: string;
          nodes: any;
          edges: any;
          node_clusters?: any;
          backtest_execution_history_enabled?: boolean | null;
          execute_all_node_delay_seconds?: number;
          revision?: number;
          is_active?: boolean;
          schedule_cron?: string | null;
          project_id?: string | null;
          active_execution_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          name?: string;
          nodes?: any;
          edges?: any;
          node_clusters?: any;
          backtest_execution_history_enabled?: boolean | null;
          execute_all_node_delay_seconds?: number;
          revision?: number;
          is_active?: boolean;
          schedule_cron?: string | null;
          project_id?: string | null;
          active_execution_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      workflow_runs: {
        Row: {
          workflow_version_id: string | null;
          id: string;
          workflow_id: string;
          status: string;
          started_at: string;
          completed_at: string | null;
          error_message: string | null;
          result: any | null;
          initiated_by: string | null;
          execution_id: string | null;
          schedule_key: string | null;
          nodes: any | null;
          edges: any | null;
          node_clusters: any;
          source_workflow_revision: number | null;
          scope_kind: string;
          scope_cluster_id: string | null;
          scope_snapshot: any;
          idempotency_key: string | null;
          request_fingerprint: string | null;
          cancel_requested_at: string | null;
          cancel_acknowledged_at: string | null;
          node_count: number | null;
          edge_count: number | null;
        };
        Insert: {
          workflow_version_id?: string | null;
          id?: string;
          workflow_id: string;
          status: string;
          started_at?: string;
          completed_at?: string | null;
          error_message?: string | null;
          result?: any | null;
          initiated_by?: string | null;
          execution_id?: string | null;
          schedule_key?: string | null;
          nodes?: any | null;
          edges?: any | null;
          node_clusters?: any;
          source_workflow_revision?: number | null;
          scope_kind?: string;
          scope_cluster_id?: string | null;
          scope_snapshot?: any;
          idempotency_key?: string | null;
          request_fingerprint?: string | null;
          cancel_requested_at?: string | null;
          cancel_acknowledged_at?: string | null;
          node_count?: number | null;
          edge_count?: number | null;
        };
        Update: {
          workflow_version_id?: string | null;
          id?: string;
          workflow_id?: string;
          status?: string;
          started_at?: string;
          completed_at?: string | null;
          error_message?: string | null;
          result?: any | null;
          initiated_by?: string | null;
          execution_id?: string | null;
          schedule_key?: string | null;
          nodes?: any | null;
          edges?: any | null;
          node_clusters?: any;
          source_workflow_revision?: number | null;
          scope_kind?: string;
          scope_cluster_id?: string | null;
          scope_snapshot?: any;
          idempotency_key?: string | null;
          request_fingerprint?: string | null;
          cancel_requested_at?: string | null;
          cancel_acknowledged_at?: string | null;
          node_count?: number | null;
          edge_count?: number | null;
        };
      };
      user_credentials: {
        Row: {
          id: string;
          user_id: string;
          service_type: string;
          name: string;
          client_json: any;
          token_json: any;
          scopes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          service_type: string;
          name: string;
          client_json?: any;
          token_json?: any;
          scopes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          service_type?: string;
          name?: string;
          client_json?: any;
          token_json?: any;
          scopes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      backtests: {
        Row: {
          workflow_run_id: string | null;
          id: string;
          user_id: string;
          workflow_id: string;
          name: string;
          description: string | null;
          start_date: string;
          end_date: string;
          initial_capital: number;
          commission_rate: number | null;
          slippage_rate: number | null;
          data_frequency: string;
          status: string;
          error_message: string | null;
          created_at: string;
          started_at: string | null;
          completed_at: string | null;
        };
        Insert: {
          workflow_run_id?: string | null;
          id?: string;
          user_id: string;
          workflow_id: string;
          name: string;
          description?: string | null;
          start_date: string;
          end_date: string;
          initial_capital?: number;
          commission_rate?: number | null;
          slippage_rate?: number | null;
          data_frequency?: string;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          started_at?: string | null;
          completed_at?: string | null;
        };
        Update: {
          workflow_run_id?: string | null;
          id?: string;
          user_id?: string;
          workflow_id?: string;
          name?: string;
          description?: string | null;
          start_date?: string;
          end_date?: string;
          initial_capital?: number;
          commission_rate?: number | null;
          slippage_rate?: number | null;
          data_frequency?: string;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          started_at?: string | null;
          completed_at?: string | null;
        };
      };



    };
    Functions: {
      write_backtest_history_batch: {
        Args: {
          p_run_id: string;
          p_workflow_id: string;
          p_user_id: string;
          p_rows: Database["public"]["Tables"]["workflow_runs"]["Insert"][];
        };
        Returns: undefined;
      };
    };
  };
}
