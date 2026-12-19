import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import "./styles.css";

function OrderForm() {
  const appRef = useRef<App | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(new Date().toISOString().slice(0, 10));
  const [productId, setProductId] = useState("PROD-COLD-01");
  const [quantity, setQuantity] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const app = new App({ name: "OrderForm", version: "1.0.0" });
    appRef.current = app;
    app.connect().catch(() => setMsg({ ok: false, text: "Could not connect to host." }));
  }, []);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!appRef.current) return;
    setSubmitting(true);
    setMsg(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "create_order",
        arguments: {
          customerId: customerId.trim(),
          orderDate,
          items: [{ productId: productId.trim(), quantity: Number(quantity) }],
        },
      });
      const text =
        (res as { content?: Array<{ text?: string }> }).content?.map((c) => c.text).join(" ") ||
        "Order submitted.";
      setMsg({ ok: !(res as { isError?: boolean }).isError, text });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Order failed." });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="card" role="region" aria-label="Create Order Form">
      <h1>New Order</h1>
      <p className="muted">Submits directly through the host as the signed-in user.</p>
      <form className="form-grid" onSubmit={onSubmit}>
        <label>
          Customer ID
          <input
            type="text"
            required
            placeholder="e.g. CUST-001"
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
          />
        </label>
        <label>
          Order Date
          <input
            type="date"
            required
            value={orderDate}
            onChange={(e) => setOrderDate(e.target.value)}
          />
        </label>
        <label>
          Product ID
          <input
            type="text"
            required
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
          />
        </label>
        <label>
          Quantity
          <input
            type="number"
            min={1}
            required
            value={quantity}
            onChange={(e) => setQuantity(Number(e.target.value))}
          />
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? "Creating..." : "Create Order"}
        </button>
      </form>
      {msg && (
        <div className={`status ${msg.ok ? "status-ok" : "status-err"}`} role="status">
          {msg.text}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
