//! Answering a question: the certified metrics the asker may read, what the question is taken to mean,
//! the plan said before anything is read, the answer read through Metrics' own endpoint with the asker's
//! rights, and the evidence behind it. A question back when it is not sure, and a plain no, with why, when
//! it cannot answer: an honest abstention is an answer. Every question is kept, for the person who asked.

use crate::intent::{CHANGE_PERIODS, Intent, MAX_QUESTION, MetricInfo, Provider, ProviderError, Rules, Understood};
use ferrum_domain::util::elevated;
use ferrum_kernel::capability::Invocation;
use ferrum_kernel::value::{decimal_value, parse_decimal};
use ferrum_kernel::{Ctx, Doc, DocHook, Error, Filter, HookCtx, Kernel, ListQuery, Result};
use serde_json::{Value, json};
use std::time::Duration;

/// The certified metrics `ctx` may read, by name, and what Metrics says about each.
async fn readable(k: &Kernel, ctx: &Ctx) -> Result<Vec<Doc>> {
    let q = ListQuery { filters: vec![Filter::eq("status", "Certified")], limit: Some(500), ..Default::default() };
    match k.list(ctx, "Metric", &q).await {
        Ok(page) => Ok(page.rows),
        Err(Error::Forbidden(_)) => Err(Error::Forbidden("asking needs a role that reads certified metrics (Metric Reader)".into())),
        Err(e) => Err(e),
    }
}

/// [`readable`], for the site.
pub(crate) async fn readable_for(k: &Kernel, ctx: &Ctx) -> Result<Vec<Doc>> {
    readable(k, ctx).await
}

/// One of Metrics' read operations (`metrics.metric.value`, `.series`) through the gate, as `ctx`: the asker's own
/// rights to the records it counts, never the system's (DECISIONS, "Reads for a caller are made as the caller").
async fn metrics(k: &Kernel, ctx: &Ctx, metric: &Doc, op: &str, params: Value) -> Result<Value> {
    let id = metric.get("id").cloned().ok_or_else(|| Error::invalid("that metric is not readable now"))?;
    let inv = Invocation::new(format!("metrics.metric.{op}"), json!({"id": id, "params": params}));
    match k.invoke(ctx, inv).await {
        Ok(r) => Ok(r.result),
        Err(e) if e.code() == "capability_unavailable" && op == "breakdown" => Err(Error::invalid("this workspace's Metrics cannot break a figure down yet")),
        Err(e) if e.code() == "capability_unavailable" => Err(Error::invalid("Metrics is not installed here")),
        Err(e) => Err(e),
    }
}

/// What a metric's steward declared it may be broken down by: its `dimensions` text split on commas, trimmed, empties
/// dropped.
fn dimensions_of(d: &Doc) -> Vec<String> {
    text(d, "dimensions").map(|t| t.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()).unwrap_or_default()
}

fn text(d: &Doc, k: &str) -> Option<String> {
    d.get(k).and_then(Value::as_str).map(str::to_string)
}

/// Asks, answers and keeps the question. The answer is one of `answered`, `ask_back` or `declined`.
/// Longest a question may take, understanding and reading together (FLC-AI-005).
pub const ASK_SECS: u64 = 20;
/// Most times a provider is asked about one question: once, and twice again when what it said cannot be used.
pub const MAX_TRIES: usize = 3;

pub async fn ask(k: &Kernel, ctx: &Ctx, provider: &dyn Provider, question: &str) -> Result<Value> {
    ask_within(k, ctx, provider, question, Duration::from_secs(ASK_SECS)).await
}

/// What the provider makes of the question (FLC-AI-005): asked again, at most [`MAX_TRIES`] in all, when it names
/// a metric the asker cannot read; still unusable after that, the question is declined, never guessed at.
async fn understand(provider: &dyn Provider, question: &str, infos: &[MetricInfo]) -> Understood {
    let unusable = |said: &std::result::Result<Understood, ProviderError>| match said {
        Ok(Understood::Intent { intent, .. }) if !infos.iter().any(|m| m.name == intent.metric()) => {
            Some(format!("there is no certified metric this person can read called {}", intent.metric()))
        }
        _ => None,
    };
    let mut said = provider.understand(question, infos).await;
    let mut tries = 1;
    while let Some(problem) = unusable(&said) {
        if tries >= MAX_TRIES {
            return Understood::Decline { reason: format!("What it understood named no metric you can read, after {MAX_TRIES} tries, so nothing was read.") };
        }
        tries += 1;
        said = provider.repair(question, infos, &problem).await;
    }
    said.unwrap_or_else(|e| Understood::Decline { reason: format!("What should understand questions could not ({}), so nothing was guessed.", e.0) })
}

/// The workspace's accepted examples, phrase and the metric it means (FLC-AI-007): proposed by whoever asks, used
/// only once someone other than the proposer has accepted it, and only here: examples are the workspace's records.
async fn accepted_examples(k: &Kernel, ctx: &Ctx) -> Result<Vec<(String, String)>> {
    let q = ListQuery { filters: vec![Filter::eq("status", "Accepted")], limit: Some(200), ..Default::default() };
    let rows = k.list(&elevated(ctx), "Example", &q).await?.rows;
    Ok(rows.iter().filter_map(|r| Some((text(r, "phrase")?.to_lowercase(), text(r, "metric")?))).collect())
}

/// The question with each accepted example's phrase replaced by the metric it means, where the asker may read that
/// metric: an example never reaches what its asker cannot. What was used, for the record.
/// The question is lower-cased once and searched and replaced in that same text, so every index is one of its own char
/// boundaries: a letter whose lower case is longer or shorter ("İ", "ẞ") cannot shift it. Understanding lower-cases the
/// question anyway.
fn with_examples(question: &str, examples: &[(String, String)], infos: &[MetricInfo]) -> (String, Vec<String>) {
    let mut q = question.to_lowercase();
    let mut used = vec![];
    for (phrase, metric) in examples {
        if phrase.trim().is_empty() || !infos.iter().any(|m| &m.name == metric) {
            continue;
        }
        if let Some(at) = q.find(phrase.as_str()) {
            q.replace_range(at..at + phrase.len(), metric);
            used.push(format!("{phrase} means {metric}"));
        }
    }
    (q, used)
}

/// A question as it enters: trimmed, 1 to [`MAX_QUESTION`] characters (not bytes).
pub(crate) fn checked(question: &str) -> Result<&str> {
    let question = question.trim();
    if question.is_empty() || question.chars().count() > MAX_QUESTION {
        return Err(Error::field("question", format!("is 1 to {MAX_QUESTION} characters")));
    }
    Ok(question)
}

/// [`ask`] within `budget`: past it, what was under way is dropped and the question declined (FLC-AI-005). It answers
/// and keeps nothing: a question is kept only by asking it as the operation `intelligence.question.create`
/// ([`QuestionHook`]), which answers with the rules.
pub async fn ask_within(k: &Kernel, ctx: &Ctx, provider: &dyn Provider, question: &str, budget: Duration) -> Result<Value> {
    Ok(answer(k, ctx, provider, question, budget).await?.answer)
}

/// What a question came to, worked out as `ctx` (their own rights): what its Question keeps.
struct Answered {
    outcome: &'static str,
    intent: Value,
    plan: Option<String>,
    answer: Value,
    reason: Option<String>,
}

async fn answer(k: &Kernel, ctx: &Ctx, provider: &dyn Provider, question: &str, budget: Duration) -> Result<Answered> {
    let question = checked(question)?;
    let docs = readable(k, ctx).await?;
    let infos: Vec<MetricInfo> =
        docs.iter().filter_map(|d| Some(MetricInfo { name: text(d, "metric_name")?, unit: text(d, "unit"), dimensions: dimensions_of(d) })).collect();
    let examples = accepted_examples(k, ctx).await?;
    let (asked, used) = with_examples(question, &examples, &infos);
    let work = async {
        let understood = understand(provider, &asked, &infos).await;
        respond(k, ctx, provider, understood, &docs).await
    };
    let (outcome, intent, plan, mut answer, reason) = match tokio::time::timeout(budget, work).await {
        Ok(done) => done,
        Err(_) => {
            let reason = format!("It did not finish within {} s, so it stopped and read nothing more.", budget.as_secs());
            ("Declined", Value::Null, None, json!({"status": "declined", "reason": reason}), Some(reason))
        }
    };
    if !used.is_empty() {
        answer["examples_used"] = json!(used);
    }
    Ok(Answered { outcome, intent, plan, answer, reason })
}

/// Asking, as an operation: a Question created through the gate (`intelligence.question.create`) by a person's screen
/// or an agent alike. Only its question is taken from the caller; everything else is worked out here, as the caller
/// (`hc.ctx`, never elevated: their own rights to the metrics and to the records they count), with the rules.
/// `ponytail:` the create's transaction stays open while Metrics reads (at most [`ASK_SECS`]); read first and record
/// after only if that is measured to hurt.
pub struct QuestionHook;

#[async_trait::async_trait]
impl DocHook for QuestionHook {
    fn name(&self) -> &'static str {
        "intelligence.question"
    }

    fn fills(&self) -> &'static [&'static str] {
        &["asked_by", "outcome", "understood_by", "intent", "plan", "answer", "reason"]
    }

    async fn before_validate(&self, hc: &mut HookCtx<'_>, doc: &mut Doc) -> Result<()> {
        // Worked out once, when it is asked; an erasure or any later write changes nothing of it here.
        if doc.get("outcome").is_some_and(|o| !o.is_null()) {
            return Ok(());
        }
        let question = checked(text(doc, "question").as_deref().unwrap_or_default())?.to_string();
        let a = answer(hc.kernel, hc.ctx, &Rules, &question, Duration::from_secs(ASK_SECS)).await?;
        let filled = json!({
            "question": question, "asked_by": hc.ctx.email, "outcome": a.outcome, "understood_by": Rules.name(),
            "intent": a.intent, "plan": a.plan, "answer": kept(&a.answer), "reason": a.reason,
        });
        doc.extend(filled.as_object().cloned().unwrap_or_default());
        Ok(())
    }
}

/// A kept answer as its asker reads it now: with who certified its metric, read from Metrics with their own rights
/// when the metric is still certified as it was answered (the kept record does not copy the address, [`kept`]).
pub(crate) async fn with_certifier(k: &Kernel, ctx: &Ctx, mut answer: Value) -> Value {
    let (Some(metric), Some(definition)) = (answer["evidence"]["metric"].as_str(), answer["evidence"]["definition"].as_str()) else {
        return answer;
    };
    let q = ListQuery { filters: vec![Filter::eq("metric_name", metric), Filter::eq("certified_hash", definition)], limit: Some(1), ..Default::default() };
    let by = k.list(ctx, "Metric", &q).await.ok().and_then(|p| p.rows.into_iter().next()).and_then(|m| text(&m, "certified_by"));
    if let Some(by) = by {
        answer["evidence"]["certified_by"] = json!(by);
    }
    answer
}

/// An answer as it is kept: without who certified the metric. That address is Metrics' to keep and to erase
/// (`Metric.certified_by`); a copy in every answer would outlive the person's erasure. The certification stays
/// identified by the metric, its definition's fingerprint and when it was certified.
fn kept(answer: &Value) -> Value {
    let mut kept = answer.clone();
    if let Some(evidence) = kept.get_mut("evidence").and_then(Value::as_object_mut) {
        evidence.remove("certified_by");
    }
    kept
}

type Responded = (&'static str, Value, Option<String>, Value, Option<String>);

/// What comes of what was understood: an answer read through Metrics, a question back, or a plain no.
async fn respond(k: &Kernel, ctx: &Ctx, provider: &dyn Provider, understood: Understood, docs: &[Doc]) -> Responded {
    match understood {
        Understood::AskBack { question: back, options } => {
            ("Asked Back", Value::Null, None, json!({"status": "ask_back", "question": back, "options": options}), None)
        }
        Understood::Decline { reason } => ("Declined", Value::Null, None, json!({"status": "declined", "reason": reason}), Some(reason)),
        Understood::Intent { intent, ignored } => {
            let plan = intent.plan();
            match answer_for(k, ctx, &intent, docs).await {
                Ok(mut a) => {
                    a["plan"] = json!(plan);
                    a["understood_by"] = json!(provider.name());
                    if !ignored.is_empty() {
                        a["notes"] =
                            json!([format!("The question also asked to {}: nothing here changes anything, so only the metric was read.", ignored.join(", "))]);
                    }
                    ("Answered", intent.json(), Some(plan), a, None)
                }
                // Metrics' own refusal is the reason: no value now, deprecated, not certified.
                Err(e) => {
                    let reason = format!("{e}");
                    ("Declined", intent.json(), Some(plan), json!({"status": "declined", "reason": reason}), Some(reason))
                }
            }
        }
    }
}

/// Whether a kept answer still stands (FLC-AI-005's sibling, FLC-SEM-009): answered from a certified definition, it
/// says so when that metric is no longer certified as it was, so an old answer is never read as today's.
pub(crate) fn staleness(question: &Doc, docs: &[Doc]) -> Option<String> {
    let answer = question.get("answer")?;
    let metric = answer.get("evidence")?.get("metric")?.as_str()?;
    let was = answer.get("evidence")?.get("definition")?.as_str()?;
    match docs.iter().find(|d| text(d, "metric_name").as_deref() == Some(metric)) {
        Some(d) if text(d, "certified_hash").as_deref() == Some(was) => None,
        Some(_) => Some(format!("Answered under an earlier certified definition of {metric}: asked again, it may differ.")),
        None => Some(format!("{metric} is not certified as it was when this was answered: asked again, it may differ, or not be answered.")),
    }
}

/// An example a person proposes, and its acceptance by someone else (FLC-AI-007).
pub struct ExampleHook;

#[async_trait::async_trait]
impl DocHook for ExampleHook {
    fn name(&self) -> &'static str {
        "intelligence.example"
    }

    fn fills(&self) -> &'static [&'static str] {
        &["proposed_by", "status", "accepted_by"]
    }

    async fn before_validate(&self, hc: &mut HookCtx<'_>, doc: &mut Doc) -> Result<()> {
        if text(doc, "proposed_by").is_none() && !hc.ctx.email.is_empty() {
            doc.insert("proposed_by".into(), json!(hc.ctx.email.to_lowercase()));
            doc.insert("status".into(), json!("Proposed"));
        }
        Ok(())
    }

    // What was accepted is what is used: an accepted example is changed by proposing another.
    async fn validate_change(&self, _: &mut HookCtx<'_>, old: Option<&Doc>, doc: &Doc) -> Result<()> {
        if let Some(o) = old
            && text(o, "status").as_deref() == Some("Accepted")
            && (text(o, "phrase") != text(doc, "phrase") || text(o, "metric") != text(doc, "metric"))
        {
            return Err(Error::Conflict("an accepted example is not changed: propose another".into()));
        }
        Ok(())
    }

    async fn action(&self, hc: &mut HookCtx<'_>, name: &str, doc: &Doc, _: &Value) -> Result<Option<Value>> {
        if name != "accept" {
            return Ok(None);
        }
        // What phrases mean here is decided by a person at a screen: never a key, an agent, a job or an app (BD-83).
        hc.ctx.person_only("accepting an example")?;
        if text(doc, "proposed_by").as_deref() == Some(hc.ctx.email.to_lowercase().as_str()) {
            return Err(Error::Forbidden("someone other than its proposer accepts an example".into()));
        }
        let id = ferrum_domain::util::id(doc, "id").ok_or_else(|| Error::internal("an example without an id"))?;
        let values = json!({"status": "Accepted", "accepted_by": hc.ctx.email.to_lowercase()});
        hc.kernel.set_values_tx(&elevated(hc.ctx), hc.tx, "Example", id, values.as_object().cloned().unwrap_or_default()).await?;
        Ok(Some(json!({"accepted": id})))
    }
}

/// What an answer cannot claim, in plain words: each external dataset its value was read from whose data is
/// older than its source allows (FLC-SEM-007), as Metrics says it.
pub(crate) fn limits_of(value: &Value) -> Vec<String> {
    value["stale"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            let source = s["source"].as_str().unwrap_or("a source");
            let within = s["fresh_within_minutes"].as_i64().unwrap_or(0);
            match s["written_at"].as_str() {
                Some(at) => format!(
                    "Read from {source}, last written at {at}: older than the {within} minutes it is to be fresh within, so this may not be today's figure."
                ),
                None => format!("Read from {source}, whose data is of no known age: this may not be today's figure."),
            }
        })
        .collect()
}

/// An answer with what it cannot claim: read from data older than its source allows, it carries those datasets
/// in its evidence and says so in its `limits`, never a total passed off as current.
pub(crate) fn bounded(mut answer: Value, value: &Value) -> Value {
    let limits = limits_of(value);
    if !limits.is_empty() {
        answer["evidence"]["stale"] = value["stale"].clone();
        answer["limits"] = json!(limits);
    }
    answer
}

/// What Metrics says for the request, with the evidence behind it.
async fn answer_for(k: &Kernel, ctx: &Ctx, intent: &Intent, docs: &[Doc]) -> Result<Value> {
    let doc =
        docs.iter().find(|d| text(d, "metric_name").as_deref() == Some(intent.metric())).ok_or_else(|| Error::invalid("that metric is not readable now"))?;
    let evidence = json!({
        "metric": intent.metric(), "certified_by": text(doc, "certified_by"), "certified_at": text(doc, "certified_at"),
        "definition": text(doc, "certified_hash"), "lineage": text(doc, "uses"), "read_with": "your own rights to the records it counts",
    });
    match intent {
        Intent::Value { .. } => {
            let v = metrics(k, ctx, doc, "value", json!({})).await?;
            let mut evidence = evidence;
            evidence["as_of"] = v["as_of"].clone();
            Ok(bounded(json!({"status": "answered", "intent": intent.json(), "result": {"value": v["value"], "unit": v["unit"]}, "evidence": evidence}), &v))
        }
        Intent::Series { period, periods, .. } => {
            let s = metrics(k, ctx, doc, "series", json!({"bucket": period.word(), "periods": periods})).await?;
            let points = s["points"].as_array().cloned().unwrap_or_default();
            let mut evidence = evidence;
            evidence["as_of"] = s["as_of"].clone();
            let chart = json!({
                "type": "line", "x": points.iter().map(|p| p["start"].clone()).collect::<Vec<_>>(),
                "y": points.iter().map(|p| p["value"].clone()).collect::<Vec<_>>(),
                "partial": points.iter().map(|p| p["partial"].clone()).collect::<Vec<_>>(),
                "unit": s["unit"],
            });
            Ok(json!({"status": "answered", "intent": intent.json(), "result": {"points": points, "unit": s["unit"]}, "chart": chart, "evidence": evidence}))
        }
        Intent::Breakdown { metric, by, top, ascending } => {
            let order = if *ascending { "asc" } else { "desc" };
            let r = metrics(k, ctx, doc, "breakdown", json!({"by": by, "top": top, "order": order})).await?;
            let mut evidence = evidence;
            evidence["as_of"] = r["as_of"].clone();
            Ok(bounded(
                json!({
                    "status": "answered", "kind": "breakdown", "intent": intent.json(), "metric": metric, "by": by,
                    "rows": r["rows"], "others": r["others"], "unit": r["unit"], "as_of": r["as_of"], "evidence": evidence,
                }),
                &r,
            ))
        }
        Intent::Change { metric, period } => {
            let s = metrics(k, ctx, doc, "series", json!({"bucket": period.word(), "periods": CHANGE_PERIODS})).await?;
            let points = s["points"].as_array().cloned().unwrap_or_default();
            let complete: Vec<&Value> = points.iter().filter(|p| p["partial"] != json!(true)).collect();
            let [.., from, to] = complete.as_slice() else {
                return Err(Error::invalid(format!("{metric} has fewer than two complete {}s to compare", period.word())));
            };
            let (change, percent) =
                change(&from["value"], &to["value"]).ok_or_else(|| Error::invalid(format!("{metric} has no value for one of the two {}s", period.word())))?;
            let mut evidence = evidence;
            evidence["as_of"] = s["as_of"].clone();
            let result = json!({
                "from": {"start": from["start"], "value": from["value"]}, "to": {"start": to["start"], "value": to["value"]},
                "change": change, "change_percent": percent, "unit": s["unit"],
            });
            Ok(json!({"status": "answered", "intent": intent.json(), "result": result, "evidence": evidence}))
        }
    }
}

/// How far `to` is from `from`, exactly, and that as a percent of `from` to two places (none when `from` is zero, which
/// no percent describes). None when either is not a number.
fn change(from: &Value, to: &Value) -> Option<(Value, Value)> {
    let (a, b) = (parse_decimal(from).ok()?, parse_decimal(to).ok()?);
    let hundred = parse_decimal(&json!("100")).ok()?;
    let percent = if a.is_zero() { Value::Null } else { decimal_value(((b - a) / a * hundred).round_dp(2)) };
    Some((decimal_value(b - a), percent))
}

/// A proposal: a draft Solution that starts an ordinary reviewed process about a metric, kept as the
/// person who asked for it. It goes through the same compiler and review as any other draft; nothing here
/// can review, approve or activate one, and its author can never approve it.
pub async fn propose(k: &Kernel, ctx: &Ctx, metric: &str, why: &str) -> Result<Value> {
    let docs = readable(k, ctx).await?;
    if !docs.iter().any(|d| text(d, "metric_name").as_deref() == Some(metric)) {
        return Err(Error::field("metric", "is a certified metric you can read"));
    }
    let why: String = why.trim().chars().take(500).collect();
    let id = format!("workspace.look_into_{}", metric.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect::<String>());
    let source = json!({
        "schema_version": "ferrum.solution/1", "kind": "Solution", "id": id, "version": "0.1.0",
        "label": format!("Look into {metric}"), "requires": [],
        "description": format!("Proposed from Intelligence by {} on {}: {why}", ctx.email, ctx.today()),
        "processes": [{
            "id": "look_into", "label": format!("Look into {metric}"),
            "trigger": {"event": "", "business_key": "trigger.id"}, "entry": "look", "max_steps": 20,
            "nodes": [
                {"type": "human_task", "id": "look", "label": format!("Look into {metric}"), "role": "Data Steward", "material": "trigger", "timeout": "P5D",
                 "next": "done", "on_reject": "done", "on_timeout": "attention"},
                {"type": "end", "id": "done", "label": "Looked into", "outcome": "completed"},
                {"type": "suspend", "id": "attention", "label": "Needs attention", "reason": "Nobody looked into it in time."}
            ]
        }]
    })
    .to_string();
    let draft = k.create_logic_draft(ctx, &source).await?;
    let check = match k.compile_solution(ctx, &source).await? {
        Ok(_) => json!({"ok": true}),
        Err(diagnostics) => json!({"ok": false, "diagnostics": serde_json::to_value(&diagnostics).unwrap_or_default()}),
    };
    Ok(
        json!({"draft": draft, "check": check, "next": "Choose what starts it and who looks, check it, and keep it as a release: someone else reviews it before it runs."}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn infos(names: &[&str]) -> Vec<MetricInfo> {
        names.iter().map(|n| MetricInfo { name: n.to_string(), unit: None, dimensions: vec![] }).collect()
    }

    #[test]
    fn examples_after_a_letter_whose_lower_case_is_longer() {
        // "İ" is two bytes and its lower case three: a phrase found in the lower-cased question is replaced there.
        let examples = vec![("people who buy from us".to_string(), "Customers (people)".to_string())];
        let (asked, used) = with_examples("İİ people who buy from us", &examples, &infos(&["Customers (people)"]));
        assert!(asked.contains("Customers (people)"), "{asked}");
        assert_eq!(used, ["people who buy from us means Customers (people)"]);
    }

    /// Hard cases of mixed scripts: none panics, a phrase is found wherever it stands, and the length is counted in
    /// characters where a question enters.
    #[test]
    fn mixed_script_questions_are_taken_by_characters() {
        let examples = vec![("people who buy from us".to_string(), "Customers (people)".to_string())];
        let metrics = infos(&["Customers (people)", "Straße Umsatz", "مبيعات الشهر"]);
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        for q in [
            "İ people who buy from us",
            "how many İstanbul people who buy from us",
            "ẞ STRAßE people who buy from us",
            "cafe\u{301} people who buy from us e\u{301}",
            "ما هي people who buy from us؟",
            "👩\u{200d}👩\u{200d}👧 people who buy from us 🇮🇳",
            "\u{200f}people who buy from us\u{200e}",
        ] {
            let (asked, used) = with_examples(q, &examples, &metrics);
            assert!(asked.contains("Customers (people)") && used.len() == 1, "{q:?} became {asked:?}");
            let understood = rt.block_on(Rules.understand(&asked, &metrics)).unwrap();
            assert!(matches!(understood, Understood::Intent { .. }), "{q:?}: {understood:?}");
        }
        // Names in other scripts are matched as they are written; "ß" is not "ss".
        for (q, name) in [("straße umsatz by month", "Straße Umsatz"), ("STRASSE UMSATZ", ""), ("ما هي مبيعات الشهر", "مبيعات الشهر")]
        {
            let got = rt.block_on(Rules.understand(q, &metrics)).unwrap();
            match got {
                Understood::Intent { intent, .. } => assert_eq!(intent.metric(), name, "{q:?}"),
                other => assert!(name.is_empty(), "{q:?}: {other:?}"),
            }
        }
        // Where a question enters: 1 to 500 characters, however many bytes they take.
        assert!(checked("").is_err() && checked(" \n\t ").is_err(), "empty and blank");
        assert_eq!(checked("  What is X?  ").ok(), Some("What is X?"));
        assert_eq!(checked(&"İ".repeat(MAX_QUESTION)).map(|q| q.chars().count()).ok(), Some(MAX_QUESTION), "500 two-byte letters are 500 characters");
        assert!(checked(&"İ".repeat(MAX_QUESTION + 1)).is_err());
        assert!(checked(&"👩\u{200d}👧".repeat(200)).is_err(), "600 characters, whatever they draw");
    }

    #[test]
    fn change_of_two_decimals_is_exact() {
        assert_eq!(change(&json!("0.1"), &json!("0.3")), Some((json!("0.2"), json!("200"))));
        assert_eq!(change(&json!("3"), &json!("2")), Some((json!("-1"), json!("-33.33"))));
        assert_eq!(change(&json!("12345678901234.5"), &json!("12345678901235")), Some((json!("0.5"), json!("0"))));
    }

    #[test]
    fn change_from_zero_has_no_percent() {
        assert_eq!(change(&json!("0"), &json!("5")), Some((json!("5"), Value::Null)));
        assert_eq!(change(&json!(null), &json!("5")), None, "no value is not zero");
    }

    #[test]
    fn a_value_read_from_stale_data_says_so() {
        assert!(limits_of(&json!({"value": "150", "stale": []})).is_empty(), "fresh: nothing to say");
        assert!(limits_of(&json!({"value": "150"})).is_empty(), "a Metrics that says nothing of staleness: nothing claimed");
        let said = limits_of(&json!({"value": "150", "stale": [
            {"source": "orders_lake", "written_at": "2026-11-08T09:00:00Z", "fresh_within_minutes": 60},
            {"source": "returns_lake", "written_at": null, "fresh_within_minutes": 30}
        ]}));
        assert_eq!(said.len(), 2);
        assert!(said[0].contains("orders_lake") && said[0].contains("2026-11-08T09:00:00Z") && said[0].contains("60 minutes"), "{said:?}");
        assert!(said[1].contains("returns_lake") && said[1].contains("no known age"), "{said:?}");
        // The answer carries them, and says so; a fresh one says nothing more.
        let stale = json!({"value": "150", "stale": [{"source": "orders_lake", "written_at": "2026-11-08T09:00:00Z", "fresh_within_minutes": 60}]});
        let answer = bounded(json!({"status": "answered", "evidence": {"metric": "Lake revenue"}}), &stale);
        assert_eq!(answer["evidence"]["stale"][0]["source"], "orders_lake");
        assert_eq!(answer["limits"].as_array().map(Vec::len), Some(1), "{answer}");
        let fresh = bounded(json!({"status": "answered", "evidence": {}}), &json!({"value": "150", "stale": []}));
        assert!(fresh.get("limits").is_none() && fresh["evidence"].get("stale").is_none(), "{fresh}");
    }
}
