import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import Decimal from 'decimal.js';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { Booking, BookingSource, BookingStatus } from '../bookings/schemas/booking.schema';
import { Kot, KotBillTo } from '../kots/schemas/kot.schema';
import { RoomHoldsService } from '../rooms/room-holds.service';
import { LaundryOrder } from '../laundry/schemas/laundry-order.schema';
import { Customer } from '../customers/schemas/customer.schema';
import { DebitCredit, PaymentMode } from '../common/enums';
import { badRequest, conflict, notFound } from '../common/errors';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { oidOrNull } from '../common/pipes/parse-object-id.pipe';
import { BusinessDateService } from '../common/services/business-date.service';
import { GstService, StayGstMode } from '../common/services/gst.service';
import { dec, toD128 } from '../common/utils/money';
import { normalizePhone } from '../common/utils/phone';
import { assertFits, nightlyRate, occupancyRate, roomCapacity } from '../config/pricing';
import { DaybookService } from '../daybook/daybook.service';
import { TransactionService } from '../database/transaction.service';
import { assertStampOrder, STAMP_FIELDS } from '../common/stamps';
import { LedgerService } from '../entries/ledger.service';
import { DayRegisterEntry, EntrySource } from '../entries/schemas/day-register-entry.schema';
import { sourceOf } from '../daybook/daybook.service';
import { Settlement } from './schemas/settlement.schema';
import { settlementRow } from './settlement-row';
import { FolioService } from '../folio/folio.service';
import { FolioLine, FolioSource } from '../folio/schemas/folio-line.schema';
import { EventsService } from '../notifications/events.service';
import { Room, RoomStatus } from '../rooms/schemas/room.schema';
import {
  CLOSED_REQUEST_STATUSES,
  ServiceRequest,
  ServiceRequestKey,
  ServiceRequestStatus,
} from '../service-requests/schemas/service-request.schema';
import { AddGuestDto, AdjustmentKind, CheckInDto, CheckoutAdjustmentDto, CheckoutInvoiceDto, CheckOutDto, RemoveGuestDto, ShiftRoomDto, StayPaymentDto, StayPaymentKind, UpdateStayDto } from './dto/stay.dto';
import { RoomShift, ShiftKind } from './schemas/room-shift.schema';
import { StayGuest, StayGuestDocument } from './schemas/stay-guest.schema';
import { CustomersService } from '../customers/customers.service';
import { CustomerCreditService } from '../customers/customer-credit.service';
import { Stay, StayDocument, StayStatus } from './schemas/stay.schema';
import { primaryGuestId, StayViewService, stayStamps } from './stay-view.service';
import { headerOf, invoiceAppTotal, StayBillService } from './stay-bill.service';
import { IssuedBill } from './schemas/issued-bill.schema';
import { CounterService } from '../database/counter.service';

/** Payments through "Edit stay" this soon before check-out count as part of it. */
const SETTLEMENT_WINDOW_MS = 2 * 60_000;

const PAYMENT_TYPE: Record<StayPaymentKind, string> = {
  [StayPaymentKind.ADVANCE]: 'Advance',
  [StayPaymentKind.PART_PAYMENT]: 'Part payment',
  [StayPaymentKind.REFUND]: 'Refund',
};

interface Segment {
  _id?: Types.ObjectId;
  label: string;
  roomId: Types.ObjectId;
  roomNumber: string;
  guests: number;
  rate: Types.Decimal128;
  nights: number;
  folioLineId: Types.ObjectId | null;
  gstPct?: number | null;
}

type StayGstRef = { _id: Types.ObjectId; gst?: StayGstMode | null };


/** Stay invoice numbers: MTH- and at least 6 digits. Its own counter ('invoice' is the manual invoices'). */
export const INVOICE_PREFIX = 'MTH-';
const INVOICE_COUNTER = 'stay-invoice-no';
@Injectable()
export class StaysService {
  constructor(
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(FolioLine.name) private readonly folioLines: Model<FolioLine>,
    @InjectModel(Booking.name) private readonly bookings: Model<Booking>,
    @InjectModel(RoomShift.name) private readonly shifts: Model<RoomShift>,
    @InjectModel(ServiceRequest.name) private readonly requests: Model<ServiceRequest>,
    private readonly tx: TransactionService,
    private readonly ledger: LedgerService,
    private readonly daybook: DaybookService,
    private readonly folio: FolioService,
    private readonly view: StayViewService,
    private readonly audit: AuditService,
    private readonly dates: BusinessDateService,
    private readonly events: EventsService,
    @InjectModel(StayGuest.name) private readonly stayGuests: Model<StayGuest>,
    private readonly customers: CustomersService,
    private readonly gst: GstService,
    private readonly counters: CounterService,
    private readonly bills: StayBillService,
    private readonly creditLedger: CustomerCreditService,
    @InjectModel(Settlement.name) private readonly settlements: Model<Settlement>,
    @InjectModel(IssuedBill.name) private readonly issuedBills: Model<IssuedBill>,
    @InjectModel(DayRegisterEntry.name) private readonly entries: Model<DayRegisterEntry>,
    @InjectModel(Kot.name) private readonly kots: Model<Kot>,
    @InjectModel(Customer.name) private readonly customerModel: Model<Customer>,
    private readonly holds: RoomHoldsService,
    @InjectModel(LaundryOrder.name) private readonly laundryOrders: Model<LaundryOrder>,
  ) {}

  /**
   * DELETE /stays/:id: voids an in-house stay created by mistake, in one transaction.
   *  - money taken for it (advance, part payment, refund) is undone: a line on the
   *    open day is voided with its cash line; one on an earlier day is left as it is
   *    and an opposite line linked to it (reversalOf) is posted on the open day
   *  - a settled bill (paid KOT, service paid at the desk) refuses: 409 STAY_HAS_PAYMENTS
   *  - folio lines, open service requests and unpaid KOTs are voided
   *  - the room goes back to VACANT; the booking's room is freed (a walk-in's own booking is voided)
   *  - the stay is CANCELLED and soft-deleted, so lists and reports drop it; the audit log keeps it
   */
  async voidStay(id: Types.ObjectId, user: Principal, reason?: string) {
    const PAYMENT_SOURCES = [EntrySource.CHECKIN, EntrySource.STAY_PAYMENT, EntrySource.REFUND];
    const done = await this.tx.run(async ({ session, afterCommit }) => {
      const stay = await this.stays.findById(id).session(session);
      if (!stay) throw notFound('Stay');
      if (stay.status !== StayStatus.IN_HOUSE) throw conflict('STAY_CLOSED', 'This stay has checked out; it can no longer be deleted');

      const paidKot = await this.kots.exists({ stayId: id, billTo: KotBillTo.PAY_NOW, settledAt: { $ne: null } }).session(session);
      const lines = await this.entries.find({ stayId: id }).session(session);
      const settled = lines.filter((e) => !PAYMENT_SOURCES.includes(sourceOf(e)) && dec(e.amount).gt(0));
      if (paidKot || settled.length) {
        throw conflict('STAY_HAS_PAYMENTS', 'A bill of this stay has been paid. Check the guest out and refund instead.');
      }

      const openDate = await this.daybook.openDate();
      const room = await this.rooms.findById(stay.roomId).session(session);
      const voided: string[] = [];
      const reversals: { of: string; id: string }[] = [];
      for (const entry of lines) {
        if (entry.businessDate === openDate || dec(entry.amount).isZero()) {
          await this.ledger.softDelete(entry, session);
          voided.push(String(entry._id));
          continue;
        }
        // Earlier (closed) days are never edited: undo the money on the open day instead.
        const businessDate = await this.daybook.requireOpenDay(session);
        const reversal = await this.ledger.post(
          {
            businessDate,
            time: this.dates.nowTime(),
            roomId: entry.roomId,
            stayId: stay._id,
            guestName: entry.guestName,
            phone: entry.phone,
            vehicle: entry.vehicle,
            type: 'Stay voided',
            mode: entry.mode,
            dc: entry.dc === DebitCredit.CREDIT ? DebitCredit.DEBIT : DebitCredit.CREDIT,
            amount: entry.amount.toString(),
            narration: `Reverses ${entry.type} of ${entry.businessDate}: stay deleted${reason ? ` (${reason})` : ''}`,
            source: entry.dc === DebitCredit.CREDIT ? EntrySource.REFUND : EntrySource.STAY_PAYMENT,
            createdByUserId: userObjectId(user),
            dupCheck: false,
          },
          session,
        );
        await this.entries.updateOne({ _id: reversal._id }, { $set: { reversalOf: entry._id } }, { session });
        reversals.push({ of: String(entry._id), id: String(reversal._id) });
      }

      const now = new Date();
      await this.folioLines.updateMany({ stayId: id }, { $set: { deletedAt: now } }, { session });
      await this.requests.updateMany({ stayId: id, status: { $nin: CLOSED_REQUEST_STATUSES } }, { $set: { deletedAt: now } }, { session });
      await this.kots.updateMany({ stayId: id }, { $set: { deletedAt: now } }, { session });
      // Laundry not yet delivered is cancelled; a delivered PAY_NOW order was a paid bill (refused above).
      await this.laundryOrders.updateMany(
        { stayId: id, status: { $nin: ['DELIVERED', 'CANCELLED'] } },
        { $set: { status: 'CANCELLED', cancelledAt: now, liveRequestId: null } },
        { session },
      );

      if (room && room.status === RoomStatus.OCCUPIED) {
        room.status = RoomStatus.VACANT;
        await room.save({ session });
      }
      if (stay.bookingId) {
        const booking = await this.bookings.findById(stay.bookingId).session(session);
        if (booking && booking.source === BookingSource.WalkIn && !booking.roomLines.length && /^WI\d+$/.test(booking.ref ?? '')) {
          booking.set('deletedAt', now); // the walk-in booking made for this stay alone
          await booking.save({ session });
        } else if (booking) {
          for (const line of booking.roomLines) if (String(line.stayId) === String(id)) line.stayId = null;
          const othersIn = await this.stays.exists({ bookingId: booking._id, _id: { $ne: id } }).session(session);
          if (!othersIn && booking.status === BookingStatus.CHECKED_IN) booking.status = BookingStatus.CONFIRMED;
          await booking.save({ session });
        }
      }

      // The visit never happened.
      if (stay.customerId) await this.customerModel.updateOne({ _id: stay.customerId, visits: { $gt: 0 } }, { $inc: { visits: -1 } }, { session });

      stay.status = StayStatus.CANCELLED;
      // Its invoice number, if it had one, stays on the deleted stay as cancelled: never reused.
      if (stay.invoiceNo) {
        stay.invoiceCancelledAt = now;
        stay.invoiceCancelledByUserId = userObjectId(user);
      }
      stay.deletedByUserId = userObjectId(user);
      stay.voidReason = reason?.trim() || null;
      stay.set('deletedAt', now);
      await stay.save({ session });
      // The freed booking may hold this room again today.
      await this.holds.sync([stay.roomId], session, afterCommit);
      await this.audit.record(
        AuditAction.STAY_VOID,
        stay._id,
        userObjectId(user),
        { roomId: String(stay.roomId), roomNumber: room?.number ?? null, guestName: stay.guestName, checkIn: stay.checkIn, reason: stay.voidReason, voidedEntries: voided, reversals, cancelledInvoiceNo: stay.invoiceNo ?? null },
        session,
        openDate,
      );
      afterCommit(() => {
        this.events.toHotel('stay.voided', { stayId: String(id), roomId: String(stay.roomId) });
        if (room) this.events.toHotel('room.status.changed', { roomId: String(room._id), status: room.status });
        for (const r of reversals) this.events.toHotel('entry.created', { id: r.id, businessDate: openDate });
      });
      return true;
    });
    return done;
  }

  async checkIn(dto: CheckInDto, user: Principal) {
    // Nights count from businessDate; an app that sends only the stamp checks in on that date.
    const day = dto.businessDate ?? dto.checkInDate ?? this.dates.today();
    const stamps = {
      checkInDate: dto.checkInDate ?? day,
      checkInTime: dto.checkInTime ?? this.dates.nowTime(),
      checkOutTime: dto.checkOutTime ?? null,
    };
    // Arriving before 08:00 is the previous night's stay (1 AM on the 6th is the night
    // of the 5th). If the business day is still the 5th, nights already count from it.
    const checkIn = day === stamps.checkInDate ? this.dates.firstNight(day, stamps.checkInTime) : day;
    this.dates.assertAllowed(checkIn, user);
    const { checkOut, nights } = this.stayLength(checkIn, dto.checkOut, dto.nights);
    assertStampOrder({ ...stamps, checkOutDate: checkOut });

    const stayId = await this.tx.run(async ({ session, afterCommit }) => {
      // A prebooked guest goes into the booking's room unless the desk picked another.
      const booking = dto.bookingId ? await this.bookings.findById(dto.bookingId).select('roomId roomLines').session(session).lean() : null;
      if (dto.bookingId && !booking) throw notFound('Booking');
      const roomId = dto.roomId ?? (booking?.roomId ? String(booking.roomId) : null);
      if (!roomId) throw badRequest('ROOM_REQUIRED', 'Choose the room to check the guest into');
      dto.roomId = roomId;
      // The status flip is the lock: of two simultaneous check-ins only one can match.
      // A booking naming the room doesn't hold it (PREBOOKED is only left over from before).
      const room = await this.rooms.findOneAndUpdate(
        { _id: roomId, status: { $in: [RoomStatus.VACANT, RoomStatus.PREBOOKED] } },
        { $set: { status: RoomStatus.OCCUPIED } },
        { new: true, session },
      );
      if (!room) {
        const current = await this.rooms.findById(roomId).select('status number').session(session).lean();
        if (!current) throw notFound('Room');
        throw conflict('ROOM_NOT_VACANT', 'This room is not vacant');
      }
      // Any rate the app sent is ignored. A booked room is charged what was booked
      // (later tariff changes don't apply); a walk-in is charged the room's own prices.
      const { guests, rate, lineId } = await this.checkInRate(room, dto, session);
      const customer = await this.customers.forVisit(
        { customerId: dto.customerId, name: dto.guestName, phone: dto.phone, address: dto.guestAddress, gstin: dto.guestGstin },
        session,
      );

      const [stay] = await this.stays.create(
        [
          {
            roomId: room._id,
            guestName: dto.guestName.trim(),
            phone: normalizePhone(dto.phone),
            vehicle: dto.vehicle || null,
            guestAddress: dto.guestAddress ?? null,
            guestGstin: dto.guestGstin ?? null,
            checkIn,
            checkOut,
            nights,
            rate,
            guests,
            bookingId: oidOrNull(dto.bookingId),
            customerId: customer._id,
            gst: this.gst.newStayMode(),
            ...stamps,
          },
        ],
        { session },
      );
      const segment = await this.writeSegmentLine(
        stay,
        { label: `Room ${room.number}`, roomId: room._id, roomNumber: room.number, guests, rate, nights, folioLineId: null },
        session,
      );
      stay.roomCharges = [segment] as any;
      await this.folio.syncGst(stay._id, session);
      // Every stay belongs to a booking; a walk-in gets its own one-room booking.
      if (!stay.bookingId) {
        const booking = await this.customers.bookingForStay(stay, room.roomTypeId, session);
        stay.bookingId = booking._id;
      }
      await stay.save({ session });
      let advance = null;
      if (dto.advance && dec(dto.advance.amount).gt(0)) {
        const businessDate = await this.daybook.requireOpenDay(session);
        advance = await this.ledger.post(
          {
            businessDate,
            time: dto.advance.time,
            roomId: room._id,
            stayId: stay._id,
            guestName: stay.guestName,
            phone: stay.phone,
            vehicle: stay.vehicle,
            type: 'Check-in',
            mode: dto.advance.mode,
            dc: DebitCredit.CREDIT,
            amount: dto.advance.amount,
            narration: dto.advance.narration ?? `Advance at check-in, room ${room.number}`,
            source: EntrySource.CHECKIN,
            createdByUserId: userObjectId(user),
            folio: { head: 'Advance at check-in', source: FolioSource.PAYMENT },
          },
          session,
        );
      }
      if (dto.bookingId) {
        // The booking's noted room stays as it was; the room actually used is stored beside it.
        await this.bookings.updateOne(
          { _id: dto.bookingId },
          { $set: { status: BookingStatus.CHECKED_IN }, $addToSet: { checkedInRoomIds: room._id } },
          { session },
        );
        if (lineId) {
          // Claims the line; a check-in racing for the same line conflicts and is retried with the next one.
          const claimed = await this.bookings.updateOne(
            { _id: dto.bookingId, roomLines: { $elemMatch: { _id: lineId, stayId: null } } },
            { $set: { 'roomLines.$.stayId': stay._id } },
            { session },
          );
          if (!claimed.modifiedCount) throw conflict('BOOKING_LINE_TAKEN', 'That booked room was just checked in; try again');
        }
      }

      afterCommit(() => {
        this.events.toHotel('room.status.changed', { roomId: String(room._id), status: room.status });
        this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id) });
        if (advance) this.events.toHotel('entry.created', { id: String(advance._id), businessDate: advance.businessDate });
      });
      return { stayId: stay._id, customerId: customer._id };
    });
    return { stay: await this.present(stayId.stayId), customer: { id: stayId.customerId } };
  }

  private async checkInRate(room: Room & { _id: Types.ObjectId }, dto: CheckInDto, session: ClientSession) {
    if (dto.bookingId) {
      const booking = await this.bookings.findById(dto.bookingId).session(session).lean();
      if (!booking) throw notFound('Booking');
      // The booking's next free line, preferring one of this room's type.
      const free = (booking.roomLines ?? []).filter((l) => !l.stayId);
      const line = free.find((l) => String(l.roomTypeId) === String(room.roomTypeId)) ?? free[0] ?? null;
      const guests = dto.guests ?? line?.guests ?? 1;
      assertFits(room, guests);
      const lineId = line?._id ?? null;
      if (line && guests === line.guests) return { guests, rate: line.rate, lineId };
      const saved = line?.rateCard ?? booking.rateCard;
      if (saved) {
        const card = { singleRate: dec(saved.singleRate), doubleRate: dec(saved.doubleRate), additionalGuestRate: dec(saved.additionalGuestRate) };
        return { guests, rate: toD128(occupancyRate(card, guests)), lineId };
      }
      return { guests, rate: toD128(nightlyRate(room, guests)), lineId };
    }
    const guests = dto.guests ?? 1;
    return { guests, rate: toD128(nightlyRate(room, guests)), lineId: null };
  }

  /** Edit a stay, with at most one advance, part payment or refund, and an optional guest-count change. */
  async update(id: Types.ObjectId, dto: UpdateStayDto, user: Principal) {
    const openDate = await this.daybook.openDate();
    const effective = dto.businessDate ?? openDate ?? this.dates.today();
    if (dto.guests !== undefined) this.dates.assertAllowed(effective, user);
    const current = await this.stays.findById(id).lean();
    if (!current) throw notFound('Stay');
    if (current.status !== StayStatus.IN_HOUSE) throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');

    const work = () =>
      this.tx.run(async ({ session, afterCommit }) => {
        const stay = await this.stays.findOne({ _id: id, status: StayStatus.IN_HOUSE }).session(session);
        if (!stay) throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');
        const room = await this.rooms.findById(stay.roomId).session(session);
        const segments = await this.segmentsOf(stay, session);

        const stampsBefore = stayStamps(stay.toObject(), (d) => this.dates.nowTime(d));
        if (dto.guestName !== undefined) stay.guestName = dto.guestName.trim();
        if (dto.phone !== undefined) stay.phone = normalizePhone(dto.phone);
        if (dto.vehicle !== undefined) stay.vehicle = dto.vehicle || null;

        if (dto.guests !== undefined && dto.guests !== (stay.guests ?? 1)) {
          const newRate = toD128(nightlyRate(room!, dto.guests));
          const nightsBefore = this.nightsUpTo(stay, effective);
          const before = { guests: stay.guests ?? 1, rate: stay.rate };
          const chargesBefore = await this.chargesTotal(stay._id, session);
          await this.splitTail(stay, segments, nightsBefore, { ...this.last(segments), guests: dto.guests, rate: newRate }, session);
          stay.guests = dto.guests;
          stay.rate = newRate;
          const balanceEffect = toD128((await this.chargesTotal(stay._id, session)).minus(chargesBefore));
          await this.audit.record(
            AuditAction.GUEST_COUNT_CHANGE,
            stay._id,
            userObjectId(user),
            { from: before, to: { guests: dto.guests, rate: newRate }, effective, nightsBefore, nightsLeft: stay.nights - nightsBefore, time: dto.payment?.time ?? this.dates.nowTime(), balanceEffect },
            session,
            openDate,
          );
        }

        const length = this.newLength(stay, dto);
        if (length && (length.checkOut !== stay.checkOut || length.nights !== stay.nights)) {
          const { checkOut, nights } = length;
          const chargesBefore = await this.chargesTotal(stay._id, session);
          const was = { checkOut: stay.checkOut, nights: stay.nights };
          // The first shortening keeps what was booked; never overwritten afterwards.
          if (nights < stay.nights && stay.bookedNights == null) {
            stay.bookedNights = stay.nights;
            stay.bookedCheckOutDate = stay.checkOut;
          }
          await this.resizeSegments(stay, segments, nights, session);
          stay.checkOut = checkOut;
          stay.nights = nights;
          stay.rate = this.last(segments).rate;
          stay.guests = this.last(segments).guests;
          await this.repriceChangeRecords(stay, session);
          const chargesAfter = await this.chargesTotal(stay._id, session);
          // Recorded from now on; extensions made before this weren't logged.
          await this.audit.record(
            AuditAction.STAY_EXTENDED,
            stay._id,
            userObjectId(user),
            {
              from: was,
              to: { checkOut, nights },
              earlyCheckout: nights < was.nights,
              bookedNights: stay.bookedNights ?? null,
              rate: this.last(segments).rate,
              totalBefore: toD128(chargesBefore),
              totalAfter: toD128(chargesAfter),
              time: this.dates.nowTime(),
              balanceEffect: toD128(chargesAfter.minus(chargesBefore)),
            },
            session,
            openDate,
          );
        }
        // Stamps: stored as given (null clears); no nights, money or folio change.
        for (const f of ['checkInDate', 'checkInTime', 'checkOutTime'] as const) {
          if (dto[f] !== undefined) stay[f] = dto[f] ?? null;
        }
        const stampsAfter = stayStamps(stay.toObject(), (d) => this.dates.nowTime(d));
        assertStampOrder(stampsAfter);
        const changed = STAMP_FIELDS.filter((f) => stampsBefore[f] !== stampsAfter[f]);
        if (changed.length) {
          await this.audit.record(
            AuditAction.STAY_STAMPS_UPDATE,
            stay._id,
            userObjectId(user),
            { old: Object.fromEntries(changed.map((f) => [f, stampsBefore[f]])), new: Object.fromEntries(changed.map((f) => [f, stampsAfter[f]])) },
            session,
            openDate,
          );
        }
        stay.roomCharges = segments as any;
        await stay.save({ session });

        // Discounts during the stay: the balance changes at once, by the amount entered.
        for (const adj of dto.adjustments ?? []) await this.applyAdjustment(stay, adj, openDate ?? this.dates.today(), user, session);

        let entry = null;
        if (dto.payment) entry = await this.postPayment(stay, room!.number, dto.payment, user, session);

        afterCommit(() => {
          this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id) });
          this.events.toHotelAndStay('folio.updated', stay._id, { stayId: String(stay._id) });
          if (entry) this.events.toHotel('entry.created', { id: String(entry._id), businessDate: entry.businessDate });
        });
        return { stayId: stay._id, entry };
      });

    const run = !dto.payment
      ? work
      : () =>
          this.ledger.withDuplicateGuard(
            {
              businessDate: openDate ?? '',
              roomId: current.roomId,
              type: PAYMENT_TYPE[dto.payment!.kind],
              amount: dto.payment!.amount,
              guestName: dto.guestName ?? current.guestName,
            },
            work,
          );
    const { stayId, entry } = await run();
    return { stay: await this.present(stayId), entry };
  }

  /**
   * Adds a guest to an in-house stay. The rate for the new total applies from
   * `businessDate` on: the current segment ends there and a new one starts,
   * so the folio changes by (new − old rate) × nights left, plus GST.
   * No cash entry is made.
   */
  async addGuest(id: Types.ObjectId, dto: AddGuestDto, user: Principal) {
    const date = dto.businessDate ?? (await this.daybook.openDate()) ?? this.dates.today();
    const result = await this.tx.run(async ({ session, afterCommit }) => {
      const stay = await this.stays.findOne({ _id: id, status: StayStatus.IN_HOUSE }).session(session);
      if (!stay) {
        if (!(await this.stays.exists({ _id: id }).session(session))) throw notFound('Stay');
        throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');
      }
      const current = stay.guests ?? 1;
      const room = await this.rooms.findById(stay.roomId).session(session);
      const capacity = roomCapacity(room!);
      if (current >= capacity || dto.guests > capacity) {
        throw conflict('GUEST_LIMIT', `Room ${room!.number} sleeps at most ${capacity} guests`);
      }
      if (dto.guests <= current) {
        throw badRequest('INVALID_GUEST_COUNT', `guests is the new total and must be more than ${current}`);
      }
      const stayed = this.dates.daysBetween(stay.checkIn, date);
      if (stayed < 0 || date > stay.checkOut) throw badRequest('INVALID_DATE', 'The date must fall within the stay');
      const nightsLeft = stay.nights - stayed;

      const segments = await this.segmentsOf(stay, session);
      const oldRate = this.last(segments).rate;
      const newRate = toD128(nightlyRate(room!, dto.guests));
      const adjustment = dec(newRate).minus(dec(oldRate)).times(nightsLeft);
      const chargesBefore = await this.chargesTotal(stay._id, session);
      if (nightsLeft > 0) {
        await this.splitTail(stay, segments, stayed, { ...this.last(segments), guests: dto.guests, rate: newRate }, session);
      }
      stay.guests = dto.guests;
      stay.rate = newRate;
      stay.roomCharges = segments as any;
      await stay.save({ session });
      // What the balance actually moved by, GST included.
      const balanceEffect = toD128((await this.chargesTotal(stay._id, session)).minus(chargesBefore));

      // Any guest with a name, phone or picked customer gets a customer, so their ID documents can be attached.
      const customer = dto.customerId || dto.phone?.trim() || dto.name?.trim()
        ? await this.customers.forVisit({ customerId: dto.customerId, name: dto.name, phone: dto.phone }, session)
        : null;
      const [guest] = await this.stayGuests.create(
        [
          {
            stayId: stay._id,
            name: dto.name?.trim() ?? '',
            phone: normalizePhone(dto.phone),
            customerId: customer?._id ?? null,
            addedAt: new Date(),
            businessDate: date,
            guestsAfter: dto.guests,
            fromRate: oldRate,
            toRate: newRate,
            nightsLeft,
            adjustment: toD128(adjustment),
            addedByUserId: userObjectId(user),
          },
        ],
        { session },
      );
      await this.audit.record(
        AuditAction.GUEST_ADDED,
        stay._id,
        userObjectId(user),
        { guestId: guest._id, guestName: guest.name, customerId: customer?._id ?? null, from: { guests: current, rate: oldRate }, to: { guests: dto.guests, rate: newRate }, date, time: dto.time ?? null, nightsLeft, adjustment: toD128(adjustment), balanceEffect },
        session,
      );
      afterCommit(() => {
        this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id) });
        this.events.toHotelAndStay('folio.updated', stay._id, { stayId: String(stay._id) });
      });
      return { stayId: stay._id, guest: { id: guest._id, customerId: customer?._id ?? null }, adjustment };
    });
    return { stay: await this.present(result.stayId), guest: result.guest, adjustment: toD128(result.adjustment) };
  }

  /**
   * POST /stays/:id/guests/remove: one guest leaves before the stay ends. The
   * rate for the smaller count applies from `businessDate` on (same night split
   * as adding a guest); nights already stayed keep their rate. Money already
   * paid is left alone: if it is more than the new total the balance goes
   * negative (a credit). The guest's record, documents and customer stay.
   */
  async removeGuest(id: Types.ObjectId, dto: RemoveGuestDto, user: Principal) {
    const date = dto.businessDate ?? (await this.daybook.openDate()) ?? this.dates.today();
    const result = await this.tx.run(async ({ session, afterCommit }) => {
      const stay = await this.stays.findOne({ _id: id, status: StayStatus.IN_HOUSE }).session(session);
      if (!stay) {
        if (!(await this.stays.exists({ _id: id }).session(session))) throw notFound('Stay');
        throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');
      }
      const current = stay.guests ?? 1;
      if (current <= 1) throw badRequest('LAST_GUEST', 'A stay keeps at least one guest; check the guest out instead');
      if (dto.guests !== current - 1) throw badRequest('INVALID_GUEST_COUNT', `guests is the new total and must be ${current - 1}`);

      let guest: StayGuestDocument | null = null;
      if (dto.guestId) {
        if (dto.guestId === primaryGuestId(stay) || dto.guestId === String(stay._id)) {
          throw badRequest('PRIMARY_GUEST', 'The main guest cannot be removed from the stay');
        }
        guest = await this.stayGuests.findOne({ _id: dto.guestId, stayId: stay._id }).session(session);
        if (!guest) throw notFound('Guest on this stay');
        if (guest.removedAt) throw conflict('GUEST_ALREADY_REMOVED', 'This guest has already left the stay');
      }

      const stayed = this.dates.daysBetween(stay.checkIn, date);
      if (stayed < 0 || date > stay.checkOut) throw badRequest('INVALID_DATE', 'The date must fall within the stay');
      const nightsLeft = Math.max(0, stay.nights - stayed);
      const room = await this.rooms.findById(stay.roomId).session(session);
      const segments = await this.segmentsOf(stay, session);
      const oldRate = this.last(segments).rate;
      const newRate = toD128(nightlyRate(room!, dto.guests));
      if (dto.rate !== undefined && !dec(dto.rate).equals(dec(newRate))) {
        throw badRequest('RATE_MISMATCH', `The rate for ${dto.guests} guest${dto.guests === 1 ? '' : 's'} is ${dec(newRate).toFixed(2)}, not ${dec(dto.rate).toFixed(2)}`);
      }
      const adjustment = dec(newRate).minus(dec(oldRate)).times(nightsLeft);
      const chargesBefore = await this.chargesTotal(stay._id, session);
      if (nightsLeft > 0) {
        await this.splitTail(stay, segments, stayed, { ...this.last(segments), guests: dto.guests, rate: newRate }, session);
      }
      stay.guests = dto.guests;
      stay.rate = newRate;
      stay.roomCharges = segments as any;
      await stay.save({ session });
      // What the balance actually moved by, GST included.
      const balanceEffect = toD128((await this.chargesTotal(stay._id, session)).minus(chargesBefore));

      const removedAt = new Date();
      if (guest) {
        guest.removedAt = removedAt;
        guest.removedByUserId = userObjectId(user);
        guest.removedReason = dto.reason?.trim() || null;
        guest.removedOn = date;
        await guest.save({ session });
      }
      await this.audit.record(
        AuditAction.GUEST_REMOVED,
        stay._id,
        userObjectId(user),
        {
          guestId: guest?._id ?? null,
          guestName: guest?.name ?? null,
          from: { guests: current, rate: oldRate },
          to: { guests: dto.guests, rate: newRate },
          date,
          time: dto.time ?? null,
          nightsLeft,
          adjustment: toD128(adjustment),
          balanceEffect,
          reason: dto.reason ?? null,
        },
        session,
      );
      afterCommit(() => {
        this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id) });
        this.events.toHotelAndStay('folio.updated', stay._id, { stayId: String(stay._id) });
      });
      return { stayId: stay._id, adjustment };
    });
    return { stay: await this.one(result.stayId), adjustment: toD128(result.adjustment) };
  }

  /** Move an in-house guest to another room, answering their ROOM_SHIFT request. */
  async shift(id: Types.ObjectId, dto: ShiftRoomDto, user: Principal) {
    this.dates.assertAllowed(dto.businessDate, user);
    const stayId = await this.tx.run(async ({ session, afterCommit }) => {
      // With a requestId the shift answers the guest's request; without one the manager started it.
      const request = dto.requestId ? await this.requests.findById(dto.requestId).session(session) : null;
      if (dto.requestId) {
        if (!request || request.key !== ServiceRequestKey.ROOM_SHIFT) {
          throw badRequest('INVALID_SHIFT_REQUEST', 'requestId is not a room shift request');
        }
        if (String(request.stayId) !== String(id)) {
          throw badRequest('INVALID_SHIFT_REQUEST', 'That request belongs to another stay');
        }
        if (CLOSED_REQUEST_STATUSES.includes(request.status)) {
          throw conflict('SHIFT_REQUEST_CLOSED', `This request is already ${request.status}`);
        }
      }

      const stay = await this.stays.findOne({ _id: id, status: StayStatus.IN_HOUSE }).session(session);
      if (!stay) {
        if (!(await this.stays.exists({ _id: id }).session(session))) throw notFound('Stay');
        throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');
      }
      // Checked before any write, so a bad date leaves the rooms untouched.
      const nightsBefore = this.nightsUpTo(stay, dto.businessDate);
      const nightsLeft = stay.nights - nightsBefore;

      // Claim the target room: only a free room can be taken, and only once. Bookings don't hold rooms.
      const target = await this.rooms.findOneAndUpdate(
        { _id: dto.toRoomId, status: { $in: [RoomStatus.VACANT, RoomStatus.PREBOOKED] } },
        { $set: { status: RoomStatus.OCCUPIED } },
        { new: true, session },
      );
      if (!target) {
        if (!(await this.rooms.exists({ _id: dto.toRoomId }).session(session))) throw notFound('Room');
        throw conflict('ROOM_NOT_VACANT', 'The new room is not vacant');
      }
      const from = await this.rooms.findByIdAndUpdate(stay.roomId, { $set: { status: RoomStatus.DIRTY } }, { new: true, session });

      const segments = await this.segmentsOf(stay, session);
      const oldRate = this.last(segments).rate;
      const newRate = toD128(nightlyRate(target, dto.guests));
      const diff = dec(newRate).minus(dec(oldRate));
      const adjustment = toD128(diff.times(nightsLeft));
      const kind = diff.gt(0) ? ShiftKind.UPGRADE : diff.lt(0) ? ShiftKind.DOWNGRADE : ShiftKind.SAME;

      const chargesBefore = await this.chargesTotal(stay._id, session);
      await this.splitTail(
        stay,
        segments,
        nightsBefore,
        { label: `Room ${target.number}`, roomId: target._id, roomNumber: target.number, guests: dto.guests, rate: newRate, nights: 0, folioLineId: null },
        session,
      );
      const before = { roomId: stay.roomId, guests: stay.guests ?? 1, rate: stay.rate };
      stay.roomId = target._id;
      stay.guests = dto.guests;
      stay.rate = newRate;
      stay.roomCharges = segments as any;
      await stay.save({ session });
      const balanceEffect = toD128((await this.chargesTotal(stay._id, session)).minus(chargesBefore));

      const [record] = await this.shifts.create(
        [
          {
            stayId: stay._id,
            requestId: request?._id ?? null,
            fromRoomId: before.roomId,
            toRoomId: target._id,
            fromRate: oldRate,
            toRate: newRate,
            kind,
            businessDate: dto.businessDate,
            time: dto.time,
            nightsBefore,
            nightsLeft,
            adjustment,
            reason: dto.reason ?? request?.note ?? '',
            createdByUserId: userObjectId(user),
          },
        ],
        { session },
      );
      if (request) {
        request.status = ServiceRequestStatus.DONE;
        request.handledByUserId = userObjectId(user);
        request.remark = dto.reason ?? `Moved to room ${target.number}`;
        await request.save({ session });
      }
      await this.audit.record(
        AuditAction.ROOM_SHIFT,
        stay._id,
        userObjectId(user),
        { shiftId: record._id, requestId: request?._id ?? null, managerInitiated: !request, from: { ...before, roomNumber: from?.number ?? null }, to: { roomId: target._id, roomNumber: target.number, guests: dto.guests, rate: newRate }, nightsBefore, nightsLeft, adjustment, kind, time: dto.time, balanceEffect },
        session,
      );

      afterCommit(() => {
        this.events.toHotel('room.status.changed', { roomId: String(from?._id), status: RoomStatus.DIRTY });
        this.events.toHotel('room.status.changed', { roomId: String(target._id), status: RoomStatus.OCCUPIED });
        this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id) });
        this.events.toHotelAndStay('folio.updated', stay._id, { stayId: String(stay._id) });
        if (request) {
          this.events.toHotelAndStay('service-request.updated', stay._id, {
            id: String(request._id),
            key: request.key,
            status: request.status,
          });
        }
      });
      return stay._id;
    });
    return this.present(stayId);
  }

  /**
   * Check-out, in one transaction: adjustments to the folio, one ledger row
   * per payment (for mode totals and cash reconciliation), the stay closed,
   * and one Settlement owning those rows, which is what the register shows.
   * Payments taken through PATCH /stays/:id in the two minutes before belong
   * to the check-out too. An Idempotency-Key makes a retry return the first result.
   */
  async checkOut(id: Types.ObjectId, dto: CheckOutDto, user: Principal, idempotencyKey?: string) {
    if (dto.payment && dto.payments) throw badRequest('PAYMENT_CONFLICT', 'Send payment or payments, not both');
    const key = idempotencyKey?.trim() || null;
    const replay = async () => {
      if (!key) return null;
      const done = await this.settlements.findOne({ idempotencyKey: key }).lean();
      if (!done) return null;
      if (String(done.stayId) !== String(id)) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another check-out');
      return this.checkoutResult(id);
    };
    const earlier = await replay();
    if (earlier) return earlier;
    try {
      await this.tx.run((ctx) => this.checkOutTx(id, dto, user, key, ctx));
    } catch (err: any) {
      // A double tap that lost the race: answer with the check-out that won.
      const again = key && (err?.code === 11000 || err?.response?.code === 'STAY_NOT_IN_HOUSE') ? await replay() : null;
      if (again) return again;
      throw err;
    }
    return this.checkoutResult(id);
  }

  private async checkOutTx(
    id: Types.ObjectId,
    dto: CheckOutDto,
    user: Principal,
    idempotencyKey: string | null,
    { session, afterCommit }: { session: ClientSession; afterCommit: (fn: () => void) => void },
  ) {
    const businessDate = await this.daybook.requireOpenDay(session);
    const rows = dto.payments?.length ? dto.payments : dto.payment && dec(dto.payment.amount).gt(0) ? [dto.payment] : [];
    const time = dto.time ?? rows[0]?.time ?? this.dates.nowTime();
    const stay = await this.stays.findOneAndUpdate(
      { _id: id, status: StayStatus.IN_HOUSE },
      { $set: { status: StayStatus.CHECKED_OUT, checkedOutAt: new Date() } },
      { new: true, session },
    );
    if (!stay) {
      if (!(await this.stays.exists({ _id: id }).session(session))) throw notFound('Stay');
      throw conflict('STAY_NOT_IN_HOUSE', 'This stay has already checked out');
    }
    // The final stamps, as staff confirmed them. businessDate (the open day) still decides the day book.
    const before = stayStamps(stay.toObject(), (d) => this.dates.nowTime(d));
    const finalStamps = {
      checkInDate: dto.checkInDate ?? before.checkInDate,
      checkInTime: dto.checkInTime ?? before.checkInTime,
      checkOutDate: dto.checkOutDate ?? this.dates.today(),
      // When the guest actually left; `time` is the register line's time and may be earlier.
      checkOutTime: dto.checkOutTime ?? this.dates.nowTime(),
    };
    // Checked when the app confirms stamps; an older app sending none is never refused for them.
    if (STAMP_FIELDS.some((f) => dto[f] !== undefined)) assertStampOrder(finalStamps);
    Object.assign(stay, finalStamps);
    const room = await this.rooms.findByIdAndUpdate(stay.roomId, { $set: { status: RoomStatus.DIRTY } }, { new: true, session });
    // The booking is CHECKED_OUT once none of its rooms is still in house.
    if (stay.bookingId && !(await this.stays.exists({ bookingId: stay.bookingId, status: StayStatus.IN_HOUSE }).session(session))) {
      await this.bookings.updateOne({ _id: stay.bookingId }, { $set: { status: BookingStatus.CHECKED_OUT } }, { session });
    }
    // A shift can't happen after check-out, so open shift requests lapse.
    await this.requests.updateMany(
      { stayId: stay._id, key: ServiceRequestKey.ROOM_SHIFT, status: { $nin: CLOSED_REQUEST_STATUSES } },
      { $set: { status: ServiceRequestStatus.EXPIRED, remark: 'Guest checked out' } },
      { session },
    );

    // 1. Adjustments change the folio before anything is settled.
    for (const adj of dto.adjustments ?? []) await this.applyAdjustment(stay, adj, businessDate, user, session);
    // GST at the saved rates, in step with the final charges, before anything is settled.
    await this.folio.syncGst(stay._id, session, { closing: true });

    const [charges] = await this.folioLines.aggregate<{ total: Types.Decimal128 }>([
      { $match: { stayId: stay._id, deletedAt: null, source: { $nin: [FolioSource.PAYMENT, FolioSource.REFUND, FolioSource.CREDIT] } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]).session(session);
    const billTotal = dec(charges?.total);
    await this.customers.addSpent(stay.customerId, billTotal.toFixed(2), session);

    // Payments posted just before through "Edit stay" are part of this check-out.
    const attached = await this.entries
      .find({
        stayId: stay._id,
        businessDate,
        source: EntrySource.STAY_PAYMENT,
        settlementId: null,
        createdAt: { $gte: new Date(Date.now() - SETTLEMENT_WINDOW_MS) },
      })
      .session(session)
      .lean();

    // 2. Each payment is its own ledger row, so mode totals and expected cash stay exact.
    const owed = dec((await this.folio.balances([stay._id], session)).get(String(stay._id)));
    const received = rows.reduce((t, r) => t.plus(dec(r.amount)), dec(0));
    const onCredit = dec(dto.creditAmount ?? '0');
    if (onCredit.gt(0)) {
      if (!stay.customerId) throw badRequest('NO_CUSTOMER', 'This stay has no customer to put on credit');
      if (onCredit.gt(owed.minus(received))) {
        throw badRequest('CREDIT_TOO_HIGH', `Only ${Decimal.max(0, owed.minus(received)).toFixed(2)} is left unpaid`);
      }
      // Settles the folio like a payment, and the customer owes it instead. No money moves.
      await this.creditLedger.charge(
        stay.customerId,
        { amount: onCredit.toFixed(2), narration: `Unpaid at check-out, room ${room?.number}`, businessDate, time, stayId: stay._id },
        user,
        session,
      );
      await this.folioLines.create([{ stayId: stay._id, head: 'Moved to customer credit', amount: toD128(onCredit.negated()), source: FolioSource.CREDIT }], { session });
    }
    const posted: Awaited<ReturnType<LedgerService['post']>>[] = [];
    for (const row of rows) {
      posted.push(
        await this.ledger.post(
          {
            businessDate,
            time: row.time ?? time,
            roomId: stay.roomId,
            stayId: stay._id,
            guestName: stay.guestName,
            phone: stay.phone,
            vehicle: stay.vehicle,
            type: 'Check-out',
            mode: row.mode,
            dc: DebitCredit.CREDIT,
            amount: dec(row.amount).toFixed(2),
            narration: row.narration ?? dto.narration ?? '',
            source: EntrySource.CHECKOUT,
            // Rows of one check-out may repeat a mode and amount on purpose.
            dupCheck: false,
            createdByUserId: userObjectId(user),
            folio: { head: `Payment at check-out (${row.mode})`, source: FolioSource.PAYMENT },
          },
          session,
        ),
      );
    }

    // 3. Unpaid balance, and 4. the one settlement that owns the rows.
    const shortfall = Decimal.max(0, owed.minus(received).minus(onCredit));
    const owned = [...attached, ...posted];
    const [settlement] = await this.settlements.create(
      [
        {
          stayId: stay._id,
          roomId: stay.roomId,
          customerId: stay.customerId ?? null,
          businessDate,
          time,
          guestName: stay.guestName,
          phone: stay.phone,
          vehicle: stay.vehicle,
          narration: dto.narration ?? rows.find((r) => r.narration)?.narration ?? attached.find((e) => e.narration)?.narration ?? '',
          billTotal: toD128(billTotal),
          amount: toD128(owned.reduce((t, e) => t.plus(dec(e.amount)), dec(0))),
          payments: owned.map((e) => ({ entryId: e._id, mode: e.mode, amount: e.amount })),
          creditAmount: onCredit.gt(0) ? toD128(onCredit) : null,
          shortfall: shortfall.gt(0) ? toD128(shortfall) : null,
          idempotencyKey,
          createdByUserId: userObjectId(user),
        },
      ],
      { session },
    );
    if (owned.length) {
      await this.entries.updateMany({ _id: { $in: owned.map((e) => e._id) } }, { $set: { settlementId: settlement._id } }, { session });
    }

    // The bill number is given once, here, and never reused: a per-financial-year counter.
    const fy = this.gst.financialYear(businessDate);
    stay.billNo = StayBillService.format(this.gst.settings.billPrefix, fy, await this.counters.next(`bill:${fy}`, session));
    stay.billDate = businessDate;
    const invoice = dto.invoice;
    if (invoice) {
      if (invoice.type === 'NONE' && invoice.generate) throw badRequest('INVOICE_INVALID', 'A check-out with no bill gets no invoice number: send generate false');
      // A number given before check-out (old print buttons) is not reused: it is cancelled for good.
      if (stay.invoiceNo) {
        const old = stay.invoiceNo;
        stay.cancelledInvoiceNos.push({ invoiceNo: old, cancelledAt: new Date(), cancelledByUserId: userObjectId(user), reason: 'Given before check-out; replaced at check-out' });
        stay.invoiceNo = null;
        stay.invoiceNoAt = null;
        stay.invoiceNoSource = null;
        await this.audit.record(AuditAction.INVOICE_NUMBER_CANCELLED, stay._id, userObjectId(user), { invoiceNo: old, reason: 'Given before check-out; replaced at check-out' }, session, businessDate);
      }
      if (invoice.generate) await this.giveInvoiceNo(stay, user, session, businessDate);
    } else if (!stay.invoiceNo) {
      // Older apps (no `invoice`): as before, a number printed earlier is kept, else the next one.
      await this.giveInvoiceNo(stay, user, session, businessDate);
    }
    await stay.save({ session });
    if (invoice) await this.recordIssuedBill(stay, invoice, user, businessDate, session);
    await this.audit.record(
      AuditAction.CHECKOUT,
      stay._id,
      userObjectId(user),
      { settlementId: settlement._id, billTotal: settlement.billTotal, amount: settlement.amount, shortfall: settlement.shortfall, creditAmount: settlement.creditAmount, adjustments: dto.adjustments ?? [], stamps: { old: before, new: finalStamps } },
      session,
      businessDate,
    );
    afterCommit(() => {
      this.events.toHotel('room.status.changed', { roomId: String(stay.roomId), status: room?.status });
      this.events.toHotelAndStay('stay.updated', stay._id, { stayId: String(stay._id), status: stay.status });
      this.events.toHotel('entry.created', { id: String(settlement._id), businessDate });
      this.events.endStay(stay._id);
    });
  }

  /**
   * A discount or complimentary item lowers a section; a half day raises the stay.
   * The amount is taken as entered: no GST is added to or taken out of it.
   */
  private async applyAdjustment(stay: StayDocument, adj: CheckoutAdjustmentDto, businessDate: string, user: Principal, session: ClientSession) {
    const adds = adj.kind === AdjustmentKind.HALF_DAY;
    // A half day is charged on the stay, whatever section the app sent.
    const section = adds ? 'STAY' : adj.section;
    if (!adds) {
      // Never more than what is charged: the section's charges (and earlier adjustments),
      // or for ALL the whole bill, GST included.
      const filter =
        section === 'ALL'
          ? { stayId: stay._id, source: { $nin: [FolioSource.PAYMENT, FolioSource.REFUND, FolioSource.CREDIT] } }
          : {
              stayId: stay._id,
              $or: [
                { source: { STAY: FolioSource.TARIFF, FOOD: FolioSource.FOOD, OTHER: FolioSource.OTHER }[section] },
                { source: FolioSource.ADJUSTMENT, section },
                { source: FolioSource.GST, section },
              ],
            };
      const lines = await this.folioLines.find(filter).session(session).lean();
      const sectionTotal = lines.reduce((t, l) => t.plus(dec(l.amount)), dec(0));
      if (dec(adj.amount).gt(sectionTotal)) {
        const what = section === 'ALL' ? 'bill' : `${section.toLowerCase()} charges`;
        throw badRequest('ADJUSTMENT_TOO_HIGH', `The discount is more than the ${what} (${Decimal.max(sectionTotal, 0).toFixed(2)})`);
      }
    }
    const amount = toD128(adds ? dec(adj.amount) : dec(adj.amount).negated());
    const label = { DISCOUNT: 'Discount', HALF_DAY: 'Half day', COMPLIMENTARY: 'Complimentary' }[adj.kind];
    const detail = adj.reason?.trim() || (section === 'ALL' ? 'whole bill' : section.toLowerCase());
    const [line] = await this.folioLines.create(
      // A whole-bill discount has no section; the bill shows it with the stay.
      [{ stayId: stay._id, source: FolioSource.ADJUSTMENT, section: section === 'ALL' ? null : section, head: `${label}: ${detail}`, amount, gstPct: 0, taxable: amount, cgst: toD128('0'), sgst: toD128('0') }],
      { session },
    );
    await this.audit.record(AuditAction.STAY_ADJUSTMENT, stay._id, userObjectId(user), { folioLineId: line._id, ...adj, balanceEffect: line.amount }, session, businessDate);
  }

  /** The check-out as the app reads it, also used to answer a retried request. */
  /**
   * POST /stays/:id/invoice-number (kept for older apps until they are replaced): no longer
   * gives a number. Numbers are given only at check-out. Returns a checked-out stay's
   * number, else null.
   */
  async invoiceNumber(id: Types.ObjectId) {
    const stay = await this.stays.findById(id).select('status invoiceNo').lean();
    if (!stay) throw notFound('Stay');
    return { invoiceNo: stay.status === StayStatus.CHECKED_OUT ? (stay.invoiceNo ?? null) : null };
  }

  /** The next invoice number, on the stay, inside the check-out transaction. */
  private async giveInvoiceNo(stay: StayDocument, user: Principal, session: ClientSession, businessDate: string) {
    stay.invoiceNo = await this.nextInvoiceNo(session);
    stay.invoiceNoAt = new Date();
    stay.invoiceNoSource = 'CHECKOUT';
    await this.audit.record(AuditAction.INVOICE_NUMBER, stay._id, userObjectId(user), { invoiceNo: stay.invoiceNo, source: 'CHECKOUT' }, session, businessDate);
  }

  /**
   * Saves the bill chosen at check-out with the server's own figures beside it. A record
   * only: settlement, folio, register and credit use the server's figures, never these.
   */
  private async recordIssuedBill(stay: StayDocument, invoice: CheckoutInvoiceDto, user: Principal, businessDate: string, session: ClientSession) {
    const actual = await this.bills.actualInvoice(stay._id, session);
    const sections = invoice.type === 'NONE' ? [] : invoice.sections;
    const issuedTotal = sections.length ? invoiceAppTotal({ sections }) : null;
    const [doc] = await this.issuedBills.create(
      [
        {
          stayId: stay._id,
          invoiceNo: stay.invoiceNo ?? null,
          type: invoice.type,
          documents: invoice.type === 'NONE' ? [] : invoice.documents,
          sections,
          issuedTotal,
          actualSections: actual.sections,
          actualTotal: actual.total,
          difference: issuedTotal === null ? null : Number((issuedTotal - actual.total).toFixed(2)),
          userId: userObjectId(user),
          businessDate,
          issuedAt: new Date(),
          issuedTime: this.dates.nowTime(),
          origin: 'CHECKOUT',
          header: headerOf(actual),
        },
      ],
      { session },
    );
    await this.audit.record(
      AuditAction.BILL_ISSUED,
      stay._id,
      userObjectId(user),
      { issuedBillId: doc._id, invoiceNo: doc.invoiceNo, type: doc.type, documents: doc.documents, issuedTotal, actualTotal: actual.total, difference: doc.difference },
      session,
      businessDate,
    );
  }

  /** MTH-000001, MTH-000002, …: a counter written inside the caller's transaction, so a rollback uses up no number. */
  private async nextInvoiceNo(session: ClientSession) {
    return `${INVOICE_PREFIX}${String(await this.counters.next(INVOICE_COUNTER, session)).padStart(6, '0')}`;
  }

  private async checkoutResult(stayId: Types.ObjectId) {
    const settlement = await this.settlements.findOne({ stayId }).lean();
    const ledgerRows = await this.entries.find({ settlementId: settlement?._id ?? null }).sort({ createdAt: 1 }).lean();
    const bill = await this.folio.summary(stayId);
    const room = settlement ? await this.rooms.findById(settlement.roomId).select('number').setOptions({ withDeleted: true }).lean() : null;
    const stay = await this.present(stayId);
    return {
      stay,
      invoiceNo: (stay as { invoiceNo?: string | null }).invoiceNo ?? null,
      settlement: settlement ? settlementRow(settlement, room?.number ?? null) : null,
      entry: ledgerRows[ledgerRows.length - 1] ?? null,
      entries: ledgerRows,
      shortfall: settlement?.shortfall ?? toD128('0'),
      folioBalance: bill.balance,
      bill: bill.breakdown,
      finalBill: await this.bills.build(stayId),
    };
  }

  async inHouse() {
    const stays = await this.stays.find({ status: StayStatus.IN_HOUSE }).sort({ checkIn: 1 }).lean();
    const rooms = await this.rooms.find({ _id: { $in: stays.map((s) => s.roomId) } }).setOptions({ withDeleted: true }).lean();
    const balances = await this.folio.balances(stays.map((s) => s._id));
    const roomById = new Map(rooms.map((r) => [String(r._id), r]));
    const decorated = await this.view.decorate(stays);
    return decorated.map((stay) => ({
      ...stay,
      balance: balances.get(String(stay._id)) ?? toD128('0'),
      room: roomById.get(String(stay.roomId)) ?? null,
    }));
  }

  /** GET /stays/:id. Voided stays are soft-deleted, so they are 404 here. */
  async one(id: Types.ObjectId) {
    const stay = await this.stays.findById(id).lean();
    if (!stay) throw notFound('Stay');
    const [view] = await this.view.decorate([stay]);
    const balances = await this.folio.balances([stay._id]);
    return { ...view, balance: balances.get(String(stay._id)) ?? toD128('0') };
  }

  private async present(id: Types.ObjectId) {
    const stay = await this.stays.findById(id).lean();
    const [view] = await this.view.decorate([stay!]);
    return view;
  }

  private async postPayment(stay: StayDocument, roomNumber: string, p: StayPaymentDto, user: Principal, session: ClientSession) {
    const type = PAYMENT_TYPE[p.kind];
    const isRefund = p.kind === StayPaymentKind.REFUND;
    // Any businessDate the app sent is ignored.
    const businessDate = await this.daybook.requireOpenDay(session);
    const key = { businessDate, roomId: stay.roomId, type, amount: p.amount, guestName: stay.guestName };
    const duplicate = await this.ledger.findDuplicate(key, session);
    if (duplicate) throw this.ledger.duplicateError(duplicate._id);
    return this.ledger.post(
      {
        businessDate,
        time: p.time,
        roomId: stay.roomId,
        stayId: stay._id,
        guestName: stay.guestName,
        phone: stay.phone,
        vehicle: stay.vehicle,
        type,
        mode: p.mode,
        dc: isRefund ? DebitCredit.DEBIT : DebitCredit.CREDIT,
        amount: p.amount,
        narration: p.narration ?? `${type}, room ${roomNumber}`,
        createdByUserId: userObjectId(user),
        source: isRefund ? EntrySource.REFUND : EntrySource.STAY_PAYMENT,
        folio: { head: type, source: isRefund ? FolioSource.REFUND : FolioSource.PAYMENT },
      },
      session,
    );
  }

  /**
   * Everything charged on the stay (room, food, services, adjustments, GST at the
   * saved rates), payments left out. GST is brought in step with the charges first,
   * so every flow that measures its balance effect also keeps the GST right.
   */
  private async chargesTotal(stayId: Types.ObjectId, session: ClientSession) {
    await this.folio.syncGst(stayId, session);
    const [row] = await this.folioLines
      .aggregate<{ total: Types.Decimal128 }>([
        { $match: { stayId, source: { $nin: [FolioSource.PAYMENT, FolioSource.REFUND, FolioSource.CREDIT] } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ])
      .session(session);
    return dec(row?.total);
  }

  /** The stay's segments; a stay from before segments gets one built from its TARIFF line. */
  private async segmentsOf(stay: StayDocument, session: ClientSession): Promise<Segment[]> {
    if (stay.roomCharges?.length) {
      return stay.roomCharges.map((s: any) => (typeof s.toObject === 'function' ? s.toObject() : { ...s }));
    }
    const room = await this.rooms.findById(stay.roomId).select('number').setOptions({ withDeleted: true }).session(session).lean();
    const line = await this.folioLines.findOne({ stayId: stay._id, source: FolioSource.TARIFF }).session(session).lean();
    return [
      {
        label: `Room ${room?.number ?? ''}`,
        roomId: stay.roomId,
        roomNumber: room?.number ?? '',
        guests: stay.guests ?? 1,
        rate: stay.rate,
        nights: stay.nights,
        folioLineId: line?._id ?? null,
      },
    ];
  }

  private last(segments: Segment[]) {
    return segments[segments.length - 1];
  }

  /** Nights from check-in up to `date`; at least one night must be left after it. */
  private nightsUpTo(stay: StayDocument, date: string) {
    const n = this.dates.daysBetween(stay.checkIn, date);
    if (n < 0) throw badRequest('INVALID_DATE', 'That date is before check-in');
    if (n >= stay.nights) throw badRequest('NO_NIGHTS_LEFT', 'No nights are left on this stay from that date');
    return n;
  }

  /**
   * Ends the current segment after `nightsBefore` nights of the whole stay and
   * starts `next` for the rest. Earlier nights keep their room and rate.
   */
  private async splitTail(stay: StayGstRef, segments: Segment[], nightsBefore: number, next: Segment, session: ClientSession) {
    const tail = this.last(segments);
    const tailStart = segments.slice(0, -1).reduce((n, s) => n + s.nights, 0);
    const kept = nightsBefore - tailStart;
    if (kept < 0) throw badRequest('INVALID_DATE', 'That date is before the current room or rate started');
    const opened: Segment = { ...next, folioLineId: null, nights: tail.nights - kept };
    delete opened._id;
    if (kept === 0) {
      // No night was spent on the current segment: replace it outright.
      if (tail.folioLineId) {
        await this.folioLines.updateOne({ _id: tail.folioLineId }, { $set: { deletedAt: new Date() } }, { session });
      }
      segments.pop();
    } else {
      tail.nights = kept;
      await this.writeSegmentLine(stay, tail, session);
    }
    segments.push(await this.writeSegmentLine(stay, opened, session));
  }

  /**
   * Creates or rewrites the segment's TARIFF folio line: rate × nights, before GST.
   * GST is never added here; it comes from the stay's saved rates (FolioService.syncGst).
   */
  private async writeSegmentLine(stay: StayGstRef, seg: Segment, session: ClientSession): Promise<Segment> {
    const base = toD128(dec(seg.rate).times(seg.nights).toDecimalPlaces(2));
    const nights = `${seg.nights} night${seg.nights === 1 ? '' : 's'}`;
    const line = {
      head: `${seg.label} (${seg.guests} guest${seg.guests === 1 ? '' : 's'}): ${nights}`,
      amount: base,
      gstPct: 0,
      taxable: base,
      cgst: toD128('0'),
      sgst: toD128('0'),
    };
    seg.gstPct = 0;
    if (seg.folioLineId) {
      await this.folioLines.updateOne({ _id: seg.folioLineId }, { $set: line }, { session });
      return seg;
    }
    const [created] = await this.folioLines.create([{ stayId: stay._id, source: FolioSource.TARIFF, ...line }], { session });
    seg.folioLineId = created._id;
    return seg;
  }

  /**
   * The stay's new length from PATCH /stays/:id: `checkOut` (or `checkOutDate`), else
   * `billedNights` alone. Nights = check-out − the stay's arrival date (an arrival before
   * 08:00 already counts from the night before), at least 1. `billedNights` must agree;
   * with `earlyCheckout` it may not be more than the nights now on the stay.
   */
  private newLength(stay: StayDocument, dto: UpdateStayDto): { checkOut: string; nights: number } | null {
    const target = dto.checkOut ?? dto.checkOutDate;
    if (target === undefined && dto.billedNights === undefined) return null;
    let length: { checkOut: string; nights: number };
    if (target !== undefined) {
      if (!this.dates.isRealDate(target)) throw badRequest('INVALID_DATE', 'Check-out must be a real date');
      const span = this.dates.daysBetween(stay.checkIn, target);
      if (span < 0) throw badRequest('INVALID_STAY_DATES', `Check-out cannot be before the arrival date (${stay.checkIn})`);
      if (span === 0 && !dto.earlyCheckout && dto.billedNights === undefined) throw badRequest('INVALID_STAY_DATES', 'Check-out must be after check-in');
      // Leaving on the arrival date still bills one night.
      length = span >= 1 ? { checkOut: target, nights: span } : { checkOut: this.dates.addDays(stay.checkIn, 1), nights: 1 };
      if (dto.billedNights !== undefined && dto.billedNights !== length.nights) {
        throw badRequest(
          'BILLED_NIGHTS_MISMATCH',
          `Arrival ${stay.checkIn} to check-out ${target} is ${length.nights} night${length.nights === 1 ? '' : 's'}, not ${dto.billedNights}`,
        );
      }
    } else {
      length = { checkOut: this.dates.addDays(stay.checkIn, dto.billedNights!), nights: dto.billedNights! };
    }
    if (dto.earlyCheckout && length.nights > stay.nights) {
      throw badRequest('EARLY_CHECKOUT_LONGER', `An early check-out can bill at most the ${stay.nights} night${stay.nights === 1 ? '' : 's'} on the stay, not ${length.nights}`);
    }
    return length;
  }

  /**
   * Sets the stay to `nights` in all. Longer: the last segment grows. Shorter: nights
   * come off the end, so each night left keeps the room and rate it was charged at;
   * segments with no night left (a later room, rate or guest count) lose their charge.
   */
  private async resizeSegments(stay: StayGstRef, segments: Segment[], nights: number, session: ClientSession) {
    const earlier = segments.slice(0, -1).reduce((n, seg) => n + seg.nights, 0);
    if (nights > earlier) {
      const tail = this.last(segments);
      tail.nights = nights - earlier;
      await this.writeSegmentLine(stay, tail, session);
      return;
    }
    let left = nights;
    const kept: Segment[] = [];
    for (const seg of segments) {
      if (left <= 0) {
        if (seg.folioLineId) await this.folioLines.updateOne({ _id: seg.folioLineId }, { $set: { deletedAt: new Date() } }, { session });
        continue;
      }
      const n = Math.min(seg.nights, left);
      if (n !== seg.nights) {
        seg.nights = n;
        await this.writeSegmentLine(stay, seg, session);
      }
      kept.push(seg);
      left -= n;
    }
    segments.splice(0, segments.length, ...kept);
  }

  /** Shifts and added guests show (new − old rate) × the nights they actually affect, after the stay's length changes. */
  private async repriceChangeRecords(stay: StayDocument, session: ClientSession) {
    for (const s of await this.shifts.find({ stayId: stay._id }).session(session)) {
      const left = Math.max(0, stay.nights - s.nightsBefore);
      if (left === s.nightsLeft) continue;
      s.nightsLeft = left;
      s.adjustment = toD128(dec(s.toRate).minus(dec(s.fromRate)).times(left));
      await s.save({ session });
    }
    for (const g of await this.stayGuests.find({ stayId: stay._id }).session(session)) {
      if (!g.businessDate || !g.fromRate || !g.toRate) continue;
      const left = Math.max(0, stay.nights - this.dates.daysBetween(stay.checkIn, g.businessDate));
      if (left === g.nightsLeft) continue;
      g.nightsLeft = left;
      g.adjustment = toD128(dec(g.toRate).minus(dec(g.fromRate)).times(left));
      await g.save({ session });
    }
  }

  /** The dates decide when they make sense; otherwise the night count does. */
  private stayLength(checkIn: string, checkOut?: string, nights?: number) {
    if (checkOut) {
      if (!this.dates.isRealDate(checkOut)) throw badRequest('INVALID_DATE', 'Check-out must be a real date');
      const span = this.dates.daysBetween(checkIn, checkOut);
      if (span >= 1) return { checkOut, nights: span };
      if (!nights) throw badRequest('INVALID_STAY_DATES', 'Check-out must be after check-in');
    }
    const count = nights ?? 1;
    return { checkOut: this.dates.addDays(checkIn, count), nights: count };
  }
}
