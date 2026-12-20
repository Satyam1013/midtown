import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import Decimal from 'decimal.js';
import { writeFileSync } from 'fs';
import { Model, Types } from 'mongoose';
import { dec } from '../../common/utils/money';
import { Customer } from '../../customers/schemas/customer.schema';
import { FolioService } from '../../folio/folio.service';
import { FolioLine, FolioSource } from '../../folio/schemas/folio-line.schema';
import { Kot, KotBillTo, KotStatus } from '../../kots/schemas/kot.schema';
import { LaundryOrder, LaundryStatus } from '../../laundry/schemas/laundry-order.schema';
import { Room } from '../../rooms/schemas/room.schema';
import { Settlement } from '../../stays/schemas/settlement.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { SeedModule } from './seed.module';

// Phase 8, bills in customer stay history. REPORT ONLY: changes nothing.
//
//   npm run migrate:stay-bills
//
// Writes stay-bills-report.csv (guest names: share only with the owner), one row per
// finding, with the difference and a proposed fix. No money record or payment is
// touched until a fix is approved.
const log = new Logger('Migrate');
const csv = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const money = (d: Decimal) => d.toFixed(2);

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const m = <T>(name: string) => app.get<Model<T>>(getModelToken(name));
    const stays = m<Stay>(Stay.name);
    const lines = m<FolioLine>(FolioLine.name);
    const kots = m<Kot>(Kot.name);
    const laundry = m<LaundryOrder>(LaundryOrder.name);
    const settlements = m<Settlement>(Settlement.name);
    const customers = m<Customer>(Customer.name);
    const rooms = m<Room>(Room.name);
    const folio = new FolioService(lines, stays);

    const rows: string[][] = [];
    const add = (kind: string, stay: any, detail: string, difference: Decimal | null, fix: string) =>
      rows.push([kind, stay?._id ? String(stay._id) : '', stay?.billNo ?? '', stay?.guestName ?? '', stay?.checkIn ?? '', detail, difference ? money(difference) : '', fix]);
    const count: Record<string, number> = {};
    const tally = (k: string) => (count[k] = (count[k] ?? 0) + 1);

    const out = await stays.find({ status: StayStatus.CHECKED_OUT }).lean();
    const bills = await folio.stayBills(out.map((s) => s._id as Types.ObjectId));
    const settled = new Map((await settlements.find({ stayId: { $in: out.map((s) => s._id) } }).lean()).map((x) => [String(x.stayId), x]));

    for (const s of out) {
      const b = bills.get(String(s._id))!;
      // 1. The old history total counted "moved to customer credit" as a negative charge.
      if (b.credit.gt(0)) {
        tally('history total understated by credit');
        add('History total was low (credit counted as a charge)', s, `Credit ${money(b.credit)} at check-out`, b.credit, 'None: fixed in the API; the stay total now shows the full bill');
      }
      // 2. The bill now vs what was settled at check-out.
      const st = settled.get(String(s._id));
      if (st && !dec(st.billTotal).eq(b.total)) {
        tally('bill differs from check-out');
        add('Bill differs from the check-out total', s, `Check-out ${money(dec(st.billTotal))}, folio now ${money(b.total)}`, b.total.minus(dec(st.billTotal)), 'Check the folio lines changed after check-out; decide which total is right');
      }
      // 3. Unpaid on the folio after check-out (not on credit).
      if (!b.balance.isZero()) {
        tally('balance left');
        add(b.balance.gt(0) ? 'Unpaid balance after check-out' : 'Overpaid after check-out', s, `Balance ${money(b.balance)}`, b.balance, b.balance.gt(0) ? 'Collect, or move to customer credit' : 'Refund, or keep as credit');
      }
    }

    // 4. Room-service orders saved without a stay (only a table or room label): never on a stay bill.
    const numbers = new Set((await rooms.find({}).select('number').setOptions({ withDeleted: true }).lean()).map((r) => r.number));
    const loose = await kots.find({ stayId: null, status: { $ne: KotStatus.CANCELLED } }).lean();
    for (const k of loose) {
      const label = (k.tableLabel ?? '').trim();
      const num = label.replace(/^(room|rm|r)\s*#?\s*/i, '');
      if (!numbers.has(num)) continue;
      tally('kot without stay');
      const settledNote = k.billTo === KotBillTo.PAY_NOW && k.settledAt ? 'paid at once' : 'not paid';
      add('Room-service order not linked to a stay', null, `KOT #${k.number} "${label}" ${k.businessDate}, ${money(dec(k.total))}, ${k.billTo}, ${settledNote}`, dec(k.total),
        k.settledAt ? 'None: it was paid at once' : 'Link it to the guest who was in that room, then post it to their bill');
    }

    // 5. Room laundry delivered but not on any folio.
    const roomLaundry = await laundry.find({ billTo: 'ROOM', status: LaundryStatus.DELIVERED }).lean();
    const linked = new Set((await lines.find({ laundryOrderId: { $in: roomLaundry.map((o) => o._id) }, deletedAt: null }).select('laundryOrderId').lean()).map((l) => String(l.laundryOrderId)));
    for (const o of roomLaundry) {
      if (linked.has(String(o._id))) continue;
      tally('laundry not billed');
      add('Room laundry delivered but not billed', { _id: o.stayId, guestName: o.guestName }, `${o.number} ${money(dec(o.amount))}`, dec(o.amount), 'Post it to the stay, or collect it');
    }

    // 6. Food lines still on a bill although their KOT was cancelled.
    const cancelled = await kots.find({ status: KotStatus.CANCELLED, billTo: KotBillTo.ROOM }).select('_id number').lean();
    const stale = await lines.find({ kotId: { $in: cancelled.map((k) => k._id) }, deletedAt: null, source: FolioSource.FOOD }).lean();
    for (const l of stale) {
      tally('cancelled kot billed');
      add('Cancelled KOT still on the bill', { _id: l.stayId }, l.head, dec(l.amount), 'Remove the line (a credit note if the stay is closed)');
    }

    // 7. Stored totalSpent vs the bills of the customer's checked-out stays.
    const spent = new Map<string, Decimal>();
    for (const s of out) if (s.customerId) spent.set(String(s.customerId), (spent.get(String(s.customerId)) ?? dec(0)).plus(bills.get(String(s._id))!.total));
    for (const c of await customers.find({}).lean()) {
      const want = spent.get(String(c._id)) ?? dec(0);
      if (dec(c.totalSpent).eq(want)) continue;
      tally('totalSpent differs');
      rows.push(['Customer totalSpent differs', String(c._id), '', c.name, '', `Stored ${money(dec(c.totalSpent))}, from bills ${money(want)}`, money(want.minus(dec(c.totalSpent))), 'None needed: GET /customers/:id now shows it from the bills; the stored value can be reset']);
    }

    writeFileSync('stay-bills-report.csv', [['finding', 'stayId', 'bill no', 'guest', 'check-in', 'detail', 'difference', 'proposed fix'].join(','), ...rows.map((r) => r.map(csv).join(','))].join('\n') + '\n');
    log.log(`Checked-out stays: ${out.length}. Findings: ${JSON.stringify(count)}`);
    log.log(`Listed in stay-bills-report.csv. Nothing was changed.`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
