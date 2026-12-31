import { Global, Injectable, Module } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { Booking, BookingStatus } from '../bookings/schemas/booking.schema';
import { conflict, notFound } from '../common/errors';
import { BusinessDateService } from '../common/services/business-date.service';
import { roomCapacity } from '../config/pricing';
import { BusinessDayStatus, DayBook } from '../daybook/schemas/day-book.schema';
import { EventsService } from '../notifications/events.service';
import { Stay, StayStatus } from '../stays/schemas/stay.schema';
import { Room, RoomStatus } from './schemas/room.schema';

/** Bookings still to arrive: their noted room is shown on the room board (as information only). */
export const HOLDING = [BookingStatus.CONFIRMED, BookingStatus.ARRIVING];

/** Not yet arrived: these expire once their arrival date is before the business date. */
export const EXPIRING = [BookingStatus.CONFIRMED, BookingStatus.ARRIVING];

const notAvailable = (message: string) => conflict('ROOM_NOT_AVAILABLE', message);

export interface HoldRequest {
  roomId: Types.ObjectId | string;
  /** When given, the room must be of this type. */
  roomTypeId?: Types.ObjectId | string | null;
  pax: number;
  arrivalDate: string;
  departureDate: string;
  /** The booking being edited, so it doesn't clash with itself. */
  exceptBookingId?: Types.ObjectId | string | null;
}

/**
 * A booking's room is only a note: it never locks the room, never sets PREBOOKED,
 * and does not stop another booking or a check-in. Staff give the real room at
 * check-in. This service checks a noted room, clears old PREBOOKED statuses,
 * lists free rooms and expires bookings that were never checked in.
 */
@Injectable()
export class RoomHoldsService {
  constructor(
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(Booking.name) private readonly bookings: Model<Booking>,
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(DayBook.name) private readonly days: Model<DayBook>,
    private readonly dates: BusinessDateService,
    private readonly events: EventsService,
  ) {}

  /** The open business day, else the calendar date. */
  async today(session?: ClientSession | null): Promise<string> {
    const open = await this.days.findOne({ status: BusinessDayStatus.OPEN }).select('businessDate').session(session ?? null).lean();
    return open?.businessDate ?? this.dates.today();
  }

  /**
   * Checks a room named on a booking. The room is only a note ("tentatively this
   * room"): it never locks the room, so two bookings may name the same room and dates,
   * and anyone can be checked into it. Checks only the room itself: it exists, suits
   * the booking, is not out of order or under maintenance, and has no guest in house then.
   */
  async assertBookable(req: HoldRequest, session: ClientSession) {
    const room = await this.rooms.findById(req.roomId).session(session);
    if (!room) throw notFound('Room');
    const label = `Room ${room.number}`;
    if (req.roomTypeId && String(room.roomTypeId) !== String(req.roomTypeId)) throw notAvailable(`${label} is not of the chosen room type`);
    if (roomCapacity(room) < req.pax) throw notAvailable(`${label} sleeps at most ${roomCapacity(room)}`);
    if (room.status === RoomStatus.OOO) throw notAvailable(`${label} is out of order`);
    if (room.status === RoomStatus.MAINTENANCE && (!room.maintenanceUntil || room.maintenanceUntil > req.arrivalDate)) {
      throw notAvailable(`${label} is under maintenance${room.maintenanceUntil ? ` until ${room.maintenanceUntil}` : ''}`);
    }
    // A guest in house is a real stay, not a note: the room can be named only from their check-out date.
    const stay = await this.stays
      .findOne({ roomId: room._id, status: StayStatus.IN_HOUSE, checkOut: { $gt: req.arrivalDate } })
      .select('checkOut')
      .session(session)
      .lean();
    if (stay) throw notAvailable(`${label} is occupied until ${stay.checkOut}`);
    return room;
  }

  /**
   * Bookings no longer set a room's status. Any of these rooms still PREBOOKED from
   * before goes back to VACANT. Other statuses are left alone.
   */
  async sync(roomIds: (Types.ObjectId | string | null | undefined)[], session: ClientSession | null, afterCommit?: (fn: () => void) => void) {
    const ids = [...new Set(roomIds.filter(Boolean).map(String))];
    if (!ids.length) return;
    const changed = (await this.rooms.find({ _id: { $in: ids }, status: RoomStatus.PREBOOKED }).select('_id').session(session).lean()).map((r) => String(r._id));
    if (!changed.length) return;
    await this.rooms.updateMany({ _id: { $in: changed }, status: RoomStatus.PREBOOKED }, { $set: { status: RoomStatus.VACANT } }, { session: session ?? undefined });
    const announce = () => changed.forEach((id) => this.events.toHotel('room.status.changed', { roomId: id, status: RoomStatus.VACANT }));
    if (afterCommit) afterCommit(announce);
    else announce();
  }

  /** Resets every room still PREBOOKED to VACANT: run when a business day starts or closes. */
  async syncAll(session: ClientSession | null, afterCommit?: (fn: () => void) => void) {
    const prebooked = await this.rooms.find({ status: RoomStatus.PREBOOKED }).select('_id').session(session).lean();
    await this.sync(prebooked.map((r) => r._id), session, afterCommit);
  }

  /**
   * Marks EXPIRED every CONFIRMED / ARRIVING booking not checked in whose arrival date is
   * before the business date, and turns the older NO_SHOW into EXPIRED. Run when bookings
   * are read or edited and when a day starts or closes, so missed runs catch up.
   * Conditional per booking, so a check-in racing it keeps its booking. Returns the ids.
   */
  async expireBookings(session: ClientSession | null = null, afterCommit?: (fn: () => void) => void): Promise<string[]> {
    const today = await this.today(session);
    const due = await this.bookings
      .find({
        $or: [
          { status: BookingStatus.NO_SHOW },
          { status: { $in: EXPIRING }, arrivalDate: { $lt: today }, 'roomLines.stayId': { $not: { $type: 'objectId' } } },
        ],
      })
      .select('_id status roomId arrivalDate')
      .session(session)
      .lean();
    const expired: string[] = [];
    for (const b of due) {
      const res = await this.bookings.updateOne(
        { _id: b._id, status: b.status },
        { $set: { status: BookingStatus.EXPIRED, expiredOn: b.status === BookingStatus.NO_SHOW ? b.arrivalDate : today } },
        { session: session ?? undefined },
      );
      if (res.modifiedCount && b.status !== BookingStatus.NO_SHOW) expired.push(String(b._id));
    }
    if (expired.length) {
      const announce = () => expired.forEach((id) => this.events.toHotel('booking.updated', { id, status: BookingStatus.EXPIRED }));
      if (afterCommit) afterCommit(announce);
      else announce();
    }
    return expired;
  }

  /** Per room, the next holding booking that hasn't ended yet. */
  async nextHolds() {
    const today = await this.today();
    const rows = await this.bookings
      .find({ roomId: { $ne: null }, status: { $in: HOLDING }, arrivalDate: { $gte: today }, departureDate: { $gt: today } })
      .sort({ arrivalDate: 1 })
      .select('roomId guestName arrivalDate departureDate pax status')
      .lean();
    const next = new Map<string, { id: Types.ObjectId; guestName: string; arrivalDate: string; departureDate: string; pax: number; status: string }>();
    for (const b of rows) {
      const key = String(b.roomId);
      if (!next.has(key)) next.set(key, { id: b._id, guestName: b.guestName, arrivalDate: b.arrivalDate, departureDate: b.departureDate, pax: b.pax, status: b.status });
    }
    return next;
  }

  /** Rooms free for [from, to): no guest in house over those nights. Bookings naming a room do not count. */
  async available(q: { from: string; to: string; roomTypeId?: string; guests?: number }) {
    const rooms = await this.rooms
      .find({ ...(q.roomTypeId ? { roomTypeId: q.roomTypeId } : {}), status: { $ne: RoomStatus.OOO } })
      .sort({ floor: 1, number: 1 })
      .lean();
    const stays = await this.stays.find({ roomId: { $in: rooms.map((r) => r._id) }, status: StayStatus.IN_HOUSE, checkOut: { $gt: q.from } }).select('roomId').lean();
    const busy = new Set(stays.map((s) => String(s.roomId)));
    return rooms
      .filter((r) => !busy.has(String(r._id)))
      .filter((r) => roomCapacity(r) >= (q.guests ?? 1))
      .filter((r) => r.status !== RoomStatus.MAINTENANCE || (r.maintenanceUntil && r.maintenanceUntil <= q.from))
      .map((r) => ({ id: r._id, number: r.number, floor: r.floor, roomTypeId: r.roomTypeId, category: r.category, status: r.status === RoomStatus.PREBOOKED ? RoomStatus.VACANT : r.status, sleeps: roomCapacity(r) }));
  }
}

@Global()
@Module({ providers: [RoomHoldsService], exports: [RoomHoldsService] })
export class RoomHoldsModule {}
