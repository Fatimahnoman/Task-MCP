import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import "./styles.css";

interface SummaryBar {
  label: string;
  value: number;
}

function SalesChart() {
  const [bars, setBars] = useState<SummaryBar[]>([]);
  const [status, setStatus] = useState("Waiting for sales summary...");

  useEffect(() => {
    const app = new App({ name: "SalesChart", version: "1.0.0" });
    app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
      const raw = (sc?.by_period ?? sc?.by_category ?? sc?.items ?? sc?.series ?? []) as Array<Record<string, unknown>>;
      if (Array.isArray(raw) && raw.length > 0) {
        const mapped = raw.map((x) => ({
          label: String(x.label ?? x.period ?? x.category ?? x.name ?? "Item"),
          value: Number(x.total ?? x.revenue ?? x.amount ?? x.value ?? 0),
        }));
        setBars(mapped);
        setStatus(`Showing ${mapped.length} data points`);
      } else if (sc && typeof sc.total_revenue === "number") {
        setBars([{ label: "Total Revenue", value: sc.total_revenue }]);
        setStatus("Sales summary loaded");
      } else {
        setBars([]);
        setStatus("No chart data returned.");
      }
    };
    app.connect().catch(() => setStatus("Could not connect to host."));
  }, []);

  const maxVal = Math.max(1, ...bars.map((b) => b.value));

  return (
    <div className="card" role="region" aria-label="Sales Summary Chart">
      <h1>Sales Summary</h1>
      <p className="muted">{status}</p>
      {bars.map((b, i) => (
        <div className="bar-row" key={i}>
          <span>{b.label}</span>
          <div className="bar-track" aria-hidden="true">
            <div className="bar-fill" style={{ width: `${Math.max(2, (b.value / maxVal) * 100)}%` }} />
          </div>
          <span className="num">{b.value.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
        </div>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
