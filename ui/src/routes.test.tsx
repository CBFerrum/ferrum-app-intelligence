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
};
let answer = "value";
const asked: { body: unknown; key: string | null }[] = [];
const kept = [
  { id: "q1", question: "What is Company customers?", outcome: "Answered", stale: "Answered under an earlier certified definition of Company customers: asked again, it may differ." },
  { id: "q2", question: "how is revenue doing", outcome: "Asked Back" },
];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { matchMedia?: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  asked.length = 0;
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
