import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { writeFileSync } from 'fs';
import { Model } from 'mongoose';
import { Booking, BookingStatus } from '../../bookings/schemas/booking.schema';
import { BUSINESS_DATE } from '../build-schema';
import { DayBook, BusinessDayStatus } from '../../daybook/schemas/day-book.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { SeedModule } from './seed.module';

// Phase 7, bookings.
//
//   npm run migrate:bookings            report only, changes nothing
//   npm run migrate:bookings -- --apply also marks EXPIRED what the server now expires on read
//                                       (past CONFIRMED / ARRIVING not checked in; NO_SHOW → EXPIRED)
//
// Writes booking-report.csv (guest names: share only with the owner) listing bookings
// that need a decision. Nothing is ever deleted.
const log = new Logger('Migrate');
const apply = process.argv.includes('--apply');

const csv = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const realDate = (v: unknown) => typeof v === 'string' && BUSINESS_DATE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const bookings = app.get<Model<Booking>>(getModelToken(Booking.name));
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const days = app.get<Model<DayBook>>(getModelToken(DayBook.name));
    const open = await days.findOne({ status: BusinessDayStatus.OPEN }).select('businessDate').lean();
    const today = open?.businessDate ?? new Intl.DateTimeFormat('en-CA', { timeZone: process.env.HOTEL_TIMEZONE || 'Asia/Kolkata' }).format(new Date());
    log.log(`Business date: ${today}${open ? ' (open day)' : ' (no open day: today in the hotel time zone)'}`);

    const all = await bookings.find({}).setOptions({ withDeleted: true }).lean();
    const live = all.filter((b) => !(b as any).deletedAt);
    const byStatus = live.reduce<Record<string, number>>((m, b) => ((m[b.status] = (m[b.status] ?? 0) + 1), m), {});
    log.log(`Bookings: ${live.length} live, ${all.length - live.length} deleted (soft). By status: ${JSON.stringify(byStatus)}`);
    if (live.length > 200) log.log(`More than 200 live bookings: the old GET /bookings (200 a page by default) left ${live.length - 200} out.`);

    const stayRows = await stays.find({ bookingId: { $ne: null } }).select('bookingId status').lean();
    const staysOf = new Map<string, { status: string }[]>();
    for (const s of stayRows) staysOf.set(String(s.bookingId), [...(staysOf.get(String(s.bookingId)) ?? []), s]);

    const issues: string[][] = [];
    const flag = (b: any, issue: string, decision: string) =>
      issues.push([String(b._id), b.source, b.ref ?? '', b.guestName, b.phone ?? '', b.arrivalDate, b.departureDate, b.status, issue, decision]);
    const seenRef = new Map<string, any>();
    const seenGuest = new Map<string, any>();
    for (const b of live as any[]) {
      if (!realDate(b.arrivalDate) || !realDate(b.departureDate)) flag(b, 'Arrival or departure is not a YYYY-MM-DD date', 'Correct the dates');
      else if (b.departureDate <= b.arrivalDate) flag(b, 'Departure is not after arrival', 'Correct the departure date');
      if (b.ref) {
        const k = `${b.source}|${b.ref}`;
        if (seenRef.has(k)) flag(b, `Same source and reference as ${seenRef.get(k)._id}`, 'Cancel one of them');
        else seenRef.set(k, b);
      }
      if (b.status !== BookingStatus.CANCELLED) {
        const k = `${b.phone || b.guestName}|${b.arrivalDate}|${b.roomId ?? ''}`;
        if (seenGuest.has(k)) flag(b, `Looks like a duplicate of ${seenGuest.get(k)._id} (same guest, arrival and room)`, 'Cancel one if it is a duplicate');
        else seenGuest.set(k, b);
      }
      const own = staysOf.get(String(b._id)) ?? [];
      if (b.status === BookingStatus.CHECKED_IN && !own.length) flag(b, 'CHECKED_IN but no stay was checked in from it', 'Set the right status (CANCELLED or EXPIRED)');
      if (b.status === BookingStatus.CHECKED_IN && own.length && own.every((s) => s.status === StayStatus.CHECKED_OUT)) flag(b, 'CHECKED_IN but every stay has checked out', 'Can be CHECKED_OUT');
      if (own.length && [BookingStatus.CONFIRMED, BookingStatus.ARRIVING, BookingStatus.NO_SHOW, BookingStatus.EXPIRED].includes(b.status)) {
        flag(b, `${b.status} but a stay was checked in from it`, 'Should be CHECKED_IN (arrived guest shown as not arrived)');
      }
      if (b.status === BookingStatus.REQUESTED && b.arrivalDate < today) flag(b, 'Guest-app request never confirmed; arrival has passed', 'Cancel it, or confirm with a new date');
    }

    const due = live.filter((b: any) => b.status === BookingStatus.NO_SHOW || ([BookingStatus.CONFIRMED, BookingStatus.ARRIVING].includes(b.status) && b.arrivalDate < today && !(b.roomLines ?? []).some((l: any) => l.stayId)));
    log.log(`To become EXPIRED: ${due.length} (past CONFIRMED / ARRIVING not checked in, and NO_SHOW).`);
    if (apply) {
      // The same rule as RoomHoldsService.expireBookings; conditional, so a check-in racing it wins.
      let done = 0;
      for (const b of due as any[]) {
        const res = await bookings.updateOne(
          { _id: b._id, status: b.status },
          { $set: { status: BookingStatus.EXPIRED, expiredOn: b.status === BookingStatus.NO_SHOW ? b.arrivalDate : today } },
        );
        done += res.modifiedCount;
      }
      log.log(`Marked EXPIRED now: ${done}. Rooms they held go back to VACANT when the next business day starts.`);
    } else if (due.length) {
      log.log('The server does this itself on the next read of GET /bookings; run with --apply to do it now.');
    }

    writeFileSync(
      'booking-report.csv',
      [['id', 'source', 'ref', 'guest', 'phone', 'arrival', 'departure', 'status', 'issue', 'decision'].join(','), ...issues.map((r) => r.map(csv).join(','))].join('\n') + '\n',
    );
    log.log(`Bookings that need a decision: ${issues.length}, listed in booking-report.csv. Nothing was deleted.`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
