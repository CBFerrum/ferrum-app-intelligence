// What an answer is, as `POST /api/app/intelligence/ask` gives it, and the plain readings the page draws from it.

import { formatDecimal } from "@ferrum/client";

export interface Point {
  start: string;
  value: string | null;
  partial?: boolean;
}

export interface Answer {
  status: "answered" | "ask_back" | "declined";
  plan?: string;
  understood_by?: string;
  kind?: "breakdown";
  metric?: string;
  /** A breakdown: the dimension as its steward declared it, the largest (or smallest) values, and the rest as one figure. */
  by?: string;
  rows?: { key: string | null; label: string; value: string }[];
  others?: string | null;
  unit?: string | null;
  intent?: { kind: "value" | "series" | "change" | "breakdown"; metric: string; period?: string; periods?: number; by?: string; top?: number; order?: string };
  result?: {
    value?: string | null;
    unit?: string | null;
    points?: Point[];
    from?: Point;
    to?: Point;
    change?: string;
    change_percent?: string | null;
  };
  evidence?: { metric?: string; certified_by?: string; certified_at?: string; definition?: string; lineage?: string; as_of?: string };
  limits?: string[];
  notes?: string[];
  examples_used?: string[];
  question?: string;
  options?: string[];
  reason?: string;
}

/** One kept question, as `GET /api/app/intelligence/questions` lists it. */
export interface Kept {
  id: string;
  question: string;
  outcome: "Answered" | "Asked Back" | "Declined";
  stale?: string;
}

/** A figure as a person reads it: the decimal in their locale, then its unit. */
export function figure(value: string | null | undefined, unit?: string | null, locale?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  const n = formatDecimal(value, undefined, locale);
  return unit ? `${n} ${unit}` : n;
}

/** A definition's fingerprint, short enough to read and compare. */
export function fingerprint(definition?: string): string {
  return definition ? definition.slice(0, 12) : "";
}

/** The question to ask again when one of the options offered back is chosen: the same words, naming the option. */
export function askAgain(question: string, option: string): string {
  return `${question.trim()} — ${option}`;
}

/** A change in words: "+12 (+8.33 %)", "−3", the percent left out when the period before was zero. */
export function changeText(change: string | undefined, percent: string | null | undefined, unit?: string | null, locale?: string): string {
  if (change === undefined) return "";
  const signed = (v: string) => (v.startsWith("-") ? `−${formatDecimal(v.slice(1), undefined, locale)}` : `+${formatDecimal(v, undefined, locale)}`);
  const amount = unit ? `${signed(change)} ${unit}` : signed(change);
  return percent === null || percent === undefined ? amount : `${amount} (${signed(percent)} %)`;
}

/** A dimension in words, as the server says it: the last segment of its path, "_" as a space (`customer.customer_group` is "customer group"). */
export function dimensionLabel(by: string): string {
  return (by.split(".").pop() ?? by).replace(/_/g, " ").toLowerCase();
}
