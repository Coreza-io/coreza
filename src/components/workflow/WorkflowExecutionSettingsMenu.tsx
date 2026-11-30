import { type FormEvent, useId, useState } from "react";
import { Download, MoreHorizontal, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import {
  MAX_EXECUTE_ALL_NODE_DELAY_SECONDS,
  type WorkflowExecutionSettings,
} from "@/domain/workflowExecutionSettings";

interface Props {
  settings: WorkflowExecutionSettings;
  disabled?: boolean;
  onSave: (settings: Partial<WorkflowExecutionSettings>) => Promise<void>;
  onUpload: () => void;
  onDownload: () => void;
}

export function WorkflowExecutionSettingsMenu({ settings, disabled, onSave, onUpload, onDownload }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<boolean>();
  const [delay, setDelay] = useState<string>();
  const delayValue = delay ?? String(settings.execute_all_node_delay_seconds);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleOpenChange = (next: boolean) => {
    if (saving) return;
    if (next) {
      setHistory(undefined);
      setDelay(undefined);
      setError("");
    }
    setOpen(next);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || disabled) return;
    const seconds = Number(delayValue);
    if (!delayValue.trim() || !Number.isFinite(seconds) || seconds < 0 || seconds > MAX_EXECUTE_ALL_NODE_DELAY_SECONDS) {
      setError("Enter a valid delay in seconds.");
      return;
    }
    const changes: Partial<WorkflowExecutionSettings> = {};
    if (history !== undefined) changes.backtest_execution_history_enabled = history;
    if (seconds !== settings.execute_all_node_delay_seconds) changes.execute_all_node_delay_seconds = seconds;
    if (!Object.keys(changes).length) {
      setOpen(false);
      return;
    }

    setSaving(true);
    setError("");
    try {
      await onSave(changes);
      setOpen(false);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save workflow settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover modal open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          aria-label="Workflow settings"
          title="Workflow settings"
          variant="outline"
          size="icon"
          className="h-10 w-10"
        >
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="Workflow settings">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`${id}-history`}>Log backtest execution history</Label>
            <Switch id={`${id}-history`} checked={history ?? settings.backtest_execution_history_enabled} onCheckedChange={setHistory} disabled={saving || disabled} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-delay`}>Execute All delay (seconds)</Label>
            <Input
              id={`${id}-delay`}
              type="number"
              min={0}
              max={MAX_EXECUTE_ALL_NODE_DELAY_SECONDS}
              step="any"
              required
              value={delayValue}
              onChange={(event) => setDelay(event.target.value)}
              disabled={saving || disabled}
            />
            <p className="text-xs text-muted-foreground">Wait after each node so its highlight is visible. Use 0 to skip the delay.</p>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" size="sm" disabled={saving || disabled}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
        </form>
        <div className="mt-4 border-t pt-2">
          <Button type="button" variant="ghost" className="w-full justify-start gap-2" disabled={saving}
            onClick={() => { onUpload(); setOpen(false); }}>
            <Upload className="h-4 w-4" /> Upload workflow
          </Button>
          <Button type="button" variant="ghost" className="w-full justify-start gap-2" disabled={saving}
            onClick={() => { onDownload(); setOpen(false); }}>
            <Download className="h-4 w-4" /> Download workflow
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
