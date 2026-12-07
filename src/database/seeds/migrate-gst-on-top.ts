import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import Decimal from 'decimal.js';
import { writeFileSync } from 'fs';
import { Connection, Model, Types } from 'mongoose';
import { LEGACY_ROOM_GST_PCT } from '../../common/services/gst.service';
import { dec, toD128 } from '../../common/utils/money';
import { BILL_SECTIONS, BillSection, FolioService, gstOn, SOURCE_SECTION } from '../../folio/folio.service';
import { FolioLine, FolioSource } from '../../folio/schemas/folio-line.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { SeedModule } from './seed.module';

// GST only as staff enter it.
//
//   npm run migrate:gst-on-top            report only, changes nothing
//   npm run migrate:gst-on-top -- --apply corrects IN-HOUSE stays only
//
// In-house stays: every room, food and other charge line that has GST inside it
// is rewritten to its listed price (before GST), and GST is then added at the
// stay's saved rates only (none saved = no GST). Payments, register entries,
// closed days, checked-out stays and invoices are never touched.
//
// Checked-out stays whose charges included GST that staff never entered are only
// reported, to gst-report-checked-out.csv.
const log = new Logger('Migrate');
const apply = process.argv.includes('--apply');
const CHARGE_SOURCES = [FolioSource.TARIFF, FolioSource.FOOD, FolioSource.OTHER];
const LEGACY_PCT: Record<BillSection, number> = { STAY: LEGACY_ROOM_GST_PCT, FOOD: 5, OTHER: 18 };

/** The charge before GST, and the GST that was inside it. */
function untaxed(l: FolioLine & { _id: Types.ObjectId }) {
  const amount = dec(l.amount);
  if (l.taxable != null && l.cgst != null && l.sgst != null) {
    return { listed: dec(l.taxable), tax: dec(l.cgst).plus(dec(l.sgst)) };
  }
  // Lines from before breakups were stored: GST on top at the line's rate (rooms: 12%).
  const pct = l.gstPct ?? LEGACY_PCT[SOURCE_SECTION[l.source]!];
  const listed = amount.times(100).dividedBy(100 + pct).toDecimalPlaces(2);
  return { listed, tax: amount.minus(listed) };
}

const money = (d: Decimal) => d.toFixed(2);

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const db = app.get<Connection>(getConnectionToken());
    const lines = app.get<Model<FolioLine>>(getModelToken(FolioLine.name));
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const folio = new FolioService(lines, stays);

    // ── in-house stays ───────────────────────────────────────────────────────
    const inHouse = await stays.find({ status: StayStatus.IN_HOUSE }).lean();
    const rows: string[] = [];
    let affected = 0;
    for (const stay of inHouse) {
      const all = await lines.find({ stayId: stay._id }).lean();
      const charges = all.filter((l) => CHARGE_SOURCES.includes(l.source));
      const fixes = charges.map((l) => ({ l, ...untaxed(l as any) })).filter((x) => !x.tax.isZero());
      const oldBalance = all.reduce((t, l) => t.plus(dec(l.amount)), dec(0));
      // New balance: everything except charges and GST lines as is, charges at their listed price, GST at the saved rates.
      const kept = all.filter((l) => !CHARGE_SOURCES.includes(l.source) && l.source !== FolioSource.GST).reduce((t, l) => t.plus(dec(l.amount)), dec(0));
      const base: Record<BillSection, Decimal> = { STAY: dec(0), FOOD: dec(0), OTHER: dec(0) };
      for (const l of charges) base[SOURCE_SECTION[l.source]!] = base[SOURCE_SECTION[l.source]!].plus(untaxed(l as any).listed);
      const rates = stay.billTax ? { STAY: stay.billTax.stay, FOOD: stay.billTax.food, OTHER: stay.billTax.other } : { STAY: 0, FOOD: 0, OTHER: 0 };
      const gst = BILL_SECTIONS.reduce((t, s) => t.plus(gstOn(base[s], Number(rates[s])).tax), dec(0));
      const newBalance = kept.plus(base.STAY).plus(base.FOOD).plus(base.OTHER).plus(gst);
      if (newBalance.eq(oldBalance)) continue;
      affected++;
      const room = await db.collection('rooms').findOne({ _id: stay.roomId }, { projection: { number: 1 } });
      log.log(
        `Room ${room?.number ?? '?'} ${stay.guestName} (${stay._id}): balance ${money(oldBalance)} → ${money(newBalance)}` +
          ` | GST inside charges ${money(fixes.reduce((t, x) => t.plus(x.tax), dec(0)))}, saved rates ${stay.billTax ? `${rates.STAY}/${rates.FOOD}/${rates.OTHER}` : 'none'}`,
      );
      rows.push([room?.number ?? '', stay.guestName, String(stay._id), money(oldBalance), money(newBalance), money(newBalance.minus(oldBalance))].join(','));

      if (apply) {
        const session = await db.startSession();
        try {
          await session.withTransaction(async () => {
            for (const { l, listed } of fixes) {
              const amount = toD128(listed);
              await lines.updateOne(
                { _id: l._id },
                { $set: { amount, taxable: amount, gstPct: 0, cgst: toD128('0'), sgst: toD128('0'), head: l.head.replace(/\s*(\+|incl\.)\s*[\d.]+% GST$/, '') } },
                { session },
              );
            }
            await folio.syncGst(stay._id, session);
          });
        } finally {
          await session.endSession();
        }
      }
    }
    if (rows.length) writeFileSync('gst-report-in-house.csv', ['room,guest,stayId,oldBalance,newBalance,change', ...rows].join('\n') + '\n');
    log.log(`In-house stays: ${inHouse.length}, with a balance to correct: ${affected}${rows.length ? ' (gst-report-in-house.csv)' : ''}`);
    if (!affected) log.log('Nothing to correct.');
    else log.log(apply ? 'Corrected.' : 'Report only: nothing was changed. Run again with --apply to correct these in-house stays.');

    // ── checked-out stays: report only ───────────────────────────────────────
    const out = await stays.find({ status: StayStatus.CHECKED_OUT }).select('guestName roomId billNo billDate billTax').lean();
    const charged: string[] = [];
    let total = dec(0);
    for (const stay of out) {
      const charges = await lines.find({ stayId: stay._id, source: { $in: CHARGE_SOURCES } }).lean();
      const tax = charges.reduce((t, l) => t.plus(untaxed(l as any).tax), dec(0));
      if (tax.isZero()) continue;
      total = total.plus(tax);
      const room = await db.collection('rooms').findOne({ _id: stay.roomId }, { projection: { number: 1 } });
      charged.push([room?.number ?? '', `"${stay.guestName.replace(/"/g, "'")}"`, String(stay._id), stay.billNo ?? '', stay.billDate ?? '', money(tax), stay.billTax ? 'yes' : 'no'].join(','));
    }
    if (charged.length) writeFileSync('gst-report-checked-out.csv', ['room,guest,stayId,billNo,billDate,gstCharged,ratesSavedByStaff', ...charged].join('\n') + '\n');
    log.log(`Checked-out stays charged GST the server added: ${charged.length}, total ${money(total)}${charged.length ? ' (gst-report-checked-out.csv). Not changed.' : ''}`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
