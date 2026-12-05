import { isValidObjectId, Types, type ClientSession } from "mongoose";
import { Bill, Category, Item } from "../db/models/index.ts";
import { conflict, notFound } from "./http.ts";
import type { Item as ItemShape } from "../../shared/types.ts";
import { isProduce, PRODUCE_CATEGORY, roundKg, type Unit } from "../../shared/units.ts";

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type PopulatedCategory = { _id: { toString(): string }; name: string };

type ItemDocLike = {
  _id: { toString(): string };
  brand: string;
  name: string;
  categoryId: PopulatedCategory | { toString(): string } | null;
  defaultUnit: string;
  packSize: number | null;
  archived: boolean;
  lastPurchase: {
    unitPricePaise: number;
    unit: string;
    billDate: string;
    lineTotalPaise: number;
    quantity: number;
  } | null;
  purchaseCount: number;
};

function isPopulatedCategory(value: unknown): value is PopulatedCategory {
  return typeof value === "object" && value !== null && "name" in value;
}

function toItem(doc: ItemDocLike): ItemShape {
  const category = isPopulatedCategory(doc.categoryId) ? doc.categoryId : null;
  const categoryId = doc.categoryId === null ? null : category ? category._id.toString() : doc.categoryId.toString();

  return {
    id: doc._id.toString(),
    brand: doc.brand,
    name: doc.name,
    categoryId,
    categoryName: category?.name ?? null,
    defaultUnit: doc.defaultUnit as Unit,
    packSize: doc.packSize,
    archived: doc.archived,
    lastUnitPricePaise: doc.lastPurchase?.unitPricePaise ?? null,
    lastUnit: (doc.lastPurchase?.unit as Unit | undefined) ?? null,
    lastPurchasedOn: doc.lastPurchase?.billDate ?? null,
    lastLineTotalPaise: doc.lastPurchase?.lineTotalPaise ?? null,
    lastQuantity: doc.lastPurchase?.quantity ?? null,
    purchaseCount: doc.purchaseCount,
  };
}

export type ItemQuery = {
  q?: string;
  categoryId?: string;
  includeArchived?: boolean;
  limit?: number;
};

export async function listItems(householdId: string, query: ItemQuery = {}): Promise<ItemShape[]> {
  const filter: Record<string, unknown> = { householdId };
  if (!query.includeArchived) filter.archived = false;
  if (query.categoryId !== undefined) filter.categoryId = query.categoryId;

  if (query.q) {
    // Match against "brand name" so typing either half, or both, finds the item.
    filter.$expr = {
      $regexMatch: { input: { $concat: ["$brand", " ", "$name"] }, regex: escapeRegex(query.q), options: "i" },
    };
  }

  const docs = await Item.find(filter)
    .sort({ nameLower: 1, brandLower: 1 })
    .limit(query.limit ?? 500)
    .populate("categoryId", "name");

  // purchaseCount/lastPurchase on the Item doc are a denormalized cache that can go stale
  // (e.g. a bill edit/delete that stops referencing an item). Recompute live from bills,
  // the source of truth, so the list always reflects reality rather than the cache.
  const itemIds = docs.map((doc) => doc._id as Types.ObjectId);
  const liveStats = await Bill.aggregate([
    { $match: { householdId: new Types.ObjectId(householdId), "lines.itemId": { $in: itemIds } } },
    { $unwind: "$lines" },
    { $match: { "lines.itemId": { $in: itemIds } } },
    { $sort: { billDate: -1, "lines._id": -1 } },
    {
      $group: {
        _id: "$lines.itemId",
        purchaseCount: { $sum: 1 },
        latest: {
          $first: {
            unitPricePaise: "$lines.unitPricePaise",
            unit: "$lines.unit",
            billDate: "$billDate",
            lineTotalPaise: "$lines.lineTotalPaise",
            quantity: "$lines.quantity",
          },
        },
      },
    },
  ]);
  const statsByItemId = new Map(liveStats.map((row) => [row._id.toString(), row]));

  return docs.map((doc) => {
    const stats = statsByItemId.get(doc._id.toString());
    const live = doc.toObject() as unknown as ItemDocLike;
    live.purchaseCount = stats?.purchaseCount ?? 0;
    live.lastPurchase = stats?.latest ?? null;
    return toItem(live);
  });
}

export async function getItem(householdId: string, id: string): Promise<ItemShape | null> {
  if (!isValidObjectId(id)) return null;
  const doc = await Item.findOne({ householdId, _id: id }).populate("categoryId", "name");
  return doc ? toItem(doc as unknown as ItemDocLike) : null;
}

export async function requireItem(householdId: string, id: string): Promise<ItemShape> {
  const item = await getItem(householdId, id);
  if (!item) throw notFound("Item not found");
  return item;
}

/** Throws unless the category belongs to this household (or is null). Returns its name. */
export async function assertCategoryInHousehold(
  householdId: string,
  categoryId: string | null,
  session?: ClientSession,
): Promise<string | null> {
  if (categoryId === null) return null;
  const row = await Category.findOne({ _id: categoryId, householdId }).session(session ?? null);
  if (!row) throw notFound("Category not found");
  return row.name;
}

/**
 * Produce bought by weight is kept in kg: a "g" default becomes "kg", with the pack size
 * converted to match. Anything else (including count-based produce) is returned as is.
 */
export function produceItemUnits(
  categoryName: string | null,
  defaultUnit: Unit,
  packSize: number | null,
): { defaultUnit: Unit; packSize: number | null } {
  if (!isProduce(categoryName) || defaultUnit !== "g") return { defaultUnit, packSize };
  return { defaultUnit: "kg", packSize: packSize === null ? null : roundKg(packSize / 1000) };
}

/** Which of `itemIds` sit in this household's Produce category. */
export async function produceItemIds(
  householdId: string,
  itemIds: string[],
  session?: ClientSession,
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const produceCategories = await Category.find({ householdId, nameLower: PRODUCE_CATEGORY })
    .session(session ?? null)
    .distinct("_id");
  if (produceCategories.length === 0) return new Set();
  const ids: Types.ObjectId[] = await Item.find({
    householdId,
    _id: { $in: itemIds },
    categoryId: { $in: produceCategories },
  })
    .session(session ?? null)
    .distinct("_id");
  return new Set(ids.map((id) => id.toString()));
}

export type NewItem = { brand: string; name: string; categoryId: string | null; defaultUnit: Unit };

/**
 * Find an existing item by (brand, name) or create it. Used by bill entry and CSV import
 * so neither has to stop and send the user to the catalog first.
 *
 * Pass `session` when this needs to be part of a transaction.
 */
export async function findOrCreateItem(
  householdId: string,
  input: NewItem,
  session?: ClientSession,
): Promise<string> {
  const brandLower = input.brand.toLowerCase();
  const nameLower = input.name.toLowerCase();

  const existing = await Item.findOne({ householdId, brandLower, nameLower }).session(session ?? null);
  if (existing) {
    // An item reappearing on a new bill is back in circulation.
    if (existing.archived) {
      existing.archived = false;
      await existing.save({ session });
    }
    return existing._id.toString();
  }

  const categoryName = await assertCategoryInHousehold(householdId, input.categoryId, session);
  const { defaultUnit } = produceItemUnits(categoryName, input.defaultUnit, null);

  const [created] = await Item.create(
    [
      {
        householdId,
        brand: input.brand,
        brandLower,
        name: input.name,
        nameLower,
        categoryId: input.categoryId,
        defaultUnit,
      },
    ],
    { session },
  );

  return created!._id.toString();
}

export async function assertItemNameFree(
  householdId: string,
  brand: string,
  name: string,
  exceptId?: string,
): Promise<void> {
  const filter: Record<string, unknown> = {
    householdId,
    brandLower: brand.toLowerCase(),
    nameLower: name.toLowerCase(),
  };
  if (exceptId !== undefined) filter._id = { $ne: exceptId };

  const row = await Item.findOne(filter);
  if (row) {
    const label = brand ? `${brand} ${name}` : name;
    throw conflict(`You already have an item called "${label}"`);
  }
}
