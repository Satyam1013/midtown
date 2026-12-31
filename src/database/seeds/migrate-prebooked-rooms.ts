import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Booking, BookingStatus } from '../../bookings/schemas/booking.schema';
import { Room, RoomStatus } from '../../rooms/schemas/room.schema';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { SeedModule } from './seed.module';

// Phase 9: a booking's room is only a note; it never locks the room.
//
//   npm run migrate:prebooked-rooms             report only, changes nothing
//   npm run migrate:prebooked-rooms -- --apply  also:
//     - sets every PREBOOKED room with no guest in house to VACANT
//     - fills checkedInRoomIds on checked-in bookings from their stays
//
// Prints only room numbers, booking ids and counts (no guest names). Nothing is deleted.
const log = new Logger('Migrate');
const apply = process.argv.includes('--apply');

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const rooms = app.get<Model<Room>>(getModelToken(Room.name));
    const bookings = app.get<Model<Booking>>(getModelToken(Booking.name));
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));

    // 1. Rooms left PREBOOKED by earlier bookings.
    const prebooked = await rooms.find({ status: RoomStatus.PREBOOKED }).select('number').lean();
    const inHouse = new Set(
      (await stays.find({ roomId: { $in: prebooked.map((r) => r._id) }, status: StayStatus.IN_HOUSE }).select('roomId').lean()).map((s) => String(s.roomId)),
    );
    const toVacant = prebooked.filter((r) => !inHouse.has(String(r._id)));
    const withGuest = prebooked.filter((r) => inHouse.has(String(r._id)));
    log.log(`PREBOOKED rooms: ${prebooked.length}${prebooked.length ? ` (${prebooked.map((r) => r.number).join(', ')})` : ''}`);
    if (toVacant.length) log.log(`To set VACANT (no guest in house): ${toVacant.map((r) => r.number).join(', ')}`);
    if (withGuest.length) log.warn(`PREBOOKED but a guest is in house, left alone for a manual check: ${withGuest.map((r) => r.number).join(', ')}`);

    // 2. Bookings that name the same room on overlapping dates: allowed now, listed for information.
    const upcoming = await bookings
      .find({ roomId: { $ne: null }, status: { $in: [BookingStatus.CONFIRMED, BookingStatus.ARRIVING] } })
      .select('roomId arrivalDate departureDate')
      .lean();
    let shared = 0;
    for (let i = 0; i < upcoming.length; i++) {
      for (let j = i + 1; j < upcoming.length; j++) {
        const a = upcoming[i];
        const b = upcoming[j];
        if (String(a.roomId) === String(b.roomId) && a.arrivalDate < b.departureDate && b.arrivalDate < a.departureDate) shared++;
      }
    }
    log.log(`Upcoming bookings naming the same room on overlapping dates: ${shared} pair(s). Allowed from phase 9; nothing to fix.`);

    // 3. Checked-in bookings: the room actually used, from their stays.
    const linked = await stays.find({ bookingId: { $ne: null } }).select('bookingId roomId').setOptions({ withDeleted: true }).lean();
    const used = new Map<string, Types.ObjectId[]>();
    for (const s of linked) used.set(String(s.bookingId), [...(used.get(String(s.bookingId)) ?? []), s.roomId as Types.ObjectId]);
    const checkedIn = await bookings.find({ status: BookingStatus.CHECKED_IN }).select('_id roomId checkedInRoomIds').lean();
    const missing = checkedIn.filter((b) => !(b.checkedInRoomIds ?? []).length && used.has(String(b._id)));
    log.log(`Checked-in bookings: ${checkedIn.length}; without checkedInRoomIds that can be filled from their stays: ${missing.length}`);
    log.log(
      'Note: before phase 9, check-in overwrote a one-room booking\'s roomId with the room used. The room first noted on those bookings is not stored anywhere and cannot be restored.',
    );

    if (!apply) {
      log.log('Report only. Run with -- --apply to make the changes above.');
      return;
    }
    if (toVacant.length) {
      const res = await rooms.updateMany({ _id: { $in: toVacant.map((r) => r._id) }, status: RoomStatus.PREBOOKED }, { $set: { status: RoomStatus.VACANT } });
      log.log(`Set VACANT: ${res.modifiedCount} room(s)`);
    }
    let filled = 0;
    for (const b of missing) {
      const res = await bookings.updateOne({ _id: b._id }, { $addToSet: { checkedInRoomIds: { $each: used.get(String(b._id)) ?? [] } } });
      filled += res.modifiedCount;
    }
    log.log(`Filled checkedInRoomIds on ${filled} booking(s)`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
