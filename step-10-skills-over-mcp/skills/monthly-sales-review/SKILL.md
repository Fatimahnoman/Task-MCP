---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company. Use when the user asks for a monthly review, a sales recap, or what to do about last month's numbers.
---

# Monthly sales review

Follow these steps in order. Every tool is already scoped to the signed-in company: never ask the user for a company ID, and never pass one.

## Choose the tool

- Totals by month, product or customer: `get_sales_summary`.
- One of the server's fixed, named questions: `answer_business_question`.
- Individual orders, filters or the next page: `list_orders`.
- The staging spreadsheet and the normalized tables seem to disagree: `compare_designs`.
- You need to know which tables or columns exist: `describe_schema`.
- Discount, return or credit rules: `search_sales_policy`; cite the `document_id` and line for every rule, and when `abstained` is true say plainly that the policies do not cover the question.
- A catalog item by meaning: `find_products`; cite the `product_id` and `product_name`.

## 1. Pull the numbers

1. Call `get_sales_summary` with `groupBy: "month"` (limit 12) to see the trend. Add `dateFrom`/`dateTo` only when the user names a period.
2. Call `get_sales_summary` with `groupBy: "product"` (limit 10) for the month under review, to find the best and worst sellers.
3. Call `list_orders` with that month's `dateFrom`/`dateTo` and `limit: 20` to see the largest recent orders and anything unusual. Page with `cursor` only if the user asks for more.
4. For a fixed business question the server already names (top customers, revenue by region, and so on), prefer `answer_business_question` over free-form work. Never write SQL.

## 2. Choose the interface

- `get_sales_summary` carries the sales-chart widget and `list_orders` carries the orders-table widget. Let the host render them; never paste HTML into your answer.
- In the text answer keep one small table (month, revenue, orders) and put the rest in prose.

## 3. Write the review

Use exactly these sections:

1. **Headline** - one sentence: revenue this month, the change from last month, and the number of orders.
2. **What moved** - the two or three products or months that explain the change, each with its number.
3. **Watch list** - anything odd from the orders: a very large order, many tiny ones, a product that fell to zero.
4. **Recommendations** - three concrete actions, each tied to a number above.

Rules:

- Report only numbers that came from a tool result. Never add up rows yourself; if a total is missing, call a tool that returns it.
- If a tool returns no rows, say so plainly and suggest the next question.
- If a tool reports the database is unavailable, stop and tell the user; never invent data.
- Never mention another company, and never repeat anything the tools did not return for this company.
