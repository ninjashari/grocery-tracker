import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { Server } from "node:http";

// Point the singleton connection at a throwaway in-memory Mongo instance before anything
// else imports it. A single-node replica set, not a plain standalone server — the app
// uses multi-document transactions (saveBill, signup, csvImport), which Mongo only
// supports on a replica set or mongos.
const mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
process.env["MONGODB_URI"] = mongod.getUri();

const { connectDb } = await import("../server/db/connection.ts");
const { ensureIndexes } = await import("../server/db/ensureIndexes.ts");
const { createApp } = await import("../server/index.ts");

let server: Server;
let base: string;

/** A signed-in client. Each one gets its own cookie jar, so households stay separate. */
function client() {
  let cookie = "";
  return async function call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { cookie };
    let payload: string | undefined;
    if (typeof body === "string") {
      headers["content-type"] = "text/csv";
      payload = body;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const res = await fetch(base + path, { method, headers, body: payload });
    const setCookie = res.headers.getSetCookie();
    if (setCookie.length > 0) cookie = setCookie.map((entry) => entry.split(";")[0]).join("; ");

    const text = await res.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data: data as never };
  };
}

beforeAll(async () => {
  await connectDb();
  await ensureIndexes();

  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Server did not bind a port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mongod.stop();
});

const R = (rupees: number) => Math.round(rupees * 100);

describe("auth", () => {
  it("creates a household with seeded categories on signup", async () => {
    const call = client();
    const signup = await call("POST", "/api/auth/signup", {
      email: "Owner@Example.com",
      password: "hunter2hunter2",
      name: "Owner",
      householdName: "Test House",
    });

    expect(signup.status).toBe(201);
    expect(signup.data["email"]).toBe("owner@example.com");

    const categories = await call("GET", "/api/categories");
    expect(categories.data).toHaveLength(12);
  });

  it("refuses a duplicate email and a wrong password", async () => {
    const call = client();
    const duplicate = await call("POST", "/api/auth/signup", {
      email: "owner@example.com",
      password: "hunter2hunter2",
      name: "Other",
      householdName: "Other",
    });
    expect(duplicate.status).toBe(409);

    const wrong = await call("POST", "/api/auth/login", {
      email: "owner@example.com",
      password: "not-the-password",
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects API calls without a session", async () => {
    const anonymous = await fetch(`${base}/api/bills`);
    expect(anonymous.status).toBe(401);
  });
});

describe("bills", () => {
  it("saves a bill, its lines and any inline new items in one go", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const categories = await call("GET", "/api/categories");
    const dairy = (categories.data as { id: string; name: string }[]).find((c) => c.name === "Dairy")!;

    const bill = await call("POST", "/api/bills", {
      billDate: "2026-09-08",
      shop: "DMart",
      paymentMethod: "UPI",
      statedTotalPaise: R(192),
      note: "weekly",
      lines: [
        { newItem: { brand: "Amul", name: "Milk", categoryId: dairy.id, defaultUnit: "L" }, quantity: 2, unit: "L", lineTotalPaise: R(120) },
        { newItem: { brand: "", name: "Tomato", categoryId: null, defaultUnit: "kg" }, quantity: 1.5, unit: "kg", lineTotalPaise: R(72) },
      ],
    });

    expect(bill.status).toBe(201);
    expect(bill.data["computedTotalPaise"]).toBe(R(192));
    expect(bill.data["lines"]).toHaveLength(2);

    // Base quantities are stored at write time; price history depends on them.
    expect(bill.data["lines"][0]).toMatchObject({ baseQuantity: 2000, baseUnit: "ml", lineTotalPaise: R(120) });
    expect(bill.data["lines"][1]).toMatchObject({ baseQuantity: 1500, baseUnit: "g", lineTotalPaise: R(72) });

    // unitPricePaise is derived (total / quantity) for display, never itself stored input.
    expect(bill.data["lines"][0]).toMatchObject({ unitPricePaise: R(60) });
    expect(bill.data["lines"][1]).toMatchObject({ unitPricePaise: R(48) });
  });

  /**
   * The bug this schema change fixes: a receipt's total rarely divides evenly by
   * quantity, so a unit price rounded to the paisa and multiplied back out drifts from
   * the printed total. The line total must be exactly what was entered, always — the
   * derived unit price is free to not reproduce it.
   */
  it("keeps the line total exactly as entered, even when a rounded unit price can't reproduce it", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    // Rs 1.00 split three ways has no exact per-piece rate in whole paise.
    const bill = await call("POST", "/api/bills", {
      billDate: "2026-11-12",
      shop: "Rounding Mart",
      paymentMethod: "Cash",
      lines: [
        { newItem: { brand: "", name: "Odd Split Item", categoryId: null, defaultUnit: "pcs" }, quantity: 3, unit: "pcs", lineTotalPaise: 100 },
      ],
    });

    const line = bill.data["lines"][0];
    expect(line.lineTotalPaise).toBe(100);
    expect(line.unitPricePaise).toBe(33); // round(100 / 3) — a derived display value
    expect(3 * line.unitPricePaise).not.toBe(100); // doesn't reproduce the total — expected
    expect(bill.data["computedTotalPaise"]).toBe(100); // the stored total still sums exactly
  });

  it("rolls the whole bill back when one line is invalid", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const before = await call("GET", "/api/items");
    const itemsBefore = (before.data as unknown[]).length;

    const bad = await call("POST", "/api/bills", {
      billDate: "2026-09-09",
      shop: "DMart",
      paymentMethod: "Cash",
      lines: [
        { newItem: { brand: "", name: "Should Not Exist", categoryId: null, defaultUnit: "pcs" }, quantity: 1, unit: "pcs", lineTotalPaise: R(10) },
        // A well-formed but nonexistent id — not an item in this household, so the
        // transaction must abort.
        { itemId: "000000000000000000000000", quantity: 1, unit: "pcs", lineTotalPaise: R(10) },
      ],
    });

    expect(bad.status).toBe(404);

    const after = await call("GET", "/api/items");
    expect((after.data as unknown[]).length).toBe(itemsBefore);
    expect((after.data as { name: string }[]).some((item) => item.name === "Should Not Exist")).toBe(false);
  });

  it("normalises price history across units", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const items = await call("GET", "/api/items?q=Milk");
    const milk = (items.data as { id: string }[])[0]!;

    // Same rate as 2 L for Rs 120 (Rs 6.00/100ml), expressed in millilitres: 500 ml for Rs 30.
    await call("POST", "/api/bills", {
      billDate: "2026-09-20",
      shop: "Local Kirana",
      paymentMethod: "Cash",
      lines: [{ itemId: milk.id, quantity: 500, unit: "ml", lineTotalPaise: R(30) }],
    });

    const history = await call("GET", `/api/reports/price-history?itemId=${milk.id}`);
    const points = history.data["points"] as { basePricePaise: number }[];

    expect(points).toHaveLength(2);
    expect(points[0]!.basePricePaise).toBe(600); // Rs 6.00 per 100 ml
    expect(points[1]!.basePricePaise).toBe(600); // identical despite the different unit
    expect(history.data["changeVsFirstPct"]).toBe(0);
  });

  it("returns every purchase of an item as a raw ledger, newest first", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const items = await call("GET", "/api/items?q=Milk");
    const milk = (items.data as { id: string }[])[0]!;

    const purchases = await call("GET", `/api/items/${milk.id}/bills`);
    const rows = purchases.data as { billDate: string; shop: string; quantity: number; unit: string }[];

    // Two purchases exist for Milk by this point: DMart on 2026-09-08 (2 L) and Local
    // Kirana on 2026-09-20 (500 ml, from the price-history test above) — newest first.
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ billDate: "2026-09-20", shop: "Local Kirana", quantity: 500, unit: "ml" });
    expect(rows[1]).toMatchObject({ billDate: "2026-09-08", shop: "DMart", quantity: 2, unit: "L" });
  });

  it("filters bills by payment method and by category without corrupting bill totals", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const categories = await call("GET", "/api/categories");
    const dairy = (categories.data as { id: string; name: string }[]).find((c) => c.name === "Dairy")!;

    const upiBills = await call("GET", "/api/bills?paymentMethod=UPI");
    expect((upiBills.data as { shop: string }[]).map((b) => b.shop)).toEqual(["DMart"]);

    const cashBills = await call("GET", "/api/bills?paymentMethod=Cash");
    expect((cashBills.data as { shop: string }[]).map((b) => b.shop).sort()).toEqual(["Local Kirana", "Rounding Mart"]);

    // DMart and Local Kirana both have a Dairy (Milk) line; Rounding Mart doesn't.
    const dairyBills = await call("GET", `/api/bills?categoryId=${dairy.id}`);
    const dairyShops = (dairyBills.data as { shop: string }[]).map((b) => b.shop).sort();
    expect(dairyShops).toEqual(["DMart", "Local Kirana"]);

    // The category filter must narrow which bills qualify without shrinking a qualifying
    // bill's own total down to just its matching lines — DMart's Tomato line is
    // Uncategorised, so a broken filter would report only the Milk line's total here.
    const dmart = (dairyBills.data as { shop: string; computedTotalPaise: number }[]).find(
      (b) => b.shop === "DMart",
    )!;
    expect(dmart.computedTotalPaise).toBe(R(192));
  });

  it("reconciles spend reports against the bills that feed them", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const bills = await call("GET", "/api/bills");
    const expected = (bills.data as { computedTotalPaise: number }[]).reduce(
      (sum, bill) => sum + bill.computedTotalPaise,
      0,
    );

    for (const groupBy of ["month", "category", "shop", "paymentMethod"]) {
      const report = await call("GET", `/api/reports/spend?groupBy=${groupBy}`);
      expect(report.data["totalPaise"], `grouped by ${groupBy}`).toBe(expected);
    }
  });

  it("merges price history across brands by item name, case-insensitively", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const categories = await call("GET", "/api/categories");
    const dairy = (categories.data as { id: string; name: string }[]).find((c) => c.name === "Dairy")!;

    // Two different brands sharing the exact item name "Paneer" (a fresh name, so this test
    // doesn't disturb the Milk fixtures other tests rely on) — /price-history-all-brands must
    // merge them into one trend despite the brand difference.
    await call("POST", "/api/bills", {
      billDate: "2026-09-22",
      shop: "Fresh Mart",
      paymentMethod: "Cash",
      lines: [
        { newItem: { brand: "Amul", name: "Paneer", categoryId: dairy.id, defaultUnit: "kg" }, quantity: 0.2, unit: "kg", lineTotalPaise: R(90) },
      ],
    });
    await call("POST", "/api/bills", {
      billDate: "2026-09-25",
      shop: "Fresh Mart",
      paymentMethod: "Cash",
      lines: [
        { newItem: { brand: "Mother Dairy", name: "Paneer", categoryId: dairy.id, defaultUnit: "kg" }, quantity: 0.2, unit: "kg", lineTotalPaise: R(95) },
      ],
    });

    // Queried with a different case than stored ("paneer"), to confirm the COLLATE NOCASE match.
    const merged = await call("GET", "/api/reports/price-history-all-brands?name=paneer");
    const points = merged.data["points"] as { brand: string; billDate: string }[];

    expect(merged.data["categoryName"]).toBe("Dairy");
    expect(points.map((p) => p.brand)).toEqual(["Amul", "Mother Dairy"]);
    expect(points.at(-1)).toMatchObject({ brand: "Mother Dairy", billDate: "2026-09-25" });
  });

  it("narrows spend buckets by category", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const categories = await call("GET", "/api/categories");
    const dairy = (categories.data as { id: string; name: string }[]).find((c) => c.name === "Dairy")!;

    // Every Dairy purchase so far: DMart's Milk (R120), Local Kirana's Milk (R30), and the
    // two Paneer purchases from the merge test above (R90 + R95) — nothing else in this
    // household is categorised as Dairy.
    const report = await call("GET", `/api/reports/spend?groupBy=month&categoryId=${dairy.id}`);
    expect(report.data["totalPaise"]).toBe(R(120) + R(30) + R(90) + R(95));

    const unfiltered = await call("GET", "/api/reports/spend?groupBy=month");
    expect(unfiltered.data["totalPaise"] as number).toBeGreaterThan(report.data["totalPaise"] as number);
  });
});

describe("household isolation", () => {
  it("hides one household's data from another", async () => {
    const owner = client();
    await owner("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });
    const ownerBills = await owner("GET", "/api/bills");
    const ownerBillId = (ownerBills.data as { id: string }[])[0]!.id;
    const ownerItems = await owner("GET", "/api/items");
    const ownerItemId = (ownerItems.data as { id: string }[])[0]!.id;

    const stranger = client();
    await stranger("POST", "/api/auth/signup", {
      email: "stranger@example.com",
      password: "hunter2hunter2",
      name: "Stranger",
      householdName: "Elsewhere",
    });

    expect((await stranger("GET", "/api/bills")).data).toEqual([]);
    expect((await stranger("GET", "/api/items")).data).toEqual([]);
    expect((await stranger("GET", `/api/bills/${ownerBillId}`)).status).toBe(404);
    expect((await stranger("GET", `/api/items/${ownerItemId}`)).status).toBe(404);
    expect((await stranger("GET", `/api/items/${ownerItemId}/bills`)).status).toBe(404);

    // An item id smuggled in from another household must not be accepted on a bill line.
    const smuggled = await stranger("POST", "/api/bills", {
      billDate: "2026-09-08",
      shop: "Anywhere",
      paymentMethod: "Cash",
      lines: [{ itemId: ownerItemId, quantity: 1, unit: "pcs", lineTotalPaise: 100 }],
    });
    expect(smuggled.status).toBe(404);
  });

  it("shares data between members of the same household", async () => {
    const owner = client();
    await owner("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });
    const invited = await owner("POST", "/api/auth/invite", {
      email: "partner@example.com",
      password: "hunter2hunter2",
      name: "Partner",
    });
    expect(invited.status).toBe(201);

    const partner = client();
    await partner("POST", "/api/auth/login", { email: "partner@example.com", password: "hunter2hunter2" });

    const ownerBills = await owner("GET", "/api/bills");
    const partnerBills = await partner("GET", "/api/bills");
    expect(partnerBills.data).toEqual(ownerBills.data);
  });
});

describe("csv import", () => {
  const csv = [
    "bill_date,shop,payment_method,brand,item_name,category,quantity,unit,unit_price,line_total",
    "2026-10-01,BigBasket,Card,Tata,Tea,Beverages,250,g,0.90,225.00",
    "2026-10-01,BigBasket,Card,,Onion,Produce,2,kg,30.00,60.00",
    "2026-10-05,BigBasket,Card,,Bad Row,Produce,0,kg,30.00,60.00",
  ].join("\r\n");

  it("previews without writing anything", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const before = await call("GET", "/api/bills");
    const preview = await call("POST", "/api/data/import/preview", csv);

    expect(preview.data["billCount"]).toBe(1); // the two 2026-10-01 rows group into one bill
    expect(preview.data["lineCount"]).toBe(2);
    expect(preview.data["errors"]).toHaveLength(1); // the zero-quantity row
    expect(preview.data["newItems"]).toContain("Tata Tea");
    expect(preview.data["newShops"]).toContain("BigBasket");

    const after = await call("GET", "/api/bills");
    expect(after.data).toEqual(before.data);
  });

  it("commits what the preview promised, skipping bad rows", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const result = await call("POST", "/api/data/import", { csv, confirm: true });
    expect(result.status).toBe(201);
    expect(result.data).toMatchObject({ billsCreated: 1, linesCreated: 2, skippedRows: 1 });

    const bills = await call("GET", "/api/bills?from=2026-10-01&to=2026-10-01");
    expect(bills.data).toHaveLength(1);
    expect((bills.data as { computedTotalPaise: number }[])[0]!.computedTotalPaise).toBe(R(285));
  });

  it("re-imports an export without duplicating items or categories", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const exported = await call("GET", "/api/data/export.csv");
    const itemsBefore = ((await call("GET", "/api/items?includeArchived=true")).data as unknown[]).length;
    const categoriesBefore = ((await call("GET", "/api/categories")).data as unknown[]).length;

    const result = await call("POST", "/api/data/import", { csv: exported.data, confirm: true });
    expect(result.data["itemsCreated"]).toBe(0);
    expect(result.data["categoriesCreated"]).toBe(0);

    expect(((await call("GET", "/api/items?includeArchived=true")).data as unknown[]).length).toBe(itemsBefore);
    expect(((await call("GET", "/api/categories")).data as unknown[]).length).toBe(categoriesBefore);
  });

  /**
   * Receipts disagree with their own line sums by a rounding paisa, so the printed total
   * is data in its own right. It has to survive a round trip.
   */
  it("carries the printed bill total through export and back", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    // Lines sum to Rs 100.02 but the receipt said Rs 100.00 — plausible on a real bill
    // (rounding across many lines), and exactly the kind of disagreement bill_total exists
    // to preserve.
    const original = await call("POST", "/api/bills", {
      billDate: "2026-11-11",
      shop: "Rounding Mart",
      paymentMethod: "Card",
      statedTotalPaise: R(100),
      lines: [
        { newItem: { brand: "", name: "Odd Weight Item", categoryId: null, defaultUnit: "kg" }, quantity: 0.795, unit: "kg", lineTotalPaise: R(21.47) },
        { newItem: { brand: "", name: "Round Item", categoryId: null, defaultUnit: "pcs" }, quantity: 1, unit: "pcs", lineTotalPaise: R(78.55) },
      ],
    });
    expect(original.data["statedTotalPaise"]).toBe(R(100));
    expect(original.data["computedTotalPaise"]).toBe(R(100.02));

    const exported = (await call("GET", "/api/data/export.csv")).data as unknown as string;
    expect(exported.split("\r\n")[0]).toContain("bill_total");

    await call("DELETE", `/api/bills/${original.data["id"]}`);
    await call("POST", "/api/data/import", { csv: exported, confirm: true });

    const restored = await call("GET", "/api/bills?from=2026-11-11&to=2026-11-11");
    const bill = (restored.data as { statedTotalPaise: number; computedTotalPaise: number }[])[0]!;

    expect(bill.statedTotalPaise).toBe(R(100));
    expect(bill.computedTotalPaise).toBe(R(100.02));
  });

  it("rejects a CSV missing required columns", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const bad = await call("POST", "/api/data/import/preview", "foo,bar\r\n1,2\r\n");
    expect(bad.status).toBe(400);
    expect(String(bad.data["error"])).toMatch(/missing required column/i);
  });
});

describe("catalog rules", () => {
  it("archives items that appear on bills and deletes ones that do not", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const unused = await call("POST", "/api/items", { name: "Never Bought", categoryId: null, defaultUnit: "pcs" });
    expect((await call("DELETE", `/api/items/${unused.data["id"]}`)).status).toBe(204);

    const used = (await call("GET", "/api/items?q=Milk")).data as { id: string }[];
    const archived = await call("DELETE", `/api/items/${used[0]!.id}`);
    expect(archived.status).toBe(200);
    expect(archived.data["archived"]).toBe(true);

    // Archived items drop out of pickers but stay in reports.
    const visible = (await call("GET", "/api/items?q=Milk")).data as unknown[];
    expect(visible).toHaveLength(0);

    await call("PATCH", `/api/items/${used[0]!.id}`, { archived: false });
  });

  it("will not delete a category that items still use without a destination", async () => {
    const call = client();
    await call("POST", "/api/auth/login", { email: "owner@example.com", password: "hunter2hunter2" });

    const categories = (await call("GET", "/api/categories")).data as { id: string; name: string; itemCount: number }[];
    const inUse = categories.find((category) => category.itemCount > 0)!;
    const target = categories.find((category) => category.id !== inUse.id)!;

    expect((await call("DELETE", `/api/categories/${inUse.id}`)).status).toBe(400);
    expect((await call("DELETE", `/api/categories/${inUse.id}?reassignTo=${target.id}`)).status).toBe(204);

    const remaining = (await call("GET", "/api/categories")).data as { id: string }[];
    expect(remaining.some((category) => category.id === inUse.id)).toBe(false);
  });
});

describe("produce in kg", () => {
  const call = client();
  let produceId = "";
  let snacksId = "";

  type Line = { itemId: string; itemName: string; quantity: number; unit: string; baseQuantity: number; baseUnit: string; unitPricePaise: number };

  beforeAll(async () => {
    await call("POST", "/api/auth/signup", {
      email: "produce@example.com",
      password: "hunter2hunter2",
      name: "Produce",
      householdName: "Produce House",
    });
    const categories = (await call("GET", "/api/categories")).data as { id: string; name: string }[];
    produceId = categories.find((c) => c.name === "Produce")!.id;
    snacksId = categories.find((c) => c.name === "Snacks")!.id;
  });

  it("saves produce weighed in g as kg, leaving other categories alone", async () => {
    const bill = await call("POST", "/api/bills", {
      billDate: "2026-11-01",
      shop: "Market",
      paymentMethod: "Cash",
      statedTotalPaise: null,
      note: "",
      lines: [
        { newItem: { brand: "", name: "Carrot", categoryId: produceId, defaultUnit: "g" }, quantity: 500, unit: "g", lineTotalPaise: R(30) },
        { newItem: { brand: "", name: "Banana", categoryId: produceId, defaultUnit: "dozen" }, quantity: 1, unit: "dozen", lineTotalPaise: R(60) },
        { newItem: { brand: "", name: "Peanuts", categoryId: snacksId, defaultUnit: "g" }, quantity: 200, unit: "g", lineTotalPaise: R(40) },
      ],
    });
    expect(bill.status).toBe(201);
    const lines = bill.data["lines"] as Line[];
    const carrot = lines.find((l) => l.itemName === "Carrot")!;
    expect(carrot).toMatchObject({ quantity: 0.5, unit: "kg", baseQuantity: 500, baseUnit: "g", unitPricePaise: R(60) });
    expect(lines.find((l) => l.itemName === "Banana")).toMatchObject({ quantity: 1, unit: "dozen" });
    expect(lines.find((l) => l.itemName === "Peanuts")).toMatchObject({ quantity: 200, unit: "g" });

    const item = await call("GET", `/api/items/${carrot.itemId}`);
    expect(item.data["defaultUnit"]).toBe("kg");
    expect(item.data["lastUnit"]).toBe("kg");
  });

  it("converts g to kg in the bulk line editor and on item create/update", async () => {
    const [carrot] = (await call("GET", "/api/items?q=Carrot")).data as { id: string }[];
    const purchases = (await call("GET", `/api/items/${carrot!.id}/bills`)).data as { billId: string; lineId: string }[];
    const edited = await call("PATCH", `/api/items/${carrot!.id}/bills`, {
      edits: [{ billId: purchases[0]!.billId, lineId: purchases[0]!.lineId, quantity: 750, unit: "g" }],
    });
    expect((edited.data as Line[])[0]).toMatchObject({ quantity: 0.75, unit: "kg", baseQuantity: 750 });

    const created = await call("POST", "/api/items", { name: "Ginger", categoryId: produceId, defaultUnit: "g", packSize: 250 });
    expect(created.data).toMatchObject({ defaultUnit: "kg", packSize: 0.25 });
    const updated = await call("PATCH", `/api/items/${created.data["id"]}`, { defaultUnit: "g", packSize: 100 });
    expect(updated.data).toMatchObject({ defaultUnit: "kg", packSize: 0.1 });
  });

  it("imports produce weighed in g as kg", async () => {
    const csv = [
      "bill_date,shop,payment_method,brand,item_name,category,quantity,unit,unit_price,line_total",
      "2026-11-02,Market,Cash,,Tomato,Produce,600,g,,24.00",
    ].join("\r\n");
    expect((await call("POST", "/api/data/import", { csv, confirm: true })).status).toBe(201);
    const [tomato] = (await call("GET", "/api/items?q=Tomato")).data as { id: string; defaultUnit: string }[];
    expect(tomato!.defaultUnit).toBe("kg");
    const [line] = (await call("GET", `/api/items/${tomato!.id}/bills`)).data as Line[];
    expect(line).toMatchObject({ quantity: 0.6, unit: "kg", baseQuantity: 600 });
  });

  it("fixes existing produce lines stored in g with the one-off clean-up", async () => {
    const { Bill, Household, Item } = await import("../server/db/models/index.ts");
    const { normalizeProduceUnits } = await import("../server/lib/produceUnits.ts");
    const household = await Household.findOne({ name: "Produce House" });
    const householdId = household!._id.toString();

    // Simulate legacy data: an item with defaultUnit pcs bought mostly in g, plus one pcs line.
    const [onion] = await Item.create([
      { householdId, brand: "", brandLower: "", name: "Onion", nameLower: "onion", categoryId: produceId, defaultUnit: "pcs" },
    ]);
    const line = (quantity: number, unit: string, baseQuantity: number, baseUnit: string, total: number) => ({
      itemId: onion!._id, quantity, unit, lineTotalPaise: total, unitPricePaise: total / quantity, baseQuantity, baseUnit,
    });
    await Bill.create({
      householdId, billDate: "2026-11-03", shop: "Market", shopLower: "market", paymentMethod: "Cash",
      lines: [line(1500, "g", 1500, "g", R(45)), line(250, "g", 250, "g", R(10)), line(3, "pcs", 3, "pcs", R(12))],
    });

    const dry = await normalizeProduceUnits(householdId, false);
    expect(dry.linesConverted).toBe(2);
    expect(dry.mixed.map((m) => m.label)).toContain("Onion");
    const untouched = await Bill.findOne({ householdId, billDate: "2026-11-03" });
    expect(untouched!.lines[0]!.unit).toBe("g");

    const applied = await normalizeProduceUnits(householdId, true);
    expect(applied.itemsUpdated).toBeGreaterThanOrEqual(1);
    const fixed = await Bill.findOne({ householdId, billDate: "2026-11-03" });
    expect(fixed!.lines.map((l) => [l.quantity, l.unit, l.baseQuantity])).toEqual([
      [1.5, "kg", 1500],
      [0.25, "kg", 250],
      [3, "pcs", 3],
    ]);
    expect(fixed!.lines[0]!.unitPricePaise).toBe(R(30));
    expect((await Item.findById(onion!._id))!.defaultUnit).toBe("kg");

    // Peanuts (Snacks) were bought in g and must stay that way.
    const peanuts = await Item.findOne({ householdId, nameLower: "peanuts" });
    const peanutBill = await Bill.findOne({ householdId, "lines.itemId": peanuts!._id });
    expect(peanutBill!.lines.find((l) => l.itemId.equals(peanuts!._id))!.unit).toBe("g");

    const again = await normalizeProduceUnits(householdId, false);
    expect(again.linesConverted).toBe(0);
  });

  it("quotes produce prices per kg and totals produce in kg", async () => {
    const { formatBaseQuantity, priceStepFor, rescaleBasePrice } = await import("../shared/units.ts");
    expect(priceStepFor("g", "Produce")).toEqual({ step: 1000, label: "per kg" });
    expect(priceStepFor("g", "Snacks").label).toBe("per 100 g");
    expect(rescaleBasePrice(300, "g", "Produce")).toBe(3000); // Rs 3 / 100 g = Rs 30 / kg
    expect(formatBaseQuantity(250, "g", "Produce")).toBe("0.25 kg");
    expect(formatBaseQuantity(250, "g", "Snacks")).toBe("250 g");
  });
});
