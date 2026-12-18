import { describe, expect, it } from "vitest";
import salesSource from "../src/sales.ts?raw";

// Row-level security hides another company's rows even when a query forgets its
// `org_id` filter, so a data matrix alone cannot catch that bug. This check
// reads the source of every fixed business query and fails when one has no
// `org_id` filter. It catches the third planted bug from the step README.
const BUSINESS_TABLE =
  /\b(?:FROM|JOIN)\s+(?:public\.)?(orders|order_items|customers|products|categories)\b|\bFROM\s+staging\.(?:flat_sales|order_lines_1nf)\b/i;

function sqlFragments(source: string): string[] {
  // Every SQL in sales.ts is a plain template literal with no nested backticks.
  return [...source.matchAll(/`([^`]*)`/g)]
    .map((match) => match[1] ?? "")
    .filter((sql) => /\bSELECT\b/i.test(sql) && BUSINESS_TABLE.test(sql));
}

describe("business query check (catches a missing org_id filter)", () => {
  it("finds the business queries it is meant to check", () => {
    const fragments = sqlFragments(salesSource);
    expect(fragments.length).toBeGreaterThanOrEqual(8);
  });

  it("every business query filters on org_id", () => {
    const offenders = sqlFragments(salesSource).filter(
      (sql) => !/\borg_id\b/i.test(sql)
    );
    expect(offenders).toEqual([]);
  });

  it("would fail for a query without org_id (guards the check itself)", () => {
    // A source fragment as it appears in sales.ts, without an org_id filter.
    const planted = "`SELECT order_id FROM orders WHERE order_date >= $1`";
    const checked = sqlFragments(planted);
    expect(checked).toHaveLength(1);
    expect(checked.some((sql) => !/\borg_id\b/i.test(sql))).toBe(true);
  });
});
