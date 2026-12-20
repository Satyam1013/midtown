import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { writeFileSync } from 'fs';
import { Model } from 'mongoose';
import { dec } from '../../common/utils/money';
import { Room } from '../../rooms/schemas/room.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { SeedModule } from './seed.module';

// Phase 5, early check-out.
//
//   npm run migrate:early-checkout
//
// 1. Gives every stay bookedNights / bookedCheckOutDate = null where missing
//    (null = never shortened). Nothing else on a stay changes; safe to run again.
// 2. Reports, never changes, checked-out stays that look overbilled: the guest left
//    (checkOutDate) before the nights billed were over. Written to
//    early-checkout-report.csv (guest names: share only with the owner).
const log = new Logger('Migrate');

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const csv = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const rooms = app.get<Model<Room>>(getModelToken(Room.name));

    const a = await stays.updateMany({ bookedNights: { $exists: false } }, { $set: { bookedNights: null } }).setOptions({ withDeleted: true });
    const b = await stays.updateMany({ bookedCheckOutDate: { $exists: false } }, { $set: { bookedCheckOutDate: null } }).setOptions({ withDeleted: true });
    log.log(`Stays given bookedNights: ${a.modifiedCount}, bookedCheckOutDate: ${b.modifiedCount}`);

    const out = await stays
      .find({ status: StayStatus.CHECKED_OUT, checkOutDate: { $type: 'string' }, $expr: { $lt: ['$checkOutDate', '$checkOut'] } })
      .sort({ checkIn: 1 })
      .lean();
    const numberOf = new Map((await rooms.find({}).select('number').setOptions({ withDeleted: true }).lean()).map((r) => [String(r._id), r.number]));
    const rows = [['bill no', 'room', 'guest', 'phone', 'check-in (night of)', 'booked check-out', 'actual check-out', 'nights billed', 'nights stayed', 'extra nights', 'about (room only, before GST)'].join(',')];
    let count = 0;
    let extra = dec(0);
    for (const s of out) {
      const stayed = Math.max(1, daysBetween(s.checkIn, s.checkOutDate!));
      if (stayed >= s.nights) continue;
      // The last nights on the bill, at the rates they were charged at.
      let left = s.nights - stayed;
      let amount = dec(0);
      const segments = s.roomCharges?.length ? [...s.roomCharges].reverse() : [{ rate: s.rate, nights: s.nights }];
      for (const seg of segments) {
        const n = Math.min(left, seg.nights);
        amount = amount.plus(dec(seg.rate).times(n));
        left -= n;
        if (left <= 0) break;
      }
      count++;
      extra = extra.plus(amount);
      rows.push(
        [s.billNo ?? '', numberOf.get(String(s.roomId)) ?? '', s.guestName, s.phone ?? '', s.checkIn, s.checkOut, s.checkOutDate, s.nights, stayed, s.nights - stayed, amount.toFixed(2)]
          .map(csv)
          .join(','),
      );
    }
    writeFileSync('early-checkout-report.csv', rows.join('\n') + '\n');
    log.log(`Checked-out stays that left before their billed nights were over: ${count}, about ${extra.toFixed(2)} of room charges (before GST).`);
    log.log('Listed in early-checkout-report.csv. Nothing was changed on them.');
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
