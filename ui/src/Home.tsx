// Asking in plain words: the ask box, the answer with the plan followed and the evidence behind it, a question back or
// a plain no; then the questions asked before, each saying when it no longer stands, and a way to teach it a phrase.
// Asking goes through the same operation an agent calls (`intelligence.question.create`), one key per submission.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type KeyboardEvent, useState } from "react";
import { api, errorMessage, formatDateTime, isolate, newKey, t } from "@ferrum/client";
import { Alert, Badge, Button, ButtonLink, Field, HomeSkeleton, LoadFailed, PageHead, PageStack, placed, Queue, QueueItem, useShellTitle } from "@ferrum/kit";
import { type Answer, askAgain, changeText, dimensionLabel, figure, fingerprint, type Kept } from "./ask";
import { AnswerActions } from "./Pin";
import { ChartView } from "./records";

const ASK = "/api/app/intelligence/ask";
const QUESTIONS = "/api/app/intelligence/questions";

function Evidence({ answer }: { answer: Answer }) {
  const e = answer.evidence;
  if (!e) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className="text-muted-foreground">{t("Metric")}</dt>
      <dd>{isolate(e.metric ?? "")}</dd>
      {e.certified_by && (
        <>
          <dt className="text-muted-foreground">{t("Certified by")}</dt>
          <dd>{isolate(e.certified_by)}</dd>
        </>
      )}
      {e.certified_at && (
        <>
          <dt className="text-muted-foreground">{t("Certified at")}</dt>
          <dd>{formatDateTime(e.certified_at)}</dd>
        </>
      )}
      {e.definition && (
        <>
          <dt className="text-muted-foreground">{t("Definition")}</dt>
          <dd className="num" title={e.definition}>
            {fingerprint(e.definition)}
          </dd>
        </>
      )}
      {e.lineage && (
        <>
          <dt className="text-muted-foreground">{t("Counts")}</dt>
          <dd>{isolate(e.lineage)}</dd>
        </>
      )}
      {e.as_of && (
        <>
          <dt className="text-muted-foreground">{t("Worked out at")}</dt>
          <dd>{formatDateTime(e.as_of)}</dd>
        </>
      )}
    </dl>
  );
}

function Result({ answer }: { answer: Answer }) {
  const r = answer.result ?? {};
  if (answer.rows) {
    const by = dimensionLabel(answer.by ?? "");
    const metric = answer.metric ?? "";
    return (
      <div className="flex flex-col gap-3">
        <ChartView
          type="bar"
          title={`${metric} / ${by}`}
          x="label"
          y={["value"]}
          data={{
            columns: [
              { name: "label", label: by, type: "data", role: "dimension" },
              { name: "value", label: metric, type: "decimal", role: "measure" },
            ],
            rows: answer.rows.map((x) => ({ label: x.label, value: x.value })),
          }}
        />
        <table className="w-full text-sm">
          <caption className="sr-only">{`${metric} / ${by}`}</caption>
          <thead>
            <tr>
              <th scope="col" className="text-start">
                {by}
              </th>
              <th scope="col" className="text-end">
                {metric}
              </th>
            </tr>
          </thead>
          <tbody>
            {answer.rows.map((x) => (
              <tr key={x.key ?? "(none)"}>
                <th scope="row" className="text-start font-normal">
                  {isolate(x.label)}
                </th>
                <td className="num text-end">{figure(x.value, answer.unit)}</td>
              </tr>
            ))}
            {answer.others != null && (
              <tr>
                <th scope="row" className="text-start font-normal">
                  {t("Everything else")}
                </th>
                <td className="num text-end">{figure(answer.others, answer.unit)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }
  if (r.from && r.to) {
    return (
      <div className="flex flex-col gap-1">
        <p className="num text-2xl font-semibold">{changeText(r.change, r.change_percent, r.unit)}</p>
        <p className="text-sm text-muted-foreground">
          {placed(t("{from} in the period from {fromStart}, {to} in the period from {toStart}"), {
            from: figure(r.from.value, r.unit),
            fromStart: r.from.start,
            to: figure(r.to.value, r.unit),
            toStart: r.to.start,
          })}
        </p>
      </div>
    );
  }
  if (r.points) {
    return (
      <div className="flex flex-col gap-3">
      <ChartView
        type="line"
        title={answer.evidence?.metric ?? t("The value for each period")}
        x="start"
        y={["value"]}
        data={{
          columns: [
            { name: "start", label: t("Period"), type: "date", role: "dimension" },
            { name: "value", label: answer.evidence?.metric ?? t("Value"), type: "decimal", role: "measure" },
          ],
          rows: r.points.map((p) => ({ start: p.start, value: p.value })),
        }}
      />
      <table className="w-full text-sm">
        <caption className="sr-only">{t("The value for each period")}</caption>
        <thead>
          <tr>
            <th scope="col" className="text-start">
              {t("Period from")}
            </th>
            <th scope="col" className="text-end">
              {t("Value")}
            </th>
          </tr>
        </thead>
        <tbody>
          {r.points.map((p) => (
            <tr key={p.start}>
              <th scope="row" className="text-start font-normal">
                {p.start}
                {p.partial && <Badge tone="amber">{t("Not over yet")}</Badge>}
              </th>
              <td className="num text-end">{figure(p.value, r.unit)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    );
  }
  return <p className="num text-3xl font-semibold">{figure(r.value, r.unit)}</p>;
}

function Said({ answer, onAsk }: { answer: Answer; onAsk: (option: string) => void }) {
  if (answer.status === "ask_back") {
    return (
      <Alert tone="info">
        <p>{answer.question ?? t("Which of these did you mean?")}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {(answer.options ?? []).map((o) => (
            <Button key={o} size="sm" onClick={() => onAsk(o)}>
              {isolate(o)}
            </Button>
          ))}
        </div>
      </Alert>
    );
  }
  if (answer.status === "declined") {
    return (
      <Alert tone="warning">
        <p className="font-medium">{t("Not answered")}</p>
        <p>{answer.reason}</p>
      </Alert>
    );
  }
  return (
    <section className="flex flex-col gap-3" aria-label={t("Answer")}>
      <Result answer={answer} />
      <AnswerActions answer={answer} />
      {answer.plan && (
        <p className="text-sm">
          <span className="font-medium">{t("What was done:")}</span> {answer.plan}
        </p>
      )}
      {(answer.limits ?? []).map((l) => (
        <Alert key={l} tone="warning">
          {l}
        </Alert>
      ))}
      {(answer.notes ?? []).map((n) => (
        <Alert key={n} tone="info">
          {n}
        </Alert>
      ))}
      {(answer.examples_used ?? []).length > 0 && (
        <p className="text-sm text-muted-foreground">{placed(t("Taken to mean: {examples}"), { examples: isolate((answer.examples_used ?? []).join("; ")) })}</p>
      )}
      <Evidence answer={answer} />
    </section>
  );
}

function Teach() {
  const [phrase, setPhrase] = useState("");
  const [metric, setMetric] = useState("");
  const teach = useMutation({ mutationFn: () => api.post(`/api/app/intelligence/feedback`, { phrase, metric }, { idempotencyKey: newKey() }) });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        teach.mutate();
      }}
    >
      <Field label={t("A phrase people here use")}>
        <input className="input" value={phrase} maxLength={140} onChange={(e) => setPhrase(e.target.value)} />
      </Field>
      <Field label={t("The certified metric it means")}>
        <input className="input" value={metric} maxLength={140} onChange={(e) => setMetric(e.target.value)} />
      </Field>
      <div>
        <Button type="submit" loading={teach.isPending} disabled={!phrase.trim() || !metric.trim()}>
          {t("Propose it")}
        </Button>
      </div>
      {teach.isSuccess && <Alert tone="success">{t("Proposed: a steward other than you accepts it before it is used.")}</Alert>}
      {teach.isError && <Alert tone="error">{errorMessage(teach.error)}</Alert>}
    </form>
  );
}

export function Home() {
  useShellTitle(t("Intelligence"));
  const qc = useQueryClient();
  const [question, setQuestion] = useState("");
  const asked = useQuery({ queryKey: ["intelligence", "questions"], queryFn: () => api.get<{ questions: Kept[] }>(QUESTIONS).then((r) => r.questions) });
  const ask = useMutation({
    // One key per submission: a request the network sends twice keeps one question.
    mutationFn: (q: string) => api.post<Answer>(ASK, { question: q }, { idempotencyKey: newKey() }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["intelligence", "questions"] }),
  });
  const submit = (q: string) => {
    if (q.trim()) ask.mutate(q.trim());
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit(question);
    }
  };
  return (
    <PageStack>
      <PageHead title={t("Ask about a certified metric")} actions={<ButtonLink to="/e/Example">{t("Examples")}</ButtonLink>} />
      <form
        className="flex flex-col gap-2"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          submit(question);
        }}
      >
        <Field label={t("Your question")} hint={t("Name a certified metric, and a period if you want it period by period: “Company customers by month for the last 6 months”.")}>
          <textarea className="input" rows={2} maxLength={500} value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={keys} />
        </Field>
        <div>
          <Button type="submit" variant="primary" loading={ask.isPending} disabled={!question.trim()}>
            {t("Ask")}
          </Button>
        </div>
      </form>
      {ask.isError && (
        <Alert tone="error" action={undefined}>
          {errorMessage(ask.error)}
        </Alert>
      )}
      {ask.data && (
        <Said
          answer={ask.data}
          onAsk={(option) => {
            const again = askAgain(ask.variables ?? question, option);
            setQuestion(again);
            submit(again);
          }}
        />
      )}
      {asked.isPending ? (
        <HomeSkeleton />
      ) : asked.isError ? (
        <LoadFailed error={asked.error} onRetry={() => void asked.refetch()} />
      ) : (
        <Queue title={t("Questions you asked")} count={asked.data.length} empty={t("You have not asked anything yet.")}>
          {asked.data.map((q) => (
            <QueueItem
              key={q.id}
              to={`/e/Question/${q.id}`}
              title={isolate(q.question)}
              meta={q.stale ? <span role="status">{q.stale}</span> : undefined}
              trailing={<Badge tone={q.outcome === "Answered" ? "green" : q.outcome === "Declined" ? "amber" : "neutral"}>{t(q.outcome)}</Badge>}
            />
          ))}
        </Queue>
      )}
      <section className="flex flex-col gap-2" aria-label={t("Teach it a phrase")}>
        <h2 className="text-base font-semibold">{t("Teach it a phrase")}</h2>
        <Teach />
      </section>
    </PageStack>
  );
}
