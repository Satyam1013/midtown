import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { writeFileSync } from 'fs';
import { Model, Types } from 'mongoose';
import { AppModule } from '../../app.module';
import { DayRegisterEntry, EntrySource } from '../../entries/schemas/day-register-entry.schema';
import { FolioLine } from '../../folio/schemas/folio-line.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { invoiceAppTotal, StayBillService } from '../../stays/stay-bill.service';

// Phase 10: stay invoices for downloads, stayId on register lines.
//
//   npm run migrate:stay-invoices             report only, changes nothing
//   npm run migrate:stay-invoices -- --apply  also fills stayId on old register entries
//                                             where the stay is certain (see 2.)
//
// 1. Rebuilds GET /stays/:id/invoice for every running and checked-out stay and adds it
//    up as the app does; any stay whose total differs from its final bill is listed.
// 2. Register entries of a stay with no stayId: filled from the folio line the entry
//    posted (certain, when the entry has a source), or for check-in / check-out / stay payment / refund entries from
//    the one stay in that room on that date. Anything else is listed, never guessed.
//
// Writes stay-invoices-report.csv (ids, rooms, dates, amounts; no guest names). Only
// register entries' stayId is ever written; money, numbers and counters are not touched.
const log = new Logger('Migrate');
const apply = process.argv.includes('--apply');
const STAY_SOURCES = [EntrySource.CHECKIN, EntrySource.CHECKOUT, EntrySource.STAY_PAYMENT, EntrySource.REFUND];

const csv = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] });
  try {
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const entries = app.get<Model<DayRegisterEntry>>(getModelToken(DayRegisterEntry.name));
    const folio = app.get<Model<FolioLine>>(getModelToken(FolioLine.name));
    const bills = app.get(StayBillService);
    const rows: string[][] = [];

    // 1. Invoice totals against the final bill.
    const all = await stays.find({ status: { $in: [StayStatus.IN_HOUSE, StayStatus.CHECKED_OUT] } }).select('_id').lean();
    let ok = 0;
    for (const { _id } of all) {
      const inv = await bills.invoice(_id);
      const app = invoiceAppTotal(inv);
      if (Math.abs(app - inv.total) < 0.005) {
        ok++;
        continue;
      }
      rows.push(['INVOICE_TOTAL', String(_id), inv.invoiceNo, inv.roomNumber, inv.status, inv.checkOutDate, String(inv.total), String(app), (app - inv.total).toFixed(2), 'App total differs from the final bill']);
    }
    log.log(`Invoices: ${all.length} stays checked, ${ok} add up to their final bill, ${all.length - ok} differ (listed)`);

    // 2. stayId on register entries.
    const missing = await entries.find({ $or: [{ stayId: null }, { stayId: { $exists: false } }] }).select('_id businessDate time roomId type source amount').lean();
    const viaFolio = new Map(
      (await folio.find({ entryId: { $in: missing.map((e) => e._id) } }).select('entryId stayId').setOptions({ withDeleted: true }).lean()).map((l) => [String(l.entryId), l.stayId]),
    );
    const fill: { id: Types.ObjectId; stayId: Types.ObjectId; how: string }[] = [];
    let manual = 0;
    for (const e of missing) {
      const linked = viaFolio.get(String(e._id));
      if (linked && e.source) {
        fill.push({ id: e._id, stayId: linked as Types.ObjectId, how: 'folio line' });
        continue;
      }
      if (linked) {
        // No source: the register reads it as manual; a stayId would re-class it on past days.
        rows.push(['ENTRY_NO_STAY', String(e._id), '', '', '', e.businessDate, String(e.amount), '', '', `${e.type}: posted to stay ${String(linked)} but has no source; left for a decision`]);
        continue;
      }
      if (!e.source || !STAY_SOURCES.includes(e.source)) {
        manual++;
        continue;
      }
      const candidates = e.roomId
        ? await stays
            .find({ roomId: e.roomId, checkIn: { $lte: e.businessDate }, checkOut: { $gte: e.businessDate } })
            .select('_id')
            .setOptions({ withDeleted: true })
            .lean()
        : [];
      if (candidates.length === 1) fill.push({ id: e._id, stayId: candidates[0]._id, how: 'room and date' });
      else rows.push(['ENTRY_NO_STAY', String(e._id), '', '', e.source, e.businessDate, String(e.amount), '', '', `${e.type}: ${candidates.length ? `${candidates.length} stays in that room on that date` : 'no stay in that room on that date'}`]);
    }
    log.log(`Register entries without stayId: ${missing.length}. Fillable: ${fill.length} (${fill.filter((f) => f.how === 'folio line').length} via their folio line). Manual / other entries left null: ${manual}. Unmatched stay entries: ${rows.filter((r) => r[0] === 'ENTRY_NO_STAY').length} (listed)`);

    writeFileSync(
      'stay-invoices-report.csv',
      [['issue', 'id', 'invoiceNo', 'room', 'status_or_source', 'date', 'amount_or_total', 'app_total', 'difference', 'note'], ...rows].map((r) => r.map(csv).join(',')).join('\n') + '\n',
    );
    log.log(`Wrote stay-invoices-report.csv (${rows.length} rows). Share only with the owner.`);

    if (!apply) {
      log.log('Report only. Run with -- --apply to fill stayId on the fillable entries.');
      return;
    }
    let done = 0;
    for (const f of fill) {
      const res = await entries.updateOne({ _id: f.id, $or: [{ stayId: null }, { stayId: { $exists: false } }] }, { $set: { stayId: f.stayId } });
      done += res.modifiedCount;
    }
    log.log(`Filled stayId on ${done} entries`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
