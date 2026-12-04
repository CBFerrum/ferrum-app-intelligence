// @vitest-environment jsdom
// The app's real route table, mounted: a person asks on the home page and reads the answer with its plan and evidence,
// a question back, a plain no, a refusal, a series or a change; the questions asked before say when they no longer
// stand. me.json is the shape a running server answers GET /api/auth/me with.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFrameMode } from "@ferrum/records/frame";
import me from "./fixtures/me.json";
import { INTELLIGENCE_PACKAGES, routes } from "./routes";
import { askAgain, changeText, figure, fingerprint } from "./ask";

// The dashboard picker is the kit's search box; here it is one button that chooses a dashboard.
vi.mock("./records", async (original) => ({
  ...(await original<typeof import("./records")>()),
  LinkInput: ({ onChange }: { onChange: (id: string | null) => void }) => (
    <button type="button" onClick={() => onChange("d1")}>
      choose a dashboard
    </button>
  ),
}));

// Node 24's Request refuses jsdom's AbortSignal, which react-router's data routers pass: such a request keeps everything
// but that signal (the kit's own test setup does the same).
const NodeRequest = globalThis.Request;
const refusesSignal = (init?: RequestInit) => {
  if (!init?.signal) return false;
  try {
    new NodeRequest("http://x/", { signal: init.signal });
    return false;
  } catch {
    return true;
  }
};
globalThis.Request = class extends NodeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, refusesSignal(init) ? { ...init, signal: undefined } : init);
  }
};

// The first test loads the whole page's modules: on a machine busy building, more than vitest's five seconds.
vi.setConfig({ testTimeout: 30000 });

const evidence = { metric: "Company customers", certified_by: "steward@asks.test", certified_at: "2026-11-10T09:00:00Z", definition: "f09e50fa86a8d1c2b3", lineage: "Customer: customer_type", as_of: "2026-11-19T08:00:00Z" };
const answers: Record<string, { status: number; body: unknown }> = {
  value: { status: 200, body: { status: "answered", plan: "Read the certified metric Company customers, as it stands now, with your own rights to the records it counts.", understood_by: "rules", result: { value: "1234.5", unit: null }, evidence } },
  back: { status: 200, body: { status: "ask_back", question: "Which of these did you mean?", options: ["Revenue (gross)", "Revenue (net)"] } },
  no: { status: 200, body: { status: "declined", reason: "No certified metric you can read is named in the question. Ask about one of: Company customers." } },
  refused: { status: 403, body: { error: "forbidden", message: "asking needs a role that reads certified metrics (Metric Reader)" } },
  series: {
    status: 200,
    body: { status: "answered", plan: "Read the certified metric Company customers month by month.", result: { unit: null, points: [{ start: "2026-09-01", value: "2", partial: false }, { start: "2026-10-01", value: "3", partial: false }, { start: "2026-11-01", value: "1", partial: true }] }, evidence },
  },
  change: { status: 200, body: { status: "answered", plan: "Compare the last two complete months.", result: { unit: null, from: { start: "2026-09-01", value: "2" }, to: { start: "2026-10-01", value: "3" }, change: "1", change_percent: "50" }, evidence } },
  breakdown: {
    status: 200,
    body: {
      status: "answered",
      kind: "breakdown",
      metric: "Revenue",
      by: "territory",
      unit: null,
      plan: "Read Revenue by territory: the 2 largest, and the rest as one figure, with your own rights.",
      rows: [
        { key: "North", label: "North", value: "150.00" },
        { key: "South", label: "South", value: "70.00" },
      ],
      others: "15.00",
      evidence: { ...evidence, metric: "Revenue" },
    },
  },
  nobreakdown: { status: 200, body: { status: "declined", reason: "Revenue can be broken down by: territory, customer group" } },
};
let answer = "value";
let mayChangeDashboards = true;
let pinStatus = 200;
const pinned: { path: string; body: unknown; key: string | null }[] = [];
const asked: { body: unknown; key: string | null }[] = [];
const kept = [
  { id: "q1", question: "What is Company customers?", outcome: "Answered", stale: "Answered under an earlier certified definition of Company customers: asked again, it may differ." },
  { id: "q2", question: "how is revenue doing", outcome: "Asked Back" },
];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { matchMedia?: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  // jsdom draws no modal dialog: the kit's Dialog is opened by attribute.
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  asked.length = 0;
  pinned.length = 0;
  mayChangeDashboards = true;
  pinStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(new URL(String(input), "http://localhost"), init);
      const path = new URL(req.url, "http://localhost").pathname;
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (path === "/api/auth/me") return json(me);
      if (path === "/api/meta") return json({ entities: [], modules: [], reports: [] });
      if (path === "/api/app/intelligence/questions") return json({ questions: kept });
      if (path === "/api/app/intelligence/ask") {
        asked.push({ body: JSON.parse(await req.text()), key: req.headers.get("idempotency-key") });
        const a = answers[answer];
        return json(a.body, a.status);
      }
      if (path === "/api/meta/Dashboard") {
        const w = mayChangeDashboards ? "all" : "none";
        return json({ name: "Dashboard", label: "Dashboard", label_plural: "Dashboards", fields: [], permissions: { read: "all", write: w, create: w, delete: "none" } });
      }
      if (path === "/api/v1/Metric") return json({ rows: [{ id: "m1" }], total: 1 });
      if (path === "/api/v1/Metric/m1/add_to_dashboard") {
        pinned.push({ path, body: JSON.parse(await req.text()), key: req.headers.get("idempotency-key") });
        return pinStatus === 200 ? json({ added: true, dashboard: "d1", item: "metric-0a1b2c3d-series" }) : json({ error: "forbidden", message: "you may not change that dashboard" }, pinStatus);
      }
      return json({ rows: [], total: 0 });
    }),
  );
  setFrameMode("app", INTELLIGENCE_PACKAGES);
});
afterEach(() => vi.unstubAllGlobals());

const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 25))));

/** The home page mounted; `then` runs on it once it has loaded, and its text is returned after. */
async function home(then?: (host: HTMLElement) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={createMemoryRouter(routes.map((r) => ({ ...r, HydrateFallback: () => null })), { initialEntries: ["/"] })} />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 400 && !(host.textContent ?? "").includes("Questions you asked"); i++) await wait();
  if (then) await then(host);
  const text = host.textContent ?? "";
  const links = [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  await act(async () => root.unmount());
  host.remove();
  return { text, links };
}

/** Types `q` into the question box and asks, by the keyboard (Ctrl+Enter), then waits for what comes back. */
async function askIt(host: HTMLElement, q: string, until: string) {
  const box = host.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    set?.call(box, q);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
  for (let i = 0; i < 400 && !(host.textContent ?? "").includes(until); i++) await wait();
}

describe("asking", () => {
  it("asking shows the plan and the evidence", async () => {
    answer = "value";
    const { text } = await home((h) => askIt(h, "What is Company customers?", "What was done"));
    expect(text).toContain("1,234.5");
    expect(text).toContain("with your own rights");
    expect(text).toContain("steward@asks.test");
    expect(text).toContain("f09e50fa86a8");
    expect(asked[0].body).toEqual({ question: "What is Company customers?" });
  });

  it("one submission is one key", async () => {
    answer = "value";
    await home(async (h) => {
      await askIt(h, "What is Company customers?", "What was done");
      await askIt(h, "What is Company customers? ", "What was done");
    });
    expect(asked.length).toBe(2);
    expect(asked[0].key).toBeTruthy();
    expect(asked[0].key).not.toBe(asked[1].key);
  });

  it("ask back options ask again", async () => {
    answer = "back";
    await home(async (h) => {
      await askIt(h, "how is revenue doing", "Which of these");
      answer = "value";
      const option = [...h.querySelectorAll("button")].find((b) => b.textContent?.includes("Revenue (net)")) as HTMLButtonElement;
      await act(async () => option.click());
      for (let i = 0; i < 400 && !(h.textContent ?? "").includes("What was done"); i++) await wait();
    });
    expect(asked.map((a) => (a.body as { question: string }).question)).toEqual(["how is revenue doing", "how is revenue doing — Revenue (net)"]);
  });

  it("declined says why", async () => {
    answer = "no";
    const { text } = await home((h) => askIt(h, "what are the salaries", "Not answered"));
    expect(text).toContain("Ask about one of: Company customers.");
  });

  it("refused says what role is needed", async () => {
    answer = "refused";
    const { text } = await home((h) => askIt(h, "What is Company customers?", "Metric Reader"));
    expect(text).toContain("asking needs a role that reads certified metrics (Metric Reader)");
    expect(text).not.toContain("What was done");
  });

  it("series is a table with the partial period marked", async () => {
    answer = "series";
    await home(async (h) => {
      await askIt(h, "company customers by month", "Not over yet");
      const rows = [...h.querySelectorAll("tbody tr")].map((r) => r.textContent);
      expect(rows).toEqual(["2026-09-012", "2026-10-013", "2026-11-01Not over yet1"]);
      expect(h.querySelector("table caption")?.textContent).toBe("The value for each period");
    });
  });

  it("change shows from, to and the percent", async () => {
    answer = "change";
    const { text } = await home((h) => askIt(h, "company customers compared to last month", "+1"));
    expect(text).toContain("+1 (+50 %)");
    expect(text).toContain("2026-09-01");
  });

  it("a stale question says so, and opens its record", async () => {
    const { text, links } = await home();
    expect(text).toContain("asked again, it may differ");
    expect(links).toContain("/e/Question/q1");
  });
});

const press = async (_h: HTMLElement, label: string) => {
  // Exactly the label, anywhere in the page (a dialog is drawn outside the page's own element).
  const b = [...document.body.querySelectorAll("button, a")].find((x) => x.textContent?.trim() === label) as HTMLElement;
  await act(async () => b.click());
  return b;
};

describe("what to do with an answer", () => {
  it("series answer draws a chart", async () => {
    answer = "series";
    await home(async (h) => {
      await askIt(h, "company customers by month", "Not over yet");
      expect(h.querySelector("figure, [role=img], svg")).not.toBeNull();
      expect(h.querySelectorAll("tbody tr").length).toBe(3);
    });
  });

  it("a breakdown is a bar chart and a table with the rest", async () => {
    answer = "breakdown";
    await home(async (h) => {
      await askIt(h, "revenue by territory", "Everything else");
      const rows = [...h.querySelectorAll("tbody tr")].map((r) => r.textContent);
      expect(rows).toEqual(["North150.00", "South70.00", "Everything else15.00"]);
      expect(h.querySelector("figure, [role=img], svg")).not.toBeNull();
      expect([...h.querySelectorAll("button")].some((b) => b.textContent?.includes("Pin to a dashboard"))).toBe(false);
    });
  });

  it("a declined breakdown names the dimensions", async () => {
    answer = "nobreakdown";
    const { text } = await home((h) => askIt(h, "revenue by status", "Not answered"));
    expect(text).toContain("broken down by: territory, customer group");
  });

  it("pinned answer posts the metric's operation once", async () => {
    answer = "series";
    await home(async (h) => {
      await askIt(h, "company customers by month", "Pin to a dashboard");
      await press(h, "Pin to a dashboard");
      await press(h, "choose a dashboard");
      await press(h, "Pin");
      for (let i = 0; i < 100 && !pinned.length; i++) await wait();
    });
    expect(pinned.length).toBe(1);
    expect(pinned[0].body).toEqual({ dashboard: "d1", view: "series" });
    expect(pinned[0].key).toBeTruthy();
  });

  it("pin is not offered without the right to change a dashboard", async () => {
    answer = "value";
    mayChangeDashboards = false;
    await home(async (h) => {
      await askIt(h, "What is Company customers?", "What was done");
      for (let i = 0; i < 20; i++) await wait();
      expect([...h.querySelectorAll("button")].some((b) => b.textContent?.includes("Pin to a dashboard"))).toBe(false);
    });
  });

  it("a refused pin says why", async () => {
    answer = "value";
    pinStatus = 403;
    await home(async (h) => {
      await askIt(h, "What is Company customers?", "Pin to a dashboard");
      await press(h, "Pin to a dashboard");
      await press(h, "choose a dashboard");
      await press(h, "Pin");
      for (let i = 0; i < 100 && !(document.body.textContent ?? "").includes("you may not change that dashboard"); i++) await wait();
      expect(document.body.textContent).toContain("you may not change that dashboard");
    });
  });

  it("follow opens metrics for that metric", async () => {
    answer = "value";
    await home(async (h) => {
      await askIt(h, "What is Company customers?", "Follow in Metrics");
      const link = [...h.querySelectorAll("a")].find((a) => a.textContent?.includes("Follow in Metrics"));
      expect(link?.getAttribute("href")).toBe("/kpis/e/MetricSubscription/new?metric=m1");
    });
  });
});

describe("the readings", () => {
  it("figures, fingerprints, asking again and changes", () => {
    expect(figure("1234.5", "days", "en-US")).toBe("1,234.5 days");
    expect(figure(null)).toBe("—");
    expect(fingerprint("f09e50fa86a8d1c2b3")).toBe("f09e50fa86a8");
    expect(askAgain(" how is revenue doing ", "Revenue (net)")).toBe("how is revenue doing — Revenue (net)");
    expect(changeText("-3", null, undefined, "en-US")).toBe("−3");
    expect(changeText("12", "8.33", "days", "en-US")).toBe("+12 days (+8.33 %)");
  });
});
