/**
 * Store vegetables and fruits ("Produce" category) consistently in kg.
 *
 * - Every Produce bill line recorded in g becomes the same weight in kg (500 g -> 0.5 kg).
 *   The amount paid and the price history are unchanged.
 * - Produce items bought mostly by weight get kg as their usual unit.
 * - Lines in pcs / dozen / pack are left alone.
 *
 * Run this from your own machine (not a sandboxed environment) so it can reach Atlas.
 *
 * Dry run (prints the plan, writes nothing):
 *   node --env-file-if-exists=.env scripts/normalize-produce-units.ts
 *
 * Apply once the plan looks right:
 *   node --env-file-if-exists=.env scripts/normalize-produce-units.ts --apply
 */
import { connectDb, disconnectDb } from "../server/db/connection.ts";
import { Household } from "../server/db/models/household.model.ts";
import { normalizeProduceUnits } from "../server/lib/produceUnits.ts";

async function main() {
  const apply = process.argv.includes("--apply");
  await connectDb();

  for (const household of await Household.find({})) {
    const report = await normalizeProduceUnits(household._id.toString(), apply);
    console.log(`\n=== Household: ${household.name} (${household._id}) ===`);
    if (!report.hasProduceCategory) {
      console.log('  no "Produce" category — skipped.');
      continue;
    }
    if (report.items.length === 0) console.log("  nothing to change.");
    for (const item of report.items) {
      const parts: string[] = [];
      if (item.gramLines > 0) parts.push(`${item.gramLines} line(s) g -> kg`);
      if (item.defaultUnitAfter !== item.defaultUnitBefore) {
        parts.push(`usual unit ${item.defaultUnitBefore} -> ${item.defaultUnitAfter}`);
      }
      if (item.packSizeAfter !== item.packSizeBefore) {
        parts.push(`pack size ${item.packSizeBefore ?? "none"} -> ${item.packSizeAfter ?? "none"}`);
      }
      console.log(`  ${item.label}: ${parts.join(", ")}`);
    }
    if (report.mixed.length > 0) {
      console.log("\n  Bought both by weight and by count (pcs lines left as is — check by hand if wrong):");
      for (const item of report.mixed) {
        console.log(`    ${item.label}: ${item.weightLines} by weight, ${item.countLines} by count`);
      }
    }
    console.log(`\n  total: ${report.linesConverted} line(s) to kg, ${report.itemsUpdated} item(s) updated`);
  }

  await disconnectDb();
  console.log(apply ? "\nAll done." : "\nDry run complete — re-run with --apply to write changes.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
