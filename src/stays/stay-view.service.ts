import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BusinessDateService } from '../common/services/business-date.service';
import { Stamps } from '../common/stamps';
import { dec, toD128 } from '../common/utils/money';
import { FolioLine, FolioSource } from '../folio/schemas/folio-line.schema';
import { Room } from '../rooms/schemas/room.schema';
import { RoomShift } from './schemas/room-shift.schema';
import { StayGuest } from './schemas/stay-guest.schema';
import { StayStatus } from './schemas/stay.schema';

/**
 * The four stamps the apps read. Older stays fall back to: check-in date →
 * checkIn, check-in time → when the stay was created, check-out date → the
 * planned checkOut while in house, check-out time → when it checked out. All
 * local hotel time, HH:mm.
 */
export function stayStamps(stay: any, localTime: (d: Date) => string): Stamps {
  const createdAt = stay.createdAt ? new Date(stay.createdAt) : null;
  const outAt = stay.checkedOutAt ? new Date(stay.checkedOutAt) : null;
  return {
    checkInDate: stay.checkInDate ?? stay.checkIn ?? null,
    checkInTime: stay.checkInTime ?? (createdAt ? localTime(createdAt) : null),
    checkOutDate: stay.checkOutDate ?? stay.checkOut ?? null,
    checkOutTime: stay.checkOutTime ?? (outAt ? localTime(outAt) : null),
  };
}

/** The main guest's id in additionalGuests: their customer, else the stay itself. Never removable. */
export const primaryGuestId = (stay: { _id: unknown; customerId?: unknown }) => String(stay.customerId ?? stay._id);

/** A stay's fixed bill GST rates as the apps read them, or null when never saved. */
export const billTaxView = (t: any) =>
  t ? { stay: t.stay, food: t.food, other: t.other, updatedBy: t.updatedBy ?? null, updatedAt: t.updatedAt ?? null } : null;

/**
 * The stay as the apps read it: roomCharges[] with amounts and shifts[] with
 * room numbers. Stays from before segments get one segment derived from the
 * stay itself, so old and new stays look the same.
 */
@Injectable()
export class StayViewService {
  constructor(
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(RoomShift.name) private readonly shifts: Model<RoomShift>,
    @InjectModel(FolioLine.name) private readonly folio: Model<FolioLine>,
    @InjectModel(StayGuest.name) private readonly stayGuests: Model<StayGuest>,
    private readonly dates: BusinessDateService,
  ) {}

  async decorate<T extends Record<string, any>>(stays: T[]) {
    if (!stays.length) return [];
    const ids = stays.map((s) => s._id as Types.ObjectId);
    const [shifts, tariffLines, added] = await Promise.all([
      this.shifts.find({ stayId: { $in: ids } }).sort({ createdAt: 1 }).lean(),
      this.folio.find({ stayId: { $in: ids }, source: FolioSource.TARIFF }).lean(),
      this.stayGuests.find({ stayId: { $in: ids } }).sort({ addedAt: 1 }).lean(),
    ]);
    const roomIds = new Set<string>();
    stays.forEach((s) => roomIds.add(String(s.roomId)));
    shifts.forEach((s) => [s.fromRoomId, s.toRoomId].forEach((r) => roomIds.add(String(r))));
    const rooms = await this.rooms.find({ _id: { $in: [...roomIds] } }).select('number').setOptions({ withDeleted: true }).lean();
    const numberOf = new Map(rooms.map((r) => [String(r._id), r.number]));
    const lineOf = new Map(tariffLines.map((l) => [String(l._id), l]));

    return stays.map((stay) => {
      const number = numberOf.get(String(stay.roomId)) ?? '';
      const segments = stay.roomCharges?.length
        ? stay.roomCharges
        : [
            {
              label: `Room ${number}`,
              roomId: stay.roomId,
              roomNumber: number,
              guests: stay.guests ?? 1,
              rate: stay.rate,
              nights: stay.nights,
              folioLineId: tariffLines.find((l) => String(l.stayId) === String(stay._id))?._id ?? null,
            },
          ];
      return {
        ...stay,
        billTax: billTaxView(stay.billTax),
        guestAddress: stay.guestAddress ?? null,
        guestGstin: stay.guestGstin ?? null,
        // nights is what is billed; bookedNights the original when the stay was shortened.
        bookedNights: stay.bookedNights ?? null,
        // A stay still checked in has no number yet: one is given only at check-out.
        invoiceNo: stay.status === StayStatus.IN_HOUSE ? null : (stay.invoiceNo ?? null),
        bookedCheckOutDate: stay.bookedCheckOutDate ?? null,
        ...stayStamps(stay, (d) => this.dates.nowTime(d)),
        guests: stay.guests ?? 1,
        roomCharges: segments.map((seg: any) => ({
          id: seg._id ?? null,
          label: seg.label,
          roomId: seg.roomId,
          roomNumber: seg.roomNumber,
          guests: seg.guests,
          rate: seg.rate,
          nights: seg.nights,
          // The saved stay rate when there is one; older stays show the rate their line was charged at.
          gstPct: stay.billTax ? stay.billTax.stay : (seg.gstPct ?? (stay.gst ? null : 12)),
          // rate × nights, before GST.
          amount: toD128(dec(seg.rate).times(seg.nights)),
          // What the folio line charges for this segment (before GST on new stays; GST is its own line).
          billed: seg.folioLineId ? (lineOf.get(String(seg.folioLineId))?.amount ?? null) : null,
        })),
        customerId: stay.customerId ?? null,
        // Everyone on the stay, the main guest first, so staff can pick who is leaving.
        additionalGuests: [
          { id: primaryGuestId(stay as any), name: stay.guestName, phone: stay.phone ?? '', customerId: stay.customerId ?? null, isPrimary: true, removedAt: null },
          ...added
            .filter((g) => String(g.stayId) === String(stay._id))
            .map((g) => ({ id: g._id, name: g.name, phone: g.phone, customerId: g.customerId, isPrimary: false, removedAt: g.removedAt ?? null })),
        ],
        guestList: added
          .filter((g) => String(g.stayId) === String(stay._id))
          .map((g) => ({
            id: g._id,
            name: g.name,
            phone: g.phone,
            customerId: g.customerId,
            addedAt: g.addedAt,
            date: g.businessDate,
            guestsAfter: g.guestsAfter,
            fromRate: g.fromRate,
            toRate: g.toRate,
            nightsLeft: g.nightsLeft,
            adjustment: g.adjustment,
            removedAt: g.removedAt ?? null,
          })),
        shifts: shifts
          .filter((s) => String(s.stayId) === String(stay._id))
          .map((s) => ({
            id: s._id,
            fromRoomNumber: numberOf.get(String(s.fromRoomId)) ?? null,
            toRoomNumber: numberOf.get(String(s.toRoomId)) ?? null,
            fromRate: s.fromRate,
            toRate: s.toRate,
            kind: s.kind,
            date: s.businessDate,
            time: s.time,
            nightsBefore: s.nightsBefore,
            adjustment: s.adjustment,
            reason: s.reason,
          })),
      };
    });
  }
}
