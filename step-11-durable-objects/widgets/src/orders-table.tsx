import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import "./styles.css";

interface OrderRow {
  order_id?: string;
  order_date?: string;
  customer_name?: string;
  status?: string;
  total_amount?: number;
}

function OrdersTable() {
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [status, setStatus] = useState("Waiting for orders data...");

  useEffect(() => {
    const app = new App({ name: "OrdersTable", version: "1.0.0" });
    app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
      const list = (sc?.orders ?? sc?.rows ?? []) as OrderRow[];
      if (Array.isArray(list) && list.length > 0) {
        setRows(list);
        setStatus(`Showing ${list.length} orders`);
      } else {
        setRows([]);
        setStatus("No orders returned.");
      }
    };
    app.connect().catch(() => setStatus("Could not connect to host."));
  }, []);

  return (
    <div className="card" role="region" aria-label="Orders Table">
      <h1>Orders</h1>
      <p className="muted">{status}</p>
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Date</th>
              <th>Customer</th>
              <th>Status</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.order_id ?? i}>
                <td>{r.order_id ?? "—"}</td>
                <td>{r.order_date ?? "—"}</td>
                <td>{r.customer_name ?? "—"}</td>
                <td>
                  <span className="badge badge-ok">{r.status ?? "Active"}</span>
                </td>
                <td className="num">
                  {typeof r.total_amount === "number" ? r.total_amount.toFixed(2) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
