import type { ReportingTables } from "../../../coreza-backend/src/reporting/database";
export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "12.2.3 (519615d)"
  }
  public: {
    Tables: ReportingTables & {



      backtests: {
        Row: {
          workflow_run_id: string | null
          commission_rate: number | null
          completed_at: string | null
          created_at: string
          data_frequency: string
          description: string | null
          end_date: string
          error_message: string | null
          id: string
          initial_capital: number
          name: string
          slippage_rate: number | null
          start_date: string
          started_at: string | null
          status: string
          user_id: string
          workflow_id: string
        }
        Insert: {
          workflow_run_id?: string | null
          commission_rate?: number | null
          completed_at?: string | null
          created_at?: string
          data_frequency?: string
          description?: string | null
          end_date: string
          error_message?: string | null
          id?: string
          initial_capital?: number
          name: string
          slippage_rate?: number | null
          start_date: string
          started_at?: string | null
          status?: string
          user_id: string
          workflow_id: string
        }
        Update: {
          workflow_run_id?: string | null
          commission_rate?: number | null
          completed_at?: string | null
          created_at?: string
          data_frequency?: string
          description?: string | null
          end_date?: string
          error_message?: string | null
          id?: string
          initial_capital?: number
          name?: string
          slippage_rate?: number | null
          start_date?: string
          started_at?: string | null
          status?: string
          user_id?: string
          workflow_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "backtests_workflow_run_id_fkey"
            columns: ["workflow_run_id"]
            isOneToOne: true
            referencedRelation: "workflow_runs"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "backtests_workflow_id_fkey"
            columns: ["workflow_id"]
            isOneToOne: false
            referencedRelation: "workflows"
            referencedColumns: ["id"]
          },
        ]
      }
      coreza_chat_history: {
        Row: {
          created_at: string
          id: number
          message: Json
          session_id: string
        }
        Insert: {
          created_at?: string
          id?: number
          message: Json
          session_id: string
        }
        Update: {
          created_at?: string
          id?: number
          message?: Json
          session_id?: string
        }
        Relationships: []
      }
      live_fills: {
        Row: {
          algo_id: string | null
          broker: string
          commission: number
          commission_asset: string | null
          created_at: string
          credential_id: string
          event_time: string
          execution_id: string | null
          fill_id: string
          fill_status: string | null
          id: string
          limit_price: number | null
          order_id: string | null
          order_type: string | null
          price: number
          qty: number
          quote_qty: number | null
          reject_reason: string | null
          side: string
          stop_price: number | null
          symbol: string
          tag: string | null
          timeInForce: string | null
          trail_percent: number | null
          trail_price: number | null
          user_id: string
          workflow_id: string | null
        }
        Insert: {
          algo_id?: string | null
          broker: string
          commission?: number
          commission_asset?: string | null
          created_at?: string
          credential_id: string
          event_time: string
          execution_id?: string | null
          fill_id: string
          fill_status?: string | null
          id?: string
          limit_price?: number | null
          order_id?: string | null
          order_type?: string | null
          price: number
          qty: number
          quote_qty?: number | null
          reject_reason?: string | null
          side: string
          stop_price?: number | null
          symbol: string
          tag?: string | null
          timeInForce?: string | null
          trail_percent?: number | null
          trail_price?: number | null
          user_id: string
          workflow_id?: string | null
        }
        Update: {
          algo_id?: string | null
          broker?: string
          commission?: number
          commission_asset?: string | null
          created_at?: string
          credential_id?: string
          event_time?: string
          execution_id?: string | null
          fill_id?: string
          fill_status?: string | null
          id?: string
          limit_price?: number | null
          order_id?: string | null
          order_type?: string | null
          price?: number
          qty?: number
          quote_qty?: number | null
          reject_reason?: string | null
          side?: string
          stop_price?: number | null
          symbol?: string
          tag?: string | null
          timeInForce?: string | null
          trail_percent?: number | null
          trail_price?: number | null
          user_id?: string
          workflow_id?: string | null
        }
        Relationships: []
      }

      projects: {
        Row: {
          created_at: string
          description: string | null
          id: string
          name: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          name: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          name?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      user_credentials: {
        Row: {
          auth_tag: string | null
          client_json: Json | null
          created_at: string | null
          dek_wrapped: string | null
          enc_payload: string | null
          enc_version: number | null
          id: string
          is_encrypted: boolean | null
          iv: string | null
          key_algo: string | null
          key_ref: string | null
          name: string
          scopes: string | null
          service_type: string
          token_json: Json | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          auth_tag?: string | null
          client_json?: Json | null
          created_at?: string | null
          dek_wrapped?: string | null
          enc_payload?: string | null
          enc_version?: number | null
          id?: string
          is_encrypted?: boolean | null
          iv?: string | null
          key_algo?: string | null
          key_ref?: string | null
          name: string
          scopes?: string | null
          service_type: string
          token_json?: Json | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          auth_tag?: string | null
          client_json?: Json | null
          created_at?: string | null
          dek_wrapped?: string | null
          enc_payload?: string | null
          enc_version?: number | null
          id?: string
          is_encrypted?: boolean | null
          iv?: string | null
          key_algo?: string | null
          key_ref?: string | null
          name?: string
          scopes?: string | null
          service_type?: string
          token_json?: Json | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "user_credentials_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["user_id"]
          },
        ]
      }
      users: {
        Row: {
          created_at: string | null
          first_name: string
          id: string
          last_name: string
          location: string | null
          phone: string | null
          selected_markets: string[] | null
          timezone: string | null
          updated_at: string | null
          user_id: string | null
        }
        Insert: {
          created_at?: string | null
          first_name: string
          id?: string
          last_name: string
          location?: string | null
          phone?: string | null
          selected_markets?: string[] | null
          timezone?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Update: {
          created_at?: string | null
          first_name?: string
          id?: string
          last_name?: string
          location?: string | null
          phone?: string | null
          selected_markets?: string[] | null
          timezone?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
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
          workflow_version_id: string | null
          variable_revision: string | null
          protected_live_publication: Json | null
          cancel_acknowledged_at: string | null
          cancel_requested_at: string | null
          completed_at: string | null
          edge_count: number | null
          edges: Json | null
          error_message: string | null
          execution_id: string | null
          id: string
          idempotency_key: string | null
          initiated_by: string | null
          node_clusters: Json
          node_count: number | null
          nodes: Json | null
          request_fingerprint: string | null
          result: Json | null
          schedule_key: string | null
          scope_cluster_id: string | null
          scope_kind: string
          scope_snapshot: Json
          source_workflow_revision: number | null
          started_at: string
          status: string
          workflow_id: string
        }
        Insert: {
          workflow_version_id?: string | null
          variable_revision?: string | null
          cancel_acknowledged_at?: string | null
          cancel_requested_at?: string | null
          completed_at?: string | null
          edge_count?: number | null
          edges?: Json | null
          error_message?: string | null
          execution_id?: string | null
          id?: string
          idempotency_key?: string | null
          initiated_by?: string | null
          node_clusters?: Json
          node_count?: number | null
          nodes?: Json | null
          request_fingerprint?: string | null
          result?: Json | null
          schedule_key?: string | null
          scope_cluster_id?: string | null
          scope_kind?: string
          scope_snapshot?: Json
          source_workflow_revision?: number | null
          started_at?: string
          status: string
          workflow_id: string
        }
        Update: {
          workflow_version_id?: string | null
          variable_revision?: string | null
          cancel_acknowledged_at?: string | null
          cancel_requested_at?: string | null
          completed_at?: string | null
          edge_count?: number | null
          edges?: Json | null
          error_message?: string | null
          execution_id?: string | null
          id?: string
          idempotency_key?: string | null
          initiated_by?: string | null
          node_clusters?: Json
          node_count?: number | null
          nodes?: Json | null
          request_fingerprint?: string | null
          result?: Json | null
          schedule_key?: string | null
          scope_cluster_id?: string | null
          scope_kind?: string
          scope_snapshot?: Json
          source_workflow_revision?: number | null
          started_at?: string
          status?: string
          workflow_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workflow_runs_workflow_version_id_fkey"
            columns: ["workflow_version_id"]
            isOneToOne: false
            referencedRelation: "workflow_versions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workflow_runs_initiated_by_fkey"
            columns: ["initiated_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["user_id"]
          },
          {
            foreignKeyName: "workflow_runs_workflow_id_fkey"
            columns: ["workflow_id"]
            isOneToOne: false
            referencedRelation: "workflows"
            referencedColumns: ["id"]
          },
        ]
      }
      workflow_versions: {
        Row: {
          source_workflow_revision: number | null
          change_description: string | null
          created_at: string | null
          created_by: string | null
          edge_count: number
          edges: Json
          id: string
          is_active: boolean | null
          name: string
          node_clusters: Json
          node_count: number
          nodes: Json
          version_number: number
          workflow_id: string
        }
        Insert: {
          source_workflow_revision?: number | null
          change_description?: string | null
          created_at?: string | null
          created_by?: string | null
          edge_count: number
          edges: Json
          id?: string
          is_active?: boolean | null
          name: string
          node_clusters?: Json
          node_count: number
          nodes: Json
          version_number: number
          workflow_id: string
        }
        Update: {
          source_workflow_revision?: number | null
          change_description?: string | null
          created_at?: string | null
          created_by?: string | null
          edge_count?: number
          edges?: Json
          id?: string
          is_active?: boolean | null
          name?: string
          node_clusters?: Json
          node_count?: number
          nodes?: Json
          version_number?: number
          workflow_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workflow_versions_workflow_id_fkey"
            columns: ["workflow_id"]
            isOneToOne: false
            referencedRelation: "workflows"
            referencedColumns: ["id"]
          },
        ]
      }
      workflows: {
        Row: {
          active_execution_id: string | null
          active_workflow_version_id: string | null
          backtest_execution_history_enabled: boolean | null
          created_at: string | null
          edges: Json
          execute_all_node_delay_seconds: number
          id: string
          is_active: boolean | null
          name: string
          node_clusters: Json
          nodes: Json
          persistent_state: Json | null
          project_id: string | null
          revision: number
          schedule_cron: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          active_execution_id?: string | null
          active_workflow_version_id?: string | null
          backtest_execution_history_enabled?: boolean | null
          created_at?: string | null
          edges: Json
          execute_all_node_delay_seconds?: number
          id?: string
          is_active?: boolean | null
          name: string
          node_clusters?: Json
          nodes: Json
          persistent_state?: Json | null
          project_id?: string | null
          revision?: number
          schedule_cron?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          active_execution_id?: string | null
          active_workflow_version_id?: string | null
          backtest_execution_history_enabled?: boolean | null
          created_at?: string | null
          edges?: Json
          execute_all_node_delay_seconds?: number
          id?: string
          is_active?: boolean | null
          name?: string
          node_clusters?: Json
          nodes?: Json
          persistent_state?: Json | null
          project_id?: string | null
          revision?: number
          schedule_cron?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workflows_active_workflow_version_id_fkey"
            columns: ["active_workflow_version_id"]
            isOneToOne: false
            referencedRelation: "workflow_versions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workflows_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "workflows_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["user_id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      open_direct_backtest: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_revision: number; p_name: string; p_nodes: Json; p_edges: Json; p_clusters: Json; p_bar_history: boolean }
        Returns: Json
      }
      renew_direct_backtest: {
        Args: { p_run_id: string; p_owner_token: string }
        Returns: boolean
      }
      finish_direct_backtest: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_status: string; p_message: string | null; p_result: Json }
        Returns: string | null
      }
      write_leased_backtest_history_batch: {
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_owner_token: string; p_rows: Json }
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
        Args: { p_run_id: string; p_workflow_id: string; p_user_id: string; p_rows: Json }
        Returns: undefined
      }
      cluster_hierarchy_write_ready: { Args: never; Returns: boolean }
      save_workflow_document: {
        Args: {
          p_cluster_format_version?: number
          p_edges?: Json
          p_expected_revision: number
          p_name?: string
          p_node_clusters?: Json
          p_nodes?: Json
          p_project_id?: string
          p_user_id: string
          p_workflow_id: string
        }
        Returns: {
          active_execution_id: string | null
          backtest_execution_history_enabled: boolean | null
          created_at: string | null
          edges: Json
          execute_all_node_delay_seconds: number
          id: string
          is_active: boolean | null
          name: string
          node_clusters: Json
          nodes: Json
          persistent_state: Json | null
          project_id: string | null
          revision: number
          schedule_cron: string | null
          updated_at: string | null
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "workflows"
          isOneToOne: true
          isSetofReturn: false
        }
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
