import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, ApiRequestError, type Shop } from "../api.ts";
import { Card, CardHead, ErrorBanner, Loading, Modal, PageHead } from "../components/ui.tsx";
import { ItemCombo, type ItemChoice } from "../components/ItemCombo.tsx";
import { derivedUnitPricePaise, formatPaise, lineTotalPaise, rupeesToPaise } from "@shared/money.ts";
import { isProduce, normalizeProduceQuantity, UNITS, type Unit } from "@shared/units.ts";
import { PAYMENT_METHODS, type PaymentMethod } from "@shared/schemas.ts";
import type { Category, Item } from "@shared/types.ts";
import type { BillInput } from "@shared/schemas.ts";

type NewItemDraft = { brand: string; name: string; categoryId: string | null; defaultUnit: Unit; packSize: null };

type LineDraft = {
  key: string;
  /** Set once an existing item is picked. */
  itemId: string | null;
  /** Set once a new item is confirmed in the create dialog. */
  newItem: NewItemDraft | null;
  /** What is typed in the combo. Kept even after picking, so the field shows the choice. */
  search: string;
  quantity: string;
  unit: Unit;
  /** The line's total as printed on the receipt — what's actually entered and saved. */
  lineTotal: string;
  /**
   * The picked item's last paid unit price, in paise. Used only to suggest a starting
   * total once quantity is entered — never saved. Null for a brand-new item.
   */
  priceHintPaise: number | null;
};

let keyCounter = 0;
const emptyLine = (): LineDraft => ({
  key: `line-${keyCounter++}`,
  itemId: null,
  newItem: null,
  search: "",
  quantity: "",
  unit: "pcs",
  lineTotal: "",
  priceHintPaise: null,
});

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD in local time.

const itemLabel = (item: Item) => (item.brand ? `${item.brand} ${item.name}` : item.name);

/** Splits "Amul Milk" into brand + name using a known brand list; falls back to no brand. */
function splitLabel(label: string, knownBrands: string[]): { brand: string; name: string } {
  const match = knownBrands.find(
    (brand) => brand && label.toLowerCase().startsWith(`${brand.toLowerCase()} `),
  );
  if (match) return { brand: match, name: label.slice(match.length).trim() };
  return { brand: "", name: label };
}

export function BillEntry() {
  const params = useParams();
  const navigate = useNavigate();
  const editingId = params["id"] ?? null;

  const [items, setItems] = useState<Item[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [shops, setShops] = useState<Shop[]>([]);
  const [loading, setLoading] = useState(true);

  const [billDate, setBillDate] = useState(today());
  const [shop, setShop] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("Cash");
  const [statedTotal, setStatedTotal] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([emptyLine()]);

  const [creatingFor, setCreatingFor] = useState<{ key: string; label: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  const itemRefs = useRef(new Map<string, HTMLInputElement>());
  const [focusKey, setFocusKey] = useState<string | null>(null);

  const registerItemRef = useCallback((key: string, node: HTMLInputElement | null) => {
    if (node) itemRefs.current.set(key, node);
    else itemRefs.current.delete(key);
  }, []);

  // Focus after the row has been committed. Scheduling the focus straight from the click
  // handler races React's render, and the new input isn't in the DOM yet.
  useEffect(() => {
    if (focusKey === null) return;
    itemRefs.current.get(focusKey)?.focus();
    setFocusKey(null);
  }, [focusKey]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.items(), api.categories(), api.shops()])
      .then(([loadedItems, loadedCategories, loadedShops]) => {
        if (cancelled) return;
        setItems(loadedItems);
        setCategories(loadedCategories);
        setShops(loadedShops);
      })
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not load data"))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, []);

  // Editing loads the existing bill into the same form the create flow uses.
  useEffect(() => {
    if (editingId === null) return;
    let cancelled = false;
    api
      .bill(editingId)
      .then((bill) => {
        if (cancelled) return;
        setBillDate(bill.billDate);
        setShop(bill.shop);
        setPaymentMethod(bill.paymentMethod);
        setStatedTotal(bill.statedTotalPaise === null ? "" : (bill.statedTotalPaise / 100).toFixed(2));
        setNote(bill.note);
        setLines(
          bill.lines.map((line) => ({
            key: `line-${keyCounter++}`,
            itemId: line.itemId,
            newItem: null,
            search: line.brand ? `${line.brand} ${line.itemName}` : line.itemName,
            quantity: String(line.quantity),
            unit: line.unit,
            lineTotal: (line.lineTotalPaise / 100).toFixed(2),
            priceHintPaise: line.unitPricePaise,
          })),
        );
      })
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not load that bill"));
    return () => {
      cancelled = true;
    };
  }, [editingId]);

  const knownBrands = useMemo(
    () => [...new Set(items.map((item) => item.brand).filter(Boolean))].sort((a, b) => b.length - a.length),
    [items],
  );

  const update = (key: string, patch: Partial<LineDraft>) =>
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  const addLine = useCallback(() => {
    const line = emptyLine();
    setLines((current) => [...current, line]);
    setFocusKey(line.key);
  }, []);

  function removeLine(key: string) {
    setLines((current) => (current.length === 1 ? [emptyLine()] : current.filter((line) => line.key !== key)));
  }

  function pick(key: string, choice: ItemChoice) {
    if (choice.kind === "existing") {
      const { item } = choice;
      setLines((current) =>
        current.map((line) => {
          if (line.key !== key) return line;
          const patch: Partial<LineDraft> = {
            itemId: item.id,
            newItem: null,
            search: itemLabel(item),
            unit: item.lastUnit ?? item.defaultUnit,
            priceHintPaise: item.lastUnitPricePaise,
          };
          // If a quantity is already typed, suggest a starting total from the last price
          // paid — that's what makes a repeat shop mostly Enter, Enter, Enter. The user
          // can always overwrite it with what the receipt actually says.
          const quantity = Number(line.quantity);
          if (line.lineTotal === "" && item.lastUnitPricePaise !== null && Number.isFinite(quantity) && quantity > 0) {
            patch.lineTotal = (lineTotalPaise(quantity, item.lastUnitPricePaise) / 100).toFixed(2);
          }
          return { ...line, ...patch };
        }),
      );
    } else {
      setCreatingFor({ key, label: choice.label });
    }
  }

  function confirmNewItem(draft: NewItemDraft) {
    if (!creatingFor) return;
    update(creatingFor.key, {
      itemId: null,
      newItem: draft,
      search: draft.brand ? `${draft.brand} ${draft.name}` : draft.name,
      unit: draft.defaultUnit,
      priceHintPaise: null,
    });
    setCreatingFor(null);
  }

  const computed = useMemo(() => {
    let total = 0;
    let ready = 0;
    for (const line of lines) {
      const quantity = Number(line.quantity);
      const totalPaise = rupeesToPaise(line.lineTotal);
      const hasItem = line.itemId !== null || line.newItem !== null;
      if (hasItem && Number.isFinite(quantity) && quantity > 0 && totalPaise !== null) {
        total += totalPaise;
        ready += 1;
      }
    }
    return { total, ready };
  }, [lines]);

  const statedPaise = rupeesToPaise(statedTotal);
  const difference = statedPaise === null ? null : computed.total - statedPaise;

  function lineIsProduce(line: LineDraft): boolean {
    if (line.itemId !== null) return isProduce(items.find((item) => item.id === line.itemId)?.categoryName);
    if (line.newItem?.categoryId) {
      return isProduce(categories.find((category) => category.id === line.newItem!.categoryId)?.name);
    }
    return false;
  }

  function buildPayload(): BillInput | null {
    const payloadLines: BillInput["lines"] = [];

    for (const rawLine of lines) {
      // Vegetables and fruits weighed in g are saved in kg (the server enforces this too).
      const line =
        rawLine.unit === "g" && rawLine.quantity !== "" && lineIsProduce(rawLine)
          ? (() => {
              const normalized = normalizeProduceQuantity(Number(rawLine.quantity), rawLine.unit);
              return { ...rawLine, quantity: String(normalized.quantity), unit: normalized.unit };
            })()
          : rawLine;
      const quantity = Number(line.quantity);
      const lineTotalPaiseValue = rupeesToPaise(line.lineTotal);
      const hasItem = line.itemId !== null || line.newItem !== null;

      // Blank trailing rows are normal in a grid; skip them rather than erroring.
      if (!hasItem && line.search.trim() === "" && line.quantity === "" && line.lineTotal === "") continue;

      if (!hasItem) {
        setError(`Pick or create an item for "${line.search || "the empty row"}"`);
        return null;
      }
      if (!Number.isFinite(quantity) || quantity <= 0) {
        setError(`Enter a quantity greater than zero for "${line.search}"`);
        return null;
      }
      if (lineTotalPaiseValue === null || lineTotalPaiseValue < 0) {
        setError(`Enter the line total for "${line.search}"`);
        return null;
      }

      payloadLines.push(
        line.itemId !== null
          ? { itemId: line.itemId, quantity, unit: line.unit, lineTotalPaise: lineTotalPaiseValue }
          : { newItem: line.newItem!, quantity, unit: line.unit, lineTotalPaise: lineTotalPaiseValue },
      );
    }

    if (payloadLines.length === 0) {
      setError("Add at least one line before saving");
      return null;
    }
    if (shop.trim() === "") {
      setError("Enter the shop name");
      return null;
    }

    return {
      billDate,
      shop: shop.trim(),
      paymentMethod,
      statedTotalPaise: statedPaise,
      note: note.trim(),
      lines: payloadLines,
    };
  }

  async function save() {
    setError(null);
    setSavedMessage(null);
    const payload = buildPayload();
    if (!payload) return;

    setSaving(true);
    try {
      if (editingId !== null) {
        await api.updateBill(editingId, payload);
        navigate("/bills");
        return;
      }

      const bill = await api.createBill(payload);
      setSavedMessage(`Saved ${formatPaise(bill.computedTotalPaise)} at ${bill.shop}.`);
      // Keep date, shop and payment method: several bills from one trip is the common case.
      setLines([emptyLine()]);
      setStatedTotal("");
      setNote("");
      const [refreshedItems, refreshedShops] = await Promise.all([api.items(), api.shops()]);
      setItems(refreshedItems);
      setShops(refreshedShops);
    } catch (caught) {
      setError(caught instanceof ApiRequestError ? caught.message : "Could not save the bill");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <Loading />;

  return (
    <>
      <PageHead
        title={editingId !== null ? "Edit bill" : "New bill"}
        subtitle="Enter the total printed for each line. Price per unit is worked out for you."
      >
        {editingId !== null && (
          <button type="button" className="ghost" onClick={() => navigate("/bills")}>
            Cancel
          </button>
        )}
        <button type="button" className="primary" onClick={() => void save()} disabled={saving}>
          {saving ? "Saving…" : editingId !== null ? "Save changes" : "Save bill"}
        </button>
      </PageHead>

      <ErrorBanner error={error} />
      {savedMessage && (
        <div className="banner ok" style={{ marginBottom: "1rem" }}>
          {savedMessage}
        </div>
      )}

      <Card>
        <div className="card-body">
          <div className="form-row">
            <div>
              <label htmlFor="billDate">Date</label>
              <input
                id="billDate"
                type="date"
                value={billDate}
                onChange={(event) => setBillDate(event.target.value)}
              />
            </div>
            <div>
              <label htmlFor="shop">Shop</label>
              <input
                id="shop"
                list="shop-options"
                value={shop}
                onChange={(event) => setShop(event.target.value)}
                placeholder="e.g. DMart"
              />
              <datalist id="shop-options">
                {shops.map((entry) => (
                  <option key={entry.shop} value={entry.shop} />
                ))}
              </datalist>
            </div>
            <div>
              <label htmlFor="payment">Paid with</label>
              <select
                id="payment"
                value={paymentMethod}
                onChange={(event) => setPaymentMethod(event.target.value as PaymentMethod)}
              >
                {PAYMENT_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {method}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="statedTotal">Bill total (as printed)</label>
              <input
                id="statedTotal"
                className="num"
                inputMode="decimal"
                value={statedTotal}
                onChange={(event) => setStatedTotal(event.target.value)}
                placeholder="optional"
              />
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <CardHead title="Items">
          <span className="small faint">Enter on an empty item field adds a row</span>
        </CardHead>

        <div className="card-body tight">
          {/* A data-entry grid, not read-only data — div-based (not a <table>) so the
              mobile layout can restructure quantity+unit onto one line and stack the
              rest, instead of just shrinking table columns until they're unreadable.
              See .lines-grid / .line-row in styles.css. */}
          <div className="lines-grid" role="table" aria-label="Bill line items">
            <div className="lines-head" role="row">
              <span role="columnheader">Item</span>
              <span role="columnheader" className="num-cell">Qty</span>
              <span role="columnheader">Unit</span>
              <span role="columnheader" className="num-cell">Line total</span>
              <span role="columnheader" className="num-cell">Price / unit</span>
              <span role="columnheader" aria-label="Remove" />
            </div>

            {lines.map((line, index) => {
              const quantity = Number(line.quantity);
              const totalPaise = rupeesToPaise(line.lineTotal);
              const unitPricePaise =
                Number.isFinite(quantity) && quantity > 0 && totalPaise !== null
                  ? derivedUnitPricePaise(totalPaise, quantity)
                  : null;

              return (
                <div className="line-row" role="row" key={line.key}>
                  <div className="line-cell col-item" role="cell">
                    <span className="mobile-label">Item</span>
                    <ItemCombo
                      ref={(node) => registerItemRef(line.key, node)}
                      items={items}
                      value={line.search}
                      onValueChange={(value) =>
                        // Typing after a pick clears the link, so a stale item can't be saved.
                        update(line.key, { search: value, itemId: null, newItem: null })
                      }
                      onPick={(choice) => pick(line.key, choice)}
                      onEnterEmpty={index === lines.length - 1 ? addLine : undefined}
                    />
                  </div>

                  <div className="qty-unit-pair">
                    <div className="line-cell col-qty" role="cell">
                      <span className="mobile-label">Qty</span>
                      <input
                        className="num"
                        inputMode="decimal"
                        value={line.quantity}
                        onChange={(event) => {
                          const quantity = event.target.value;
                          setLines((current) =>
                            current.map((l) => {
                              if (l.key !== line.key) return l;
                              // Suggest a total from the last price paid, but only while
                              // the total is still untouched — the receipt always wins.
                              if (l.lineTotal !== "" || l.priceHintPaise === null) return { ...l, quantity };
                              const parsedQuantity = Number(quantity);
                              if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0) return { ...l, quantity };
                              return {
                                ...l,
                                quantity,
                                lineTotal: (lineTotalPaise(parsedQuantity, l.priceHintPaise) / 100).toFixed(2),
                              };
                            }),
                          );
                        }}
                        aria-label="Quantity"
                      />
                    </div>
                    <div className="line-cell col-unit" role="cell">
                      <span className="mobile-label">Unit</span>
                      <select
                        value={line.unit}
                        onChange={(event) => update(line.key, { unit: event.target.value as Unit })}
                        aria-label="Unit"
                      >
                        {UNITS.map((unit) => (
                          <option key={unit} value={unit}>
                            {unit}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="line-cell col-total" role="cell">
                    <span className="mobile-label">Line total</span>
                    <input
                      className="num"
                      inputMode="decimal"
                      value={line.lineTotal}
                      onChange={(event) => update(line.key, { lineTotal: event.target.value })}
                      aria-label="Line total"
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && index === lines.length - 1) {
                          event.preventDefault();
                          addLine();
                        }
                      }}
                    />
                  </div>

                  <div className="line-cell col-price num-cell mono faint" role="cell">
                    {unitPricePaise === null ? "—" : `${formatPaise(unitPricePaise)}/${line.unit}`}
                  </div>

                  <div className="line-cell col-x" role="cell">
                    <button
                      type="button"
                      className="ghost small line-remove"
                      onClick={() => removeLine(line.key)}
                      aria-label="Remove line"
                      title="Remove line"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card-body" style={{ paddingTop: 0 }}>
          <button type="button" className="small" onClick={addLine}>
            + Add line
          </button>
        </div>

        <div className="totals-bar">
          <span className="small muted">
            {computed.ready} line{computed.ready === 1 ? "" : "s"} entered
          </span>
          <span>
            <span className="small muted">Sum of lines </span>
            <span className="amount">{formatPaise(computed.total)}</span>
          </span>
        </div>
      </Card>

      {/* Warns, never blocks: real receipts have discounts and rounding. */}
      {difference !== null && difference !== 0 && (
        <div className="banner warn" style={{ marginTop: "1rem" }}>
          Sum of lines is {formatPaise(Math.abs(difference))} {difference > 0 ? "more" : "less"} than the printed
          total of {formatPaise(statedPaise!)}. You can still save.
        </div>
      )}
      {difference === 0 && (
        <div className="banner ok" style={{ marginTop: "1rem" }}>
          Matches the printed total.
        </div>
      )}

      <Card>
        <div className="card-body">
          <label htmlFor="note">Note</label>
          <input
            id="note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="optional — e.g. monthly stock-up"
          />
        </div>
      </Card>

      {creatingFor && (
        <NewItemDialog
          label={creatingFor.label}
          categories={categories}
          knownBrands={knownBrands}
          onCancel={() => setCreatingFor(null)}
          onConfirm={confirmNewItem}
        />
      )}
    </>
  );
}

function NewItemDialog({
  label,
  categories,
  knownBrands,
  onCancel,
  onConfirm,
}: {
  label: string;
  categories: Category[];
  knownBrands: string[];
  onCancel: () => void;
  onConfirm: (draft: NewItemDraft) => void;
}) {
  const guess = useMemo(() => splitLabel(label, knownBrands), [label, knownBrands]);
  const [brand, setBrand] = useState(guess.brand);
  const [name, setName] = useState(guess.name);
  const [categoryId, setCategoryId] = useState<string>("");
  const [defaultUnit, setDefaultUnit] = useState<Unit>("pcs");

  return (
    <Modal title="Add a new item" onClose={onCancel}>
      <div className="field">
        <label htmlFor="new-brand">Brand</label>
        <input
          id="new-brand"
          list="brand-options"
          value={brand}
          onChange={(event) => setBrand(event.target.value)}
          placeholder="optional"
        />
        <datalist id="brand-options">
          {knownBrands.map((option) => (
            <option key={option} value={option} />
          ))}
        </datalist>
      </div>

      <div className="field">
        <label htmlFor="new-name">Item name</label>
        <input id="new-name" value={name} onChange={(event) => setName(event.target.value)} autoFocus />
      </div>

      <div className="form-row" style={{ marginBottom: "1rem" }}>
        <div>
          <label htmlFor="new-category">Category</label>
          <select
            id="new-category"
            value={categoryId}
            onChange={(event) => {
              const next = event.target.value;
              setCategoryId(next);
              // Vegetables and fruits are bought by weight unless the user says otherwise.
              const nextName = categories.find((category) => category.id === next)?.name;
              if (isProduce(nextName) && (defaultUnit === "pcs" || defaultUnit === "g")) setDefaultUnit("kg");
            }}
          >
            <option value="">Uncategorised</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="new-unit">Usual unit</label>
          <select
            id="new-unit"
            value={defaultUnit}
            onChange={(event) => setDefaultUnit(event.target.value as Unit)}
          >
            {UNITS.map((unit) => (
              <option key={unit} value={unit}>
                {unit}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="button-row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={name.trim() === ""}
          onClick={() =>
            onConfirm({
              brand: brand.trim(),
              name: name.trim(),
              categoryId: categoryId === "" ? null : categoryId,
              defaultUnit:
                defaultUnit === "g" && isProduce(categories.find((category) => category.id === categoryId)?.name)
                  ? "kg"
                  : defaultUnit,
              packSize: null,
            })
          }
        >
          Add item
        </button>
      </div>

      <p className="small faint" style={{ marginTop: "0.75rem", marginBottom: 0 }}>
        The item is created when you save the bill.
      </p>
    </Modal>
  );
}
