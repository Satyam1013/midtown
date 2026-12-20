import { FolioService } from '../folio/folio.service';
import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { Paged } from '../common/interceptors/response.interceptor';
import { badRequest, conflict, notFound } from '../common/errors';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { dec, toD128 } from '../common/utils/money';
import { normalizePhone } from '../common/utils/phone';
import { TransactionService } from '../database/transaction.service';
import { DayRegisterEntry } from '../entries/schemas/day-register-entry.schema';
import { FolioLine } from '../folio/schemas/folio-line.schema';
import { RoomType } from '../room-types/schemas/room-type.schema';
import { Room } from '../rooms/schemas/room.schema';
import { StayGuest } from '../stays/schemas/stay-guest.schema';
import { Stay, StayStatus } from '../stays/schemas/stay.schema';
import { Booking, BookingSource, BookingStatus } from '../bookings/schemas/booking.schema';
import { CounterService } from '../database/counter.service';
import { CustomerDocumentsService } from './customer-documents.service';
import { CustomerCreditService } from './customer-credit.service';
import { Settlement } from '../stays/schemas/settlement.schema';
import { settlementRow } from '../stays/settlement-row';
import { CustomerListQueryDto, UpdateCustomerDto } from './dto/customer.dto';
import { CustomerDocument, DocumentType } from './schemas/customer-document.schema';
import { Customer } from './schemas/customer.schema';
import { BusinessDateService } from '../common/services/business-date.service';
import { stayStamps } from '../stays/stay-view.service';
import { CustomerCreditEntry } from './schemas/customer-credit-entry.schema';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A phone counts only with 10 digits; anything shorter is treated as no phone. */
export const customerPhone = (raw?: string | null) => {
  const p = normalizePhone(raw);
  return p.length === 10 ? p : null;
};

/** What the customer owes, as a 2-decimal string; never negative. */
const dueOf = (balance: Types.Decimal128 | null | undefined) => Decimal.max(dec(balance ?? 0), 0).toFixed(2);

@Injectable()
export class CustomersService {
  constructor(
    private readonly dates: BusinessDateService,
    @InjectModel(Customer.name) private readonly customers: Model<Customer>,
    @InjectModel(CustomerDocument.name) private readonly documents: Model<CustomerDocument>,
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(StayGuest.name) private readonly stayGuests: Model<StayGuest>,
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(RoomType.name) private readonly roomTypes: Model<RoomType>,
    @InjectModel(FolioLine.name) private readonly folio: Model<FolioLine>,
    private readonly folioService: FolioService,
    @InjectModel(DayRegisterEntry.name) private readonly entries: Model<DayRegisterEntry>,
    @InjectModel(Booking.name) private readonly bookings: Model<Booking>,
    private readonly docs: CustomerDocumentsService,
    private readonly counters: CounterService,
    private readonly credit: CustomerCreditService,
    @InjectModel(Settlement.name) private readonly settlementModel: Model<Settlement>,
    @InjectModel(CustomerCreditEntry.name) private readonly creditEntries: Model<CustomerCreditEntry>,
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The customer for a new stay or added guest, counting one visit:
   * the given id, else the one with this phone, else a new one.
   * The upsert on the unique phone index means one customer per phone, even
   * with two check-ins at once.
   */
  async forVisit(
    input: { customerId?: string | null; name?: string; phone?: string | null; address?: string | null; gstin?: string | null },
    session: ClientSession,
  ) {
    const now = new Date();
    const name = (input.name ?? '').trim();
    // Only non-empty values are copied: a blank one never erases what the profile has.
    const profile: Record<string, string> = {};
    if (input.address?.trim()) profile.address = input.address.trim();
    if (input.gstin?.trim()) profile.gstin = input.gstin.trim().toUpperCase();
    const visit = { $inc: { visits: 1 }, $set: { lastVisitAt: now, ...profile } };
    let customer;
    if (input.customerId) {
      customer = await this.customers.findOneAndUpdate({ _id: input.customerId }, visit, { new: true, session });
      if (!customer) throw notFound('Customer');
    } else {
      const phone = customerPhone(input.phone);
      if (phone) {
        customer = await this.customers.findOneAndUpdate(
          { phone },
          { ...visit, $setOnInsert: { phone, name, firstVisitAt: now } },
          { new: true, upsert: true, session, setDefaultsOnInsert: true },
        );
      } else {
        [customer] = await this.customers.create([{ name, phone: null, firstVisitAt: now, lastVisitAt: now, visits: 1 }], { session });
      }
    }
    if (!customer.name && name) {
      customer.name = name;
      await customer.save({ session });
    }
    return customer;
  }

  /**
   * The customer for a phone, created if new, without counting a visit.
   * Used by guest sign-in and by bookings. Null when the phone isn't 10 digits.
   */
  async byPhone(rawPhone: string | null | undefined, name = '', session?: ClientSession) {
    const phone = customerPhone(rawPhone);
    if (!phone) return null;
    const upsert = () =>
      this.customers.findOneAndUpdate(
        { phone },
        { $setOnInsert: { phone, name: name.trim(), visits: 0, firstVisitAt: null, lastVisitAt: null } },
        { new: true, upsert: true, session, setDefaultsOnInsert: true },
      );
    let customer;
    try {
      customer = await upsert();
    } catch (err: any) {
      // Two first-time sign-ins at once: the loser of the unique index reads the winner's row.
      if (err?.code !== 11000 || session) throw err;
      customer = await upsert();
    }
    if (!customer!.name && name.trim()) {
      customer!.name = name.trim();
      await customer!.save({ session });
    }
    return customer!;
  }

  /**
   * Makes a customer's history visible to them: bookings and stays with their
   * phone but no customer are linked, and stays with no booking get one.
   */
  async adopt(customerId: Types.ObjectId, phone: string | null) {
    if (phone) {
      await this.bookings.updateMany({ customerId: null, phone }, { $set: { customerId } });
      await this.stays.updateMany({ customerId: null, phone }, { $set: { customerId } });
    }
    const loose = await this.stays.find({ customerId, $or: [{ bookingId: null }, { bookingId: { $exists: false } }] }).lean();
    for (const stay of loose) {
      await this.tx.run(async ({ session }) => {
        const room = await this.rooms.findById(stay.roomId).select('roomTypeId').setOptions({ withDeleted: true }).session(session).lean();
        // Re-checked inside the transaction so a concurrent sign-in can't make two.
        const fresh = await this.stays.findOne({ _id: stay._id, bookingId: null }).session(session).lean();
        if (fresh && room) await this.bookingForStay(fresh, room.roomTypeId, session);
      });
    }
  }

  /** A one-room walk-in booking for a stay that came without one. */
  async bookingForStay(
    stay: { _id: Types.ObjectId; guestName: string; phone: string; checkIn: string; checkOut: string; nights: number; rate: Types.Decimal128; guests?: number; status: string; customerId?: Types.ObjectId | null },
    roomTypeId: Types.ObjectId,
    session: ClientSession,
  ) {
    const seq = await this.counters.next('walkin-booking', session);
    const [booking] = await this.bookings.create(
      [
        {
          source: BookingSource.WalkIn,
          ref: `WI${String(seq).padStart(6, '0')}`,
          guestName: stay.guestName,
          phone: stay.phone ?? '',
          roomTypeId,
          rooms: 1,
          pax: stay.guests ?? 1,
          arrivalDate: stay.checkIn,
          departureDate: stay.checkOut,
          amount: toD128(dec(stay.rate).times(stay.nights)),
          status: stay.status === StayStatus.IN_HOUSE ? BookingStatus.CHECKED_IN : BookingStatus.CHECKED_OUT,
          customerId: stay.customerId ?? null,
        },
      ],
      { session },
    );
    await this.stays.updateOne({ _id: stay._id }, { $set: { bookingId: booking._id } }, { session });
    return booking;
  }

  /** Adds a checked-out stay's charges to its customer's total. */
  async addSpent(customerId: Types.ObjectId | null | undefined, amount: string, session: ClientSession) {
    if (!customerId || dec(amount).isZero()) return;
    await this.customers.updateOne({ _id: customerId }, { $inc: { totalSpent: toD128(amount) } }, { session });
  }

  async lookup(rawPhone: string, user: Principal) {
    const phone = customerPhone(rawPhone);
    if (!phone) throw badRequest('INVALID_PHONE', 'Enter a 10-digit phone number');
    const c = await this.customers.findOne({ phone }).lean();
    if (!c) return { customer: null };
    const [vehicles, documents] = await Promise.all([this.lastVehicles([c._id]), this.docs.list(c._id, user)]);
    return { customer: { ...this.card(c, vehicles), documents } };
  }

  /** The fields check-in needs to pick a customer: shared by search, detail and lookup. */
  private card(
    c: { _id: Types.ObjectId; name: string; phone: string | null; address?: string | null; gstin?: string | null; visits: number; documentCount: number; documentType: DocumentType | null },
    vehicles: Map<string, string | null>,
  ) {
    return {
      id: c._id,
      name: c.name,
      phone: c.phone,
      address: c.address ?? null,
      gstin: c.gstin ?? null,
      lastVehicle: vehicles.get(String(c._id)) ?? null,
      visits: c.visits,
      hasDocument: c.documentCount > 0,
      documentType: c.documentType,
    };
  }

  /** The vehicle of each customer's most recent stay as main guest (null if that stay had none). */
  private async lastVehicles(ids: Types.ObjectId[]) {
    if (!ids.length) return new Map<string, string | null>();
    const rows = await this.stays.aggregate<{ _id: Types.ObjectId; vehicle: string | null }>([
      { $match: { customerId: { $in: ids } } },
      { $sort: { checkIn: -1, createdAt: -1, _id: -1 } },
      { $group: { _id: '$customerId', vehicle: { $first: '$vehicle' } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.vehicle || null]));
  }

  async list(q: CustomerListQueryDto) {
    const limit = q.limit ?? 50;
    const search = (q.q ?? q.search)?.trim();
    // Customers who only signed in to the guest app (no stay yet) are left out of
    // the plain list, unless it is of customers who owe money. A search covers everyone.
    const owing = q.hasCredit === 'true' || q.hasDue === 'true';
    const byDue = q.sort === 'due_desc';
    const filter: Record<string, unknown> = owing
      ? { creditBalance: { $gt: Types.Decimal128.fromString('0') } }
      : search
        ? {}
        : { lastVisitAt: { $ne: null } };
    const and: Record<string, unknown>[] = [];
    if (q.filter === 'repeat') filter.visits = { $gt: 1 };
    if (q.filter === 'nodoc') filter.documentCount = 0;
    if (search) {
      const digits = search.replace(/\D/g, '');
      // Phone matches on its digits: 3 or more, or any when the text is only a number.
      const byPhone = digits.length >= 3 || (digits.length > 0 && /^[\d\s+()-]+$/.test(search));
      and.push({
        $or: [
          { name: { $regex: escapeRegex(search), $options: 'i' } },
          ...(byPhone ? [{ phone: { $regex: escapeRegex(digits) } }] : []),
        ],
      });
    }
    if (q.cursor && byDue) {
      const { d, id } = this.decodeDueCursor(q.cursor);
      and.push({ $or: [{ creditBalance: { $lt: d } }, { creditBalance: d, _id: { $lt: id } }] });
    } else if (q.cursor) {
      const { t, id } = this.decodeCursor(q.cursor);
      // Customers with no visit sort last.
      and.push(
        t
          ? { $or: [{ lastVisitAt: { $lt: t } }, { lastVisitAt: t, _id: { $lt: id } }, { lastVisitAt: null }] }
          : { lastVisitAt: null, _id: { $lt: id } },
      );
    }
    if (and.length) filter.$and = and;
    // dueAmount is the customer's creditBalance, kept in step with the credit ledger in the
    // same transaction as every ledger write, so the list needs no per-customer lookups.
    const sort: Record<string, 1 | -1> = byDue ? { creditBalance: -1, _id: -1 } : { lastVisitAt: -1, _id: -1 };
    const rows = await this.customers.find(filter).sort(sort).limit(limit + 1).lean();
    const page = rows.slice(0, limit);
    const vehicles = await this.lastVehicles(page.map((c) => c._id));
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? byDue
          ? this.encodeDueCursor(last.creditBalance, last._id)
          : this.encodeCursor(last.lastVisitAt ?? null, last._id)
        : null;
    return new Paged(
      page.map((c) => ({
        ...this.card(c, vehicles),
        email: c.email,
        totalSpent: c.totalSpent,
        creditBalance: c.creditBalance ?? Types.Decimal128.fromString('0'),
        dueAmount: dueOf(c.creditBalance),
        lastVisitAt: c.lastVisitAt,
      })),
      { limit, nextCursor },
    );
  }

  async detail(id: Types.ObjectId, user: Principal) {
    const c = await this.customers.findById(id).lean();
    if (!c) throw notFound('Customer');
    const [main, added] = await Promise.all([
      this.stays.find({ customerId: id }).sort({ checkIn: -1 }).lean(),
      this.stayGuests.find({ customerId: id }).select('stayId').lean(),
    ]);
    const addedIds = added.map((g) => String(g.stayId)).filter((s) => !main.some((m) => String(m._id) === s));
    const extra = addedIds.length ? await this.stays.find({ _id: { $in: addedIds } }).lean() : [];
    const stays = [...main, ...extra].sort((a, b) => b.checkIn.localeCompare(a.checkIn));
    const stayIds = stays.map((s) => s._id);

    const settlements = await this.settlementModel.find({ stayId: { $in: stayIds } }).lean();
    const [rooms, money, payments, documents, creditEntries, vehicles] = await Promise.all([
      this.rooms.find({ _id: { $in: stays.map((s) => s.roomId) } }).select('number roomTypeId').setOptions({ withDeleted: true }).lean(),
      // The same bill as GET /stays/:id/summary: every charge on the folio, credit apart.
      this.folioService.stayBills(stayIds),
      this.entries.find({ stayId: { $in: stayIds }, settlementId: null }).sort({ businessDate: -1, time: -1 }).lean(),
      this.docs.list(id, user),
      this.credit.listFor(id),
      this.lastVehicles([id]),
    ]);
    const types = await this.roomTypes.find({ _id: { $in: rooms.map((r) => r.roomTypeId) } }).select('name').lean();
    const roomOf = new Map(rooms.map((r) => [String(r._id), r]));
    const typeOf = new Map(types.map((t) => [String(t._id), t.name]));
    const billOf = (stayId: Types.ObjectId) => money.get(String(stayId))!;
    // What the customer spent: the bills of their own checked-out stays, worked out the same way.
    const spent = stays
      .filter((s) => String(s.customerId) === String(id) && s.status === StayStatus.CHECKED_OUT)
      .reduce((t, s) => t.plus(billOf(s._id).total), dec(0));

    return {
      ...this.card(c, vehicles),
      email: c.email,
      notes: c.notes,
      totalSpent: toD128(spent),
      firstVisitAt: c.firstVisitAt,
      lastVisitAt: c.lastVisitAt,
      createdAt: (c as any).createdAt,
      creditBalance: c.creditBalance ?? Types.Decimal128.fromString('0'),
      dueAmount: dueOf(c.creditBalance),
      creditEntries: creditEntries.map((e) => ({
        id: e._id,
        kind: e.kind,
        amount: e.amount,
        mode: e.mode,
        narration: e.narration,
        businessDate: e.businessDate,
        time: e.time,
        stayId: e.stayId,
        createdAt: (e as any).createdAt,
      })),
      documents,
      stays: stays.map((s) => {
        const room = roomOf.get(String(s.roomId));
        const bill = billOf(s._id);
        return {
          id: s._id,
          role: String(s.customerId) === String(id) ? 'MAIN' : 'ADDED',
          roomNumber: room?.number ?? null,
          roomType: room ? (typeOf.get(String(room.roomTypeId)) ?? null) : null,
          // Stamps as recorded; older stays fall back to the stay's dates and times.
          ...stayStamps(s, (d) => this.dates.nowTime(d)),
          // Billed nights; bookedNights is the original when the stay was shortened (else null).
          nights: s.nights,
          bookedNights: s.bookedNights ?? null,
          invoiceNo: s.invoiceNo ?? null,
          guests: s.guests ?? 1,
          total: toD128(bill.total),
          paid: toD128(bill.paid),
          // Moved to the customer's credit (udhaar) at check-out; not owed on the stay any more.
          credit: toD128(bill.credit),
          balance: toD128(bill.balance),
          bill: Object.fromEntries((['room', 'food', 'services', 'laundry', 'tax', 'discount', 'total'] as const).map((k) => [k, toD128(bill[k])])),
          status: s.status,
        };
      }),
      // One line per check-out, plus advances and part payments during stays.
      payments: [
        ...payments.map((e) => ({
          id: e._id,
          stayId: e.stayId,
          businessDate: e.businessDate,
          time: e.time,
          type: e.type,
          mode: e.mode,
          dc: e.dc,
          amount: e.amount,
          narration: e.narration,
          payments: null as unknown,
          shortfall: null as unknown,
        })),
        ...settlements.map((x) => {
          const row = settlementRow(x, roomOf.get(String(x.roomId))?.number ?? null);
          return { id: row.id, stayId: row.stayId, businessDate: row.businessDate, time: row.time, type: row.type, mode: row.mode, dc: row.dc, amount: row.amount, narration: row.narration, payments: row.payments, shortfall: row.shortfall };
        }),
      ].sort((a, b) => b.businessDate.localeCompare(a.businessDate) || String(b.time ?? '').localeCompare(String(a.time ?? ''))),
    };
  }

  async update(id: Types.ObjectId, dto: UpdateCustomerDto, user: Principal) {
    try {
      return await this.tx.run(async ({ session }) => {
        const c = await this.customers.findById(id).session(session);
        if (!c) throw notFound('Customer');
        const before = { name: c.name, phone: c.phone, email: c.email, address: c.address ?? null, gstin: c.gstin ?? null };
        if (dto.phone !== undefined) {
          const phone = dto.phone === null || dto.phone === '' ? null : customerPhone(dto.phone);
          if (dto.phone && !phone) throw badRequest('INVALID_PHONE', 'Enter a 10-digit phone number');
          if (phone && phone !== c.phone) {
            const other = await this.customers.findOne({ phone, _id: { $ne: id } }).session(session).lean();
            if (other) throw this.phoneTaken(other._id);
          }
          c.phone = phone;
        }
        if (dto.name !== undefined) c.name = dto.name.trim();
        if (dto.email !== undefined) c.email = dto.email || null;
        if (dto.notes !== undefined) c.notes = dto.notes;
        // The profile edit is the one place a blank clears the address or GSTIN.
        if (dto.address !== undefined) c.address = dto.address ?? null;
        if (dto.gstin !== undefined) c.gstin = dto.gstin ?? null;
        await c.save({ session });
        await this.audit.record(
          AuditAction.CUSTOMER_UPDATE,
          null,
          userObjectId(user),
          { customerId: id, before, after: { name: c.name, phone: c.phone, email: c.email, address: c.address ?? null, gstin: c.gstin ?? null } },
          session,
        );
        return c;
      });
    } catch (err: any) {
      if (err?.code === 11000 && String(err.message).includes('one_customer_per_phone')) {
        const other = await this.customers.findOne({ phone: customerPhone(dto.phone) }).lean();
        throw this.phoneTaken(other?._id);
      }
      throw err;
    }
  }

  /** Moves everything of `id` onto `intoId` and removes `id`. */
  merge(id: Types.ObjectId, intoId: string, user: Principal) {
    if (String(id) === intoId) throw badRequest('SAME_CUSTOMER', 'Choose a different customer to merge into');
    return this.tx.run(async ({ session }) => {
      const [from, into] = await Promise.all([
        this.customers.findById(id).session(session),
        this.customers.findById(intoId).session(session),
      ]);
      if (!from || !into) throw notFound('Customer');
      // Labels are unique per customer: a moving document whose label `into` already uses gets a number.
      await this.docs.relabelForMerge(from._id, into._id, session);
      await Promise.all([
        this.stays.updateMany({ customerId: from._id }, { $set: { customerId: into._id } }, { session }),
        this.stayGuests.updateMany({ customerId: from._id }, { $set: { customerId: into._id } }, { session }),
        this.documents.updateMany({ customerId: from._id }, { $set: { customerId: into._id } }, { session }),
        this.creditEntries.updateMany({ customerId: from._id }, { $set: { customerId: into._id } }, { session }),
      ]);
      const earliest = [from.firstVisitAt, into.firstVisitAt].filter(Boolean).sort((a, b) => +a! - +b!)[0] ?? null;
      const latest = [from.lastVisitAt, into.lastVisitAt].filter(Boolean).sort((a, b) => +b! - +a!)[0] ?? null;
      const snapshot = { id: from._id, name: from.name, phone: from.phone, email: from.email, visits: from.visits, totalSpent: from.totalSpent };
      // Soft-delete first: it frees the phone before `into` may take it.
      await this.customers.updateOne({ _id: from._id }, { $set: { deletedAt: new Date() } }, { session });
      Object.assign(into, {
        name: into.name || from.name,
        phone: into.phone ?? from.phone,
        email: into.email ?? from.email,
        address: into.address ?? from.address ?? null,
        gstin: into.gstin ?? from.gstin ?? null,
        notes: [into.notes, from.notes].filter(Boolean).join('\n'),
        visits: into.visits + from.visits,
        totalSpent: toD128(dec(into.totalSpent).plus(dec(from.totalSpent))),
        firstVisitAt: earliest,
        lastVisitAt: latest,
        documentCount: into.documentCount + from.documentCount,
        documentType: into.documentType ?? from.documentType,
        // The credit ledger moved with the customer, so the balance follows it.
        creditBalance: toD128(dec(into.creditBalance ?? 0).plus(dec(from.creditBalance ?? 0))),
      });
      await into.save({ session });
      await this.audit.record(AuditAction.CUSTOMER_MERGE, null, userObjectId(user), { from: snapshot, into: into._id }, session);
      return into;
    });
  }

  private phoneTaken(existingCustomerId: unknown) {
    return conflict('CUSTOMER_PHONE_EXISTS', 'Another customer has this phone number; merge them instead', {
      existingCustomerId: existingCustomerId ? String(existingCustomerId) : null,
    });
  }

  private encodeCursor(t: Date | null, id: Types.ObjectId) {
    return Buffer.from(JSON.stringify({ t: t ? t.toISOString() : null, id: String(id) })).toString('base64url');
  }

  private encodeDueCursor(balance: Types.Decimal128 | null | undefined, id: Types.ObjectId) {
    return Buffer.from(JSON.stringify({ d: dec(balance ?? 0).toFixed(2), id: String(id) })).toString('base64url');
  }

  private decodeDueCursor(cursor: string) {
    try {
      const { d, id } = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (typeof d !== 'string' || !/^-?\d+(\.\d+)?$/.test(d) || !Types.ObjectId.isValid(id)) throw new Error();
      return { d: Types.Decimal128.fromString(d), id: new Types.ObjectId(id) };
    } catch {
      throw badRequest('INVALID_CURSOR', 'The cursor is not valid');
    }
  }

  private decodeCursor(cursor: string) {
    try {
      const { t, id } = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      const date = t === null ? null : new Date(t);
      if ((date && Number.isNaN(+date)) || !Types.ObjectId.isValid(id)) throw new Error();
      return { t: date, id: new Types.ObjectId(id) };
    } catch {
      throw badRequest('INVALID_CURSOR', 'The cursor is not valid');
    }
  }
}
