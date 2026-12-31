import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { writeFileSync } from 'fs';
import { Model } from 'mongoose';
import { BillPrint } from '../../stays/schemas/bill-print.schema';
import { Room } from '../../rooms/schemas/room.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { Counter } from '../schemas/counter.schema';
import { SeedModule } from './seed.module';

// Phase 6, invoice numbers (MTH-000001 …).
//
//   npm run migrate:invoice-numbers
//
// 1. Gives every stay invoiceNo / invoiceCancelledAt / invoiceCancelledByUserId = null
//    where missing. Past check-outs are NOT numbered; in-house stays get a number when
//    their bill is printed or they check out.
// 2. Builds the unique index on invoiceNo (the app also builds it on start).
// 3. Shows the counter: with none yet, the first number will be MTH-000001.
// 4. Lists, in invoice-numbers-report.csv, every numbered stay that was neither printed
//    nor checked out (a number given too early), and any number the counter skipped.
//    These are only reported: no number is changed, reused or deleted.
// Safe to run again; nothing else changes.
const log = new Logger('Migrate');

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const counters = app.get<Model<Counter>>(getModelToken(Counter.name));
    let changed = 0;
    for (const field of ['invoiceNo', 'invoiceCancelledAt', 'invoiceCancelledByUserId']) {
      const res = await stays.updateMany({ [field]: { $exists: false } }, { $set: { [field]: null } }).setOptions({ withDeleted: true });
      changed += res.modifiedCount;
    }
    log.log(`Stays given the new fields: ${changed} updates`);
    await stays.collection.createIndex(
      { invoiceNo: 1 },
      { unique: true, name: 'one_invoice_number', partialFilterExpression: { invoiceNo: { $type: 'string' } } },
    );
    log.log('Unique index one_invoice_number is in place');
    const numbered = await stays.countDocuments({ invoiceNo: { $type: 'string' } }).setOptions({ withDeleted: true });
    const inHouse = await stays.countDocuments({ status: StayStatus.IN_HOUSE, invoiceNo: null });
    const counter = await counters.findOne({ key: 'stay-invoice-no' }).lean();
    log.log(`Stays with a number: ${numbered}. In-house stays waiting for one: ${inHouse}.`);
    log.log(`Next invoice number: MTH-${String((counter?.seq ?? 0) + 1).padStart(6, '0')}`);

    // ── numbers given without a print or a check-out ───────────────────────
    const numberedStays = await stays.find({ invoiceNo: { $type: 'string' } }).setOptions({ withDeleted: true }).sort({ invoiceNo: 1 }).lean();
    const prints = app.get<Model<BillPrint>>(getModelToken(BillPrint.name));
    const printed = new Set((await prints.find({ stayId: { $in: numberedStays.map((s) => s._id) } }).select('stayId').lean()).map((p) => String(p.stayId)));
    const rooms = app.get<Model<Room>>(getModelToken(Room.name));
    const numberOf = new Map((await rooms.find({}).select('number').setOptions({ withDeleted: true }).lean()).map((r) => [String(r._id), r.number]));
    const csv = (v: unknown) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
    const rows = [['invoiceNo', 'stayId', 'room', 'guest', 'check-in', 'status', 'bill printed', 'given by', 'given at', 'finding'].join(',')];
    let early = 0;
    for (const s of numberedStays) {
      const wasPrinted = printed.has(String(s._id));
      const checkedOut = s.status === StayStatus.CHECKED_OUT;
      if (wasPrinted || checkedOut) continue;
      early++;
      const finding = s.status === StayStatus.CANCELLED ? 'Deleted stay: number cancelled' : 'In house, never printed: number given too early';
      rows.push([s.invoiceNo, String(s._id), numberOf.get(String(s.roomId)) ?? '', s.guestName, s.checkIn, s.status, 'no', s.invoiceNoSource ?? 'unknown (before tracking)', s.invoiceNoAt ? s.invoiceNoAt.toISOString() : '', finding].map(csv).join(','));
    }
    // Numbers the counter gave out that no stay holds.
    const held = new Set(numberedStays.map((s) => s.invoiceNo));
    for (let n = 1; n <= (counter?.seq ?? 0); n++) {
      const no = `MTH-${String(n).padStart(6, '0')}`;
      if (!held.has(no)) rows.push([no, '', '', '', '', '', '', '', '', 'Missing: no stay holds this number'].map(csv).join(','));
    }
    writeFileSync('invoice-numbers-report.csv', rows.join('\n') + '\n');
    log.log(`Numbered but neither printed nor checked out: ${early}. Missing numbers: ${rows.length - 1 - early}. Listed in invoice-numbers-report.csv; nothing was changed.`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
