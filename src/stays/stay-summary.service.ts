import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuditAction, AuditLog } from '../audit/schemas/audit-log.schema';
import { notFound } from '../common/errors';
import { BusinessDateService } from '../common/services/business-date.service';
import { dec } from '../common/utils/money';
import { Customer } from '../customers/schemas/customer.schema';
import { DayRegisterEntry, EntrySource } from '../entries/schemas/day-register-entry.schema';
import { FolioService } from '../folio/folio.service';
import { FolioLine, FolioSource } from '../folio/schemas/folio-line.schema';
import { Principal } from '../common/interfaces/principal';
import { KotsService } from '../kots/kots.service';
import { LaundryService } from '../laundry/laundry.service';
import { ServiceRequestsService } from '../service-requests/service-requests.service';
import { Room } from '../rooms/schemas/room.schema';
import { User } from '../users/schemas/user.schema';
import { StayGuest } from './schemas/stay-guest.schema';
import { Stay } from './schemas/stay.schema';
import { primaryGuestId, stayStamps } from './stay-view.service';

/** Changes that moved the price or balance after check-in, as the audit log has them. */
const CHANGE_ACTIONS = [
  AuditAction.GUEST_ADDED,
  AuditAction.GUEST_REMOVED,
  AuditAction.ROOM_SHIFT,
  AuditAction.GUEST_COUNT_CHANGE,
  AuditAction.STAY_EXTENDED,
  AuditAction.STAY_ADJUSTMENT,
];
const PAYMENT_SOURCES = [EntrySource.CHECKIN, EntrySource.STAY_PAYMENT, EntrySource.REFUND, EntrySource.CHECKOUT];
const ADJUSTMENT_LABEL: Record<string, string> = { DISCOUNT: 'Discount', HALF_DAY: 'Half day', COMPLIMENTARY: 'Complimentary' };

const money = (v: unknown) => (v === null || v === undefined ? null : dec(v as any).toFixed(2));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** GET /stays/:id/summary: who is on the stay, what was paid, and what changed the bill. Read only. */
@Injectable()
export class StaySummaryService {
  constructor(
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(StayGuest.name) private readonly stayGuests: Model<StayGuest>,
    @InjectModel(Customer.name) private readonly customers: Model<Customer>,
    @InjectModel(DayRegisterEntry.name) private readonly entries: Model<DayRegisterEntry>,
    @InjectModel(AuditLog.name) private readonly logs: Model<AuditLog>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(FolioLine.name) private readonly folio: Model<FolioLine>,
    private readonly dates: BusinessDateService,
    private readonly folioService: FolioService,
    private readonly kots: KotsService,
    private readonly laundry: LaundryService,
    private readonly requests: ServiceRequestsService,
  ) {}

  async summary(stayId: Types.ObjectId, user: Principal) {
    const stay = await this.stays.findById(stayId).lean();
    if (!stay) throw notFound('Stay');
    const [added, payments, logs] = await Promise.all([
      this.stayGuests.find({ stayId }).sort({ addedAt: 1 }).lean(),
      this.entries.find({ stayId, source: { $in: PAYMENT_SOURCES } }).sort({ createdAt: 1, _id: 1 }).lean(),
      this.logs.find({ stayId, action: { $in: CHANGE_ACTIONS } }).sort({ createdAt: 1, _id: 1 }).lean(),
    ]);
    const customerIds = [stay.customerId, ...added.map((g) => g.customerId)].filter(Boolean);
    const [customers, users] = await Promise.all([
      this.customers.find({ _id: { $in: customerIds } }).select('documentType').setOptions({ withDeleted: true }).lean(),
      this.users.find({ _id: { $in: logs.map((l) => l.userId) } }).select('name').lean(),
    ]);
    const docOf = new Map(customers.map((c) => [String(c._id), c.documentType ?? null]));
    const nameOf = new Map(users.map((u) => [String(u._id), u.name]));
    const localDate = (d: Date | string | undefined) => (d ? this.dates.today(new Date(d)) : null);
    const localTime = (d: Date | string | undefined) => (d ? this.dates.nowTime(new Date(d)) : null);
    const stamps = stayStamps(stay, (d) => this.dates.nowTime(d));

    // No ID numbers or document links here: only the type of document on file.
    const guests = [
      { id: primaryGuestId(stay), name: stay.guestName, phone: stay.phone ?? '', isPrimary: true, documentType: stay.customerId ? (docOf.get(String(stay.customerId)) ?? null) : null, addedAt: stamps.checkInDate, removedAt: null },
      ...added.map((g) => ({
        id: String(g._id),
        name: g.name,
        phone: g.phone ?? '',
        isPrimary: false,
        documentType: g.customerId ? (docOf.get(String(g.customerId)) ?? null) : null,
        addedAt: g.businessDate,
        removedAt: g.removedAt ? (g.removedOn ?? localDate(g.removedAt)) : null,
      })),
    ];

    const paymentRows = payments
      .filter((e) => !dec(e.amount).isZero())
      .map((e) => ({
        id: String(e._id),
        kind: paymentKind(e.source as EntrySource, e.type),
        mode: e.mode,
        dc: e.dc,
        amount: dec(e.amount).toFixed(2),
        businessDate: e.businessDate,
        time: e.time,
        narration: e.narration ?? '',
      }));

    const changes = [];
    for (const log of logs) {
      const d: any = log.details ?? {};
      const effect = d.balanceEffect !== undefined && d.balanceEffect !== null ? money(d.balanceEffect) : await this.legacyEffect(log.action, d, stay);
      const isRate = [AuditAction.GUEST_ADDED, AuditAction.GUEST_REMOVED, AuditAction.ROOM_SHIFT, AuditAction.GUEST_COUNT_CHANGE].includes(log.action);
      changes.push({
        id: String(log._id),
        kind:
          log.action === AuditAction.STAY_ADJUSTMENT
            ? (d.kind ?? 'ADJUSTMENT')
            : log.action === AuditAction.STAY_EXTENDED
              ? (d.to?.nights ?? 0) < (d.from?.nights ?? 0) ? 'EARLY_CHECKOUT' : 'EXTRA_NIGHTS'
              : log.action,
        label: await this.label(log.action, d, added),
        amount: effect ?? '0.00',
        // Only an estimate for changes made before the exact effect was recorded.
        estimated: d.balanceEffect === undefined || d.balanceEffect === null ? effect !== null && log.action !== AuditAction.STAY_ADJUSTMENT : false,
        fromRate: isRate ? money(d.from?.rate) : null,
        toRate: isRate ? money(d.to?.rate) : null,
        businessDate: log.businessDate ?? d.date ?? d.effective ?? localDate((log as any).createdAt),
        time: d.time ?? localTime((log as any).createdAt),
        byName: nameOf.get(String(log.userId)) ?? null,
      });
    }
    // Every order of the stay, from every day, in the same rows as their own lists (GET /kots,
    // GET /laundry/orders, GET /service-requests); and the bill, as the customer history shows it.
    const all = { stayId: String(stay._id), limit: 500 };
    const [food, laundry, requests, bills] = await Promise.all([
      this.kots.list(all as any),
      this.laundry.list(all as any, user),
      this.requests.list(all as any),
      this.folioService.stayBills([stay._id]),
    ]);
    const b = bills.get(String(stay._id))!;
    const bill = Object.fromEntries((['room', 'food', 'services', 'laundry', 'tax', 'discount', 'total'] as const).map((k) => [k, b[k].toFixed(2)]));
    return {
      nights: stay.nights,
      bookedNights: stay.bookedNights ?? null,
      invoiceNo: stay.invoiceNo ?? null,
      checkOutDate: stamps.checkOutDate,
      total: b.total.toFixed(2),
      guests,
      payments: paymentRows,
      changes,
      foodOrders: food.items,
      laundryOrders: laundry.items,
      serviceRequests: requests.items,
      bill,
    };
  }

  private async label(action: AuditAction, d: any, added: { _id: Types.ObjectId; name: string }[]) {
    const guestName = () => d.guestName || added.find((g) => String(g._id) === String(d.guestId))?.name || '';
    switch (action) {
      case AuditAction.GUEST_ADDED:
        return `Guest added: ${guestName() || 'guest'} (${d.from?.guests} → ${d.to?.guests} guests)`;
      case AuditAction.GUEST_REMOVED:
        return `Guest removed: ${guestName() || 'one guest'} (${d.from?.guests} → ${d.to?.guests} guests)`;
      case AuditAction.GUEST_COUNT_CHANGE:
        return `Guests changed: ${d.from?.guests} → ${d.to?.guests}`;
      case AuditAction.ROOM_SHIFT: {
        const numbers = await this.roomNumbers([d.from?.roomId, d.to?.roomId]);
        const fromNo = d.from?.roomNumber ?? numbers.get(String(d.from?.roomId)) ?? '?';
        const toNo = d.to?.roomNumber ?? numbers.get(String(d.to?.roomId)) ?? '?';
        return `Room shift: ${fromNo} → ${toNo}${d.kind && d.kind !== 'SAME' ? ` (${String(d.kind).toLowerCase()})` : ''}`;
      }
      case AuditAction.STAY_EXTENDED: {
        const longer = (d.to?.nights ?? 0) > (d.from?.nights ?? 0);
        return `${longer ? 'Stay extended' : 'Stay shortened'}: ${plural(d.from?.nights, 'night')} → ${plural(d.to?.nights, 'night')} (check-out ${d.to?.checkOut})`;
      }
      default: {
        const section = d.section ? ` (${String(d.section).toLowerCase()})` : '';
        return `${ADJUSTMENT_LABEL[d.kind] ?? 'Adjustment'}${section}${d.reason ? `: ${d.reason}` : ''}`;
      }
    }
  }

  /**
   * Entries from before the exact effect was stored. A checkout adjustment is
   * read from its folio line; a rate change is (new − old rate) × nights left,
   * plus GST at the rate the stay's room line was actually charged (none on stays
   * corrected to GST-as-entered). Null when the log holds too little to tell.
   */
  private async legacyEffect(action: AuditAction, d: any, stay: any): Promise<string | null> {
    if (action === AuditAction.STAY_ADJUSTMENT) {
      const line = d.folioLineId ? await this.folio.findById(d.folioLineId).setOptions({ withDeleted: true }).lean() : null;
      return line ? money(line.amount) : null;
    }
    let base: ReturnType<typeof dec> | null = null;
    if (d.adjustment !== undefined && d.adjustment !== null) base = dec(d.adjustment);
    else if (action === AuditAction.GUEST_COUNT_CHANGE && d.from?.rate && d.to?.rate && typeof d.nightsBefore === 'number') {
      base = dec(d.to.rate).minus(dec(d.from.rate)).times(Math.max(0, stay.nights - d.nightsBefore));
    }
    if (!base) return null;
    // The rate stored on the stay's room line; only lines from before breakups were stored (12% on top) have none.
    const line = await this.folio.findOne({ stayId: stay._id, source: FolioSource.TARIFF }).sort({ createdAt: -1 }).setOptions({ withDeleted: true }).lean();
    const pct = line ? (line.gstPct ?? 12) : 0;
    return money(base.times(dec(100).plus(pct)).dividedBy(100));
  }

  private async roomNumbers(ids: unknown[]) {
    const wanted = ids.filter(Boolean).map(String);
    if (!wanted.length) return new Map<string, string>();
    const rows = await this.rooms.find({ _id: { $in: wanted } }).select('number').setOptions({ withDeleted: true }).lean();
    return new Map(rows.map((r) => [String(r._id), r.number]));
  }
}

function paymentKind(source: EntrySource, type: string) {
  if (source === EntrySource.CHECKIN) return 'ADVANCE';
  if (source === EntrySource.REFUND) return 'REFUND';
  if (source === EntrySource.CHECKOUT) return 'CHECKOUT';
  return /advance/i.test(type) ? 'ADVANCE' : 'PART_PAYMENT';
}
