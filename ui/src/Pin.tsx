// What a person does with an answer: pin its figure to a dashboard (Metrics' operation `add_to_dashboard`, called as
// the signed-in person: their right to change the dashboard is the platform's check) and follow the metric in Metrics.

import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, docPath, errorMessage, newKey, shell, t } from "@ferrum/client";
import { Alert, Button, ButtonLink, Dialog, Field, toast } from "@ferrum/kit";
import { can, LinkInput, useEntityMeta } from "./records";
import type { Answer } from "./ask";

/** The metric's record (its id), read as the person: none when they may not read it. */
function useMetricId(metric: string | undefined) {
  return useQuery({
    queryKey: ["intelligence", "metric", metric],
    enabled: !!metric,
    queryFn: () => api.get<{ rows: { id: string }[] }>(docPath("Metric"), { filters: JSON.stringify([["metric_name", "=", metric]]), limit: 1 }).then((r) => r.rows[0]?.id ?? null),
  });
}

function PinDialog({ answer, metricId, onClose }: { answer: Answer; metricId: string | null | undefined; onClose: () => void }) {
  const [dashboard, setDashboard] = useState<string | null>(null);
  // One key per open dialog: pressing twice is one request.
  const [key] = useState(newKey);
  const view = answer.result?.points ? "series" : "number";
  const pin = useMutation({
    mutationFn: async () => {
      if (!metricId) throw new Error(t("That metric is not readable now"));
      return api.post<{ added: boolean; dashboard: string }>(docPath("Metric", metricId, "add_to_dashboard"), { dashboard, view }, { idempotencyKey: key });
    },
    onSuccess: (r) => {
      toast(r.added ? t("Pinned") : t("It is already on that dashboard"));
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("Pin to a dashboard")}
      footer={
        <Button variant="primary" loading={pin.isPending} disabled={!dashboard} onClick={() => pin.mutate()}>
          {t("Pin")}
        </Button>
      }
    >
      <Field label={t("Dashboard")}>
        <LinkInput to="Dashboard" value={dashboard} onChange={(id) => setDashboard(id)} />
      </Field>
      {pin.isError && <Alert tone="error">{errorMessage(pin.error)}</Alert>}
    </Dialog>
  );
}

/** Pin and follow, under an answered value, series or change. A breakdown has no tile to pin. */
export function AnswerActions({ answer }: { answer: Answer }) {
  const metric = answer.evidence?.metric;
  const [pinning, setPinning] = useState(false);
  const dashboard = useEntityMeta("Dashboard");
  const id = useMetricId(metric);
  const apps = useQuery({ queryKey: ["intelligence", "apps"], queryFn: () => shell().apps().catch(() => []) });
  if (answer.status !== "answered" || answer.kind === "breakdown" || !metric) return null;
  const mayPin = can(dashboard.data?.permissions, "write");
  // A launcher that lists nothing says nothing about Metrics: only a list without it hides the link.
  const hasMetrics = !apps.data?.length || apps.data.some((a) => a.app === "metrics");
  return (
    <div className="flex flex-wrap gap-2">
      {mayPin && (
        <Button size="sm" onClick={() => setPinning(true)}>
          {t("Pin to a dashboard")}
        </Button>
      )}
      {hasMetrics && id.data && (
        <ButtonLink size="sm" href={`/kpis/e/MetricSubscription/new?metric=${encodeURIComponent(id.data)}`}>
          {t("Follow in Metrics")}
        </ButtonLink>
      )}
      {pinning && <PinDialog answer={answer} metricId={id.data} onClose={() => setPinning(false)} />}
    </div>
  );
}
