/**
 * One-off clean-up of vegetables and fruits ("Produce" category): every purchase weighed
 * in g is rewritten to kg, and items bought mostly by weight get kg as their usual unit.
 * Count-based purchases (pcs, dozen, pack) are never touched — there is no weight to
 * convert from. Used by scripts/normalize-produce-units.ts.
 */
import { Types } from "mongoose";
import { Bill, Category, Item } from "../db/models/index.ts";
import { refreshLastPurchase } from "./bills.ts";
import { derivedUnitPricePaise } from "../../shared/money.ts";
import { PRODUCE_CATEGORY, roundKg } from "../../shared/units.ts";

const WEIGHT_UNITS = new Set(["kg", "g"]);

export type ProduceItemReport = {
  itemId: string;
  label: string;
  /** Lines in g that become kg. */
  gramLines: number;
  weightLines: number;
  countLines: number;
  defaultUnitBefore: string;
  defaultUnitAfter: string;
  packSizeBefore: number | null;
  packSizeAfter: number | null;
};

export type ProduceHouseholdReport = {
  householdId: string;
  hasProduceCategory: boolean;
  items: ProduceItemReport[];
  /** Bought both by weight and by count — worth a look by hand in the bulk line editor. */
  mixed: ProduceItemReport[];
  linesConverted: number;
  itemsUpdated: number;
};

export async function normalizeProduceUnits(householdId: string, apply: boolean): Promise<ProduceHouseholdReport> {
  const hid = new Types.ObjectId(householdId);
  const report: ProduceHouseholdReport = {
    householdId,
    hasProduceCategory: false,
    items: [],
    mixed: [],
    linesConverted: 0,
    itemsUpdated: 0,
  };

  const categoryIds = await Category.find({ householdId: hid, nameLower: PRODUCE_CATEGORY }).distinct("_id");
  if (categoryIds.length === 0) return report;
  report.hasProduceCategory = true;

  const items = await Item.find({ householdId: hid, categoryId: { $in: categoryIds } });
  if (items.length === 0) return report;
  const itemIdSet = new Set(items.map((item) => item._id.toString()));

  // Tally each produce item's lines by unit.
  const tallies = await Bill.aggregate<{ _id: { itemId: Types.ObjectId; unit: string }; count: number }>([
    { $match: { householdId: hid, "lines.itemId": { $in: [...items.map((item) => item._id)] } } },
    { $unwind: "$lines" },
    { $match: { "lines.itemId": { $in: [...items.map((item) => item._id)] } } },
    { $group: { _id: { itemId: "$lines.itemId", unit: "$lines.unit" }, count: { $sum: 1 } } },
  ]);
  const unitCounts = new Map<string, Map<string, number>>();
  for (const row of tallies) {
    const key = row._id.itemId.toString();
    if (!unitCounts.has(key)) unitCounts.set(key, new Map());
    unitCounts.get(key)!.set(row._id.unit, row.count);
  }

  for (const item of items) {
    const counts = unitCounts.get(item._id.toString()) ?? new Map<string, number>();
    let weightLines = 0;
    let countLines = 0;
    for (const [unit, count] of counts) {
      if (WEIGHT_UNITS.has(unit)) weightLines += count;
      else countLines += count;
    }
    const gramLines = counts.get("g") ?? 0;

    let defaultUnitAfter = item.defaultUnit;
    let packSizeAfter = item.packSize ?? null;
    if (item.defaultUnit === "g") {
      defaultUnitAfter = "kg";
      packSizeAfter = packSizeAfter === null ? null : roundKg(packSizeAfter / 1000);
    } else if (item.defaultUnit !== "kg" && weightLines > countLines) {
      // Mostly bought by weight: kg is its usual unit. A pack size in pcs terms makes no
      // sense in kg, so it is dropped.
      defaultUnitAfter = "kg";
      packSizeAfter = null;
    }

    const entry: ProduceItemReport = {
      itemId: item._id.toString(),
      label: item.brand ? `${item.brand} ${item.name}` : item.name,
      gramLines,
      weightLines,
      countLines,
      defaultUnitBefore: item.defaultUnit,
      defaultUnitAfter,
      packSizeBefore: item.packSize ?? null,
      packSizeAfter,
    };
    const changesItem = defaultUnitAfter !== item.defaultUnit || packSizeAfter !== (item.packSize ?? null);
    if (gramLines > 0 || changesItem) report.items.push(entry);
    if (weightLines > 0 && countLines > 0) report.mixed.push(entry);

    report.linesConverted += gramLines;
    if (changesItem) report.itemsUpdated += 1;

    if (apply && changesItem) {
      item.defaultUnit = defaultUnitAfter;
      item.packSize = packSizeAfter;
      await item.save();
    }
  }

  if (!apply || report.linesConverted === 0) return report;

  const bills = await Bill.find({ householdId: hid, lines: { $elemMatch: { itemId: { $in: [...items.map((i) => i._id)] }, unit: "g" } } });
  const touched = new Set<string>();
  for (const bill of bills) {
    for (const line of bill.lines) {
      const itemId = line.itemId.toString();
      if (line.unit !== "g" || !itemIdSet.has(itemId)) continue;
      const quantity = roundKg(line.quantity / 1000);
      line.quantity = quantity;
      line.unit = "kg";
      line.unitPricePaise = derivedUnitPricePaise(line.lineTotalPaise, quantity);
      // baseQuantity/baseUnit are already in g and stay as they are, so price history is unchanged.
      touched.add(itemId);
    }
    await bill.save();
  }

  await refreshLastPurchase([...touched]);
  return report;
}
