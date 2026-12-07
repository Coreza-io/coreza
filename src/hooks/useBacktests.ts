import { reportingPages } from "@/lib/reportingPages";
import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

export type BacktestStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

const BACKTEST_STATUSES: BacktestStatus[] = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
];

const toBacktestStatus = (value: unknown): BacktestStatus => {
  return BACKTEST_STATUSES.includes(value as BacktestStatus)
    ? (value as BacktestStatus)
    : "pending";
};

export interface Backtest {
  id: string;
  name: string;
  workflow_id: string;
  workflow_name?: string;
  status: BacktestStatus;
  total_return?: number;
  sharpe_ratio?: number;
  total_trades?: number;
  created_at?: string;
  execution_started_at?: string;
  completed_at?: string;
  execution_id?: string;
}

export const useBacktests = (enabled = true) => {
  const { user } = useAuth();
  const [backtests, setBacktests] = useState<Backtest[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadBacktests = useCallback(async () => {
    if (!enabled || !user) {
      setBacktests([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const data = await reportingPages(() => supabase
        .from("backtests")
        .select(
          `
          id,
          name,
          workflow_id,
          status,
          created_at,
          completed_at,
          workflows(name),
          live_strategies!inner(
            total_return,
            sharpe_ratio,
            total_trades,
            execution_started_at:metrics_context->>backtest_execution_started_at
          )
        `,
        )
        .eq("user_id", user.id)
        .order("created_at", { ascending: false }).order("id", { ascending: false }));

      const parsed = (data || []).map((item: any) => ({
        id: item.id,
        name: item.name,
        workflow_id: item.workflow_id,
        workflow_name: item.workflows?.name,
        status: toBacktestStatus(item.status),
        total_return: item.live_strategies?.total_return,
        sharpe_ratio: item.live_strategies?.sharpe_ratio,
        total_trades: item.live_strategies?.total_trades,
        created_at: item.created_at,
        execution_started_at: item.live_strategies?.execution_started_at ?? undefined,
        completed_at: item.completed_at ?? undefined,
      }));

      setBacktests(parsed);
    } catch (err: any) {
      console.error("Error loading backtests", err);
      setError(err.message || "Failed to load backtests");
    } finally {
      setLoading(false);
    }
  }, [enabled, user]);

  useEffect(() => {
    if (!enabled) {
      setBacktests([]);
      setLoading(false);
      setError(null);
      return;
    }

    loadBacktests();
  }, [enabled, loadBacktests, user]);

  useEffect(() => {
    if (!enabled || !user) return;

    const channel = supabase
      .channel("backtests-status")
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "backtests",
          filter: `user_id=eq.${user.id}`,
        },
        () => {
          loadBacktests();
        },
      )
      .subscribe();

    return () => {
      channel.unsubscribe();
    };
  }, [enabled, loadBacktests, user]);

  const stats = useMemo(() => {
    return backtests.reduce(
      (acc, backtest) => {
        acc.total += 1;
        const status = toBacktestStatus(backtest.status);
        acc[status] += 1;
        return acc;
      },
      { total: 0, pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 },
    );
  }, [backtests]);

  return {
    backtests,
    loading,
    error,
    stats,
    refetch: loadBacktests,
  };
};
