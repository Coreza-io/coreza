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
          active_workflow_version_id: string | null;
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
          active_workflow_version_id?: string | null;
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
          active_workflow_version_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
      };
      direct_backtest_leases: {
        Row: { run_id: string; owner_token: string; expires_at: string }
        Insert: { run_id: string; owner_token: string; expires_at: string }
        Update: { run_id?: string; owner_token?: string; expires_at?: string }
        Relationships: [{
          foreignKeyName: "direct_backtest_leases_run_id_fkey"
          columns: ["run_id"]
          isOneToOne: true
          referencedRelation: "workflow_runs"
          referencedColumns: ["id"]
        }]
      }
      workflow_runs: {
        Row: {
          protected_live_publication: { version: string; eventId: string; entryId: string; sourceDigest: string; digest: string } | null;
          variable_revision: string | null;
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
          variable_revision?: string | null;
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
          variable_revision?: string | null;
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
      live_graph_references_ready: { Args: Record<PropertyKey, never>; Returns: boolean };
      claim_reference_live_activation: {
        Args: { p_user_id: string; p_workflow_id: string; p_execution_id: string; p_expected_revision: number };
        Returns: undefined;
      };
      live_history_packs_ready: { Args: Record<PropertyKey, never>; Returns: boolean };
      live_journal_ready: { Args: Record<PropertyKey, never>; Returns: boolean };
      claim_live_journal: { Args: { p_registration: object }; Returns: unknown };
      live_journal_change: { Args: { p_action: string; p_input: object }; Returns: unknown };
      live_journal_read: { Args: { p_action: string; p_input: object }; Returns: unknown };
      publish_live_history_pack: {
        Args: { p_rows: Record<string, unknown>[]; p_block: Record<string, unknown>; p_payload: string };
        Returns: { id: string; status: string; inserted: boolean }[];
      };
      read_live_history_pack: {
        Args: { p_run_id: string; p_owner: string; p_workflow: string; p_activation: string; p_version: string };
        Returns: Record<string, unknown> | null;
      };
      publish_reference_live_runs: {
        Args: { p_rows: Record<string, any>[] };
        Returns: { id: string; status: string }[];
      };
      protected_live_history_ready: {
        Args: Record<PropertyKey, never>;
        Returns: boolean;
      };
      claim_protected_reporting_activation: {
        Args: { p_user_id: string; p_workflow_id: string; p_activation_id: string; p_version_id: string;
          p_source_digest: string; p_expected_revision: number; p_verify_only: boolean };
        Returns: string;
      };
      protected_live_retirement_ready: {
        Args: Record<PropertyKey, never>;
        Returns: boolean;
      };
      retire_protected_live_activation: {
        Args: Database["public"]["Functions"]["claim_protected_reporting_activation"]["Args"] & {
          p_terminal_digest: string; p_status: "cancelled" | "failed";
        };
        Returns: string;
      };
      publish_protected_live_history: {
        Args: Omit<Database["public"]["Functions"]["claim_protected_reporting_activation"]["Args"], "p_expected_revision"> & {
          p_run_id: string; p_event_id: string; p_digest: string; p_full: string; p_verify_only: boolean;
        };
        Returns: string;
      };
      publish_protected_live_history_reference: Database["public"]["Functions"]["publish_protected_live_history"];
      open_direct_backtest: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_revision: number; p_name: string; p_nodes: unknown; p_edges: unknown; p_clusters: unknown; p_bar_history: boolean }
        Returns: { barHistory?: boolean } | null
      }
      renew_direct_backtest: {
        Args: { p_run_id: string; p_owner_token: string }
        Returns: boolean
      }
      finish_direct_backtest: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_status: string; p_message: string | null; p_result: unknown }
        Returns: string | null
      }
      write_leased_backtest_history_batch: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_rows: Database["public"]["Tables"]["workflow_runs"]["Insert"][] }
        Returns: undefined
      }
      complete_direct_backtest_report: {
        Args: { p_report_id: string; p_owner_token: string; p_completed_at: string }
        Returns: boolean
      }
      recover_direct_backtests: {
        Args: Record<PropertyKey, never>
        Returns: string[]
      }
      require_direct_backtest_owner: {
        Args: { p_run_id: string; p_require_live: boolean }
        Returns: undefined
      }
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
