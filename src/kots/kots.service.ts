import { FolioService } from '../folio/folio.service';
import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { Staff } from '../staff/schemas/staff.schema';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { badRequest, conflict, notFound } from '../common/errors';
import { DebitCredit } from '../common/enums';
import { pageOf } from '../common/dto/common.dto';
import { Paged } from '../common/interceptors/response.interceptor';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { oid, oidOrNull } from '../common/pipes/parse-object-id.pipe';
import { BusinessDateService } from '../common/services/business-date.service';
import { GstService } from '../common/services/gst.service';
import { TaxService } from '../common/services/tax.service';
import { dec, sum, toD128 } from '../common/utils/money';
import { CounterService } from '../database/counter.service';
import { TransactionService, TxContext } from '../database/transaction.service';
import { DaybookService } from '../daybook/daybook.service';
import { LedgerService } from '../entries/ledger.service';
import { DayRegisterEntry, EntrySource } from '../entries/schemas/day-register-entry.schema';
import { FolioLine, FolioSource } from '../folio/schemas/folio-line.schema';
import { MenuItem } from '../menu/schemas/menu-item.schema';
import { EventsService } from '../notifications/events.service';
import { Stay, StayStatus } from '../stays/schemas/stay.schema';
import { withStayLabels } from '../stays/stay-labels';
import { BillPaymentDto, CreateBillDto, KotItemDto, KotQueryDto, SettleBillDto } from './dto/kot.dto';
import { Kot, KotBillTo, KotDocument, KotSource, KotStatus } from './schemas/kot.schema';

const STATUS_ORDER = [KotStatus.PLACED, KotStatus.PREPARING, KotStatus.READY, KotStatus.ON_THE_WAY, KotStatus.SERVED];
const CLOSED = [KotStatus.SERVED, KotStatus.CANCELLED];

/** The short number printed on the ticket, e.g. K-0042. */
export const kotLabel = (n: number) => `K-${String(n).padStart(4, '0')}`;

export interface PlaceKot {
  stayId: Types.ObjectId | null;
  tableLabel?: string | null;
  items: KotItemDto[];
  waiterId?: string | null;
  billTo: KotBillTo;
  source: KotSource;
  note?: string;
}

// Front desk KOTs and guest orders are the same thing, created here.
@Injectable()
export class KotsService {
  constructor(
    @InjectModel(Kot.name) private readonly kots: Model<Kot>,
    @InjectModel(MenuItem.name) private readonly menu: Model<MenuItem>,
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(FolioLine.name) private readonly folio: Model<FolioLine>,
    private readonly tx: TransactionService,
    private readonly counters: CounterService,
    private readonly tax: TaxService,
    private readonly ledger: LedgerService,
    private readonly daybook: DaybookService,
    private readonly dates: BusinessDateService,
    private readonly events: EventsService,
    private readonly gst: GstService,
    private readonly folioService: FolioService,
    private readonly audit: AuditService,
    @InjectModel(Staff.name) private readonly staffModel: Model<Staff>,
    @InjectModel(DayRegisterEntry.name) private readonly entries: Model<DayRegisterEntry>,
  ) {}

  private readonly logger = new Logger(KotsService.name);

  /**
   * Newest first. One business day: `date`, else the open day (else today); an
   * ADMIN asking for one stay's KOTs gets every day. Non-admins are held to the
   * open day by @OpenDayOnly before this runs.
   */
  async list(q: KotQueryDto) {
    const { page, limit, skip } = pageOf(q);
    const filter: Record<string, unknown> = {};
    if (q.status) filter.status = q.status;
    const day = q.date ?? (await this.daybook.openDate()) ?? this.dates.today();
    if (q.stayId) {
      filter.stayId = new Types.ObjectId(q.stayId);
      // Every day's KOTs of the stay (checkout bill, stay history); one day only if asked
      // for a stay no longer in house.
      const open = await this.stays.exists({ _id: filter.stayId, status: StayStatus.IN_HOUSE });
      if (q.date && !open) filter.businessDate = q.date;
    } else {
      // The day's KOTs, plus earlier ones of stays still in house (their checkout bill
      // needs them). Each row carries businessDate, so the app can count one day.
      const inHouse = await this.stays.find({ status: StayStatus.IN_HOUSE }).select('_id').lean();
      filter.$or = [{ businessDate: day }, { stayId: { $in: inHouse.map((s) => s._id) }, businessDate: { $lt: day } }];
    }
    const [items, total] = await Promise.all([
      this.kots.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      this.kots.countDocuments(filter),
    ]);
    const waiters = await this.staffModel.find({ _id: { $in: items.map((k) => k.waiterId).filter(Boolean) } }).select('name').lean();
    const waiterName = new Map(waiters.map((w) => [String(w._id), w.name]));
    const rows = (await withStayLabels(this.stays, items)).map((k) => ({
      ...k,
      items: k.items.map((it) => ({ menuItemId: it.menuItemId ?? null, name: it.name, qty: it.qty, price: it.price, category: it.category ?? '', note: it.note ?? '' })),
      displayNumber: kotLabel(k.number),
      waiterName: k.waiterId ? (waiterName.get(String(k.waiterId)) ?? null) : null,
      // What was actually taken (reprints use settlement.amount, not total).
      settlement: k.settlement ?? null,
      amountReceived: k.settlement ? k.settlement.amount : null,
    }));
    return new Paged(rows, { page, limit, total });
  }

  listForStay(stayId: Types.ObjectId) {
    return this.kots.find({ stayId }).sort({ createdAt: -1 }).lean();
  }

  async place(input: PlaceKot) {
    this.checkPlace(input);
    return this.tx.run((tx) => this.placeTx(input, tx));
  }

  private checkPlace(input: PlaceKot) {
    if (input.billTo === KotBillTo.ROOM && !input.stayId) {
      throw badRequest('STAY_REQUIRED', 'A room charge needs a stay');
    }
    if (!input.stayId && !input.tableLabel) throw badRequest('TABLE_REQUIRED', 'A KOT needs a stay or a table');
  }

  private async placeTx(input: PlaceKot & { requestId?: string }, { session, afterCommit }: TxContext) {
    if (input.waiterId) {
      const waiter = await this.staffModel.exists({ _id: oid(input.waiterId) }).session(session);
      if (!waiter) throw notFound('Waiter');
    }
    if (input.stayId) {
      const stay = await this.stays
        .findOne({ _id: input.stayId, status: StayStatus.IN_HOUSE })
        .select('_id')
        .session(session)
        .lean();
      if (!stay) throw conflict('STAY_NOT_IN_HOUSE', 'That stay is not in house');
    }

    const lines = await this.priceItems(input.items, session);
    // Restaurant food carries no GST: the KOT total is Σ qty × price, and exactly that
    // is charged to the room or taken at the table. Older KOTs keep what they stored.
    const subtotal = sum(lines.map((l) => dec(l.price).times(l.qty))).toDecimalPlaces(2);
    const bill = { taxable: subtotal, cgst: dec(0), sgst: dec(0), total: subtotal };
    const number = await this.counters.next('kot', session);
    const businessDate = (await this.daybook.openDate()) ?? this.dates.today();
    const [kot] = await this.kots.create(
      [
        {
          number,
          businessDate,
          stayId: input.stayId,
          tableLabel: input.tableLabel || null,
          items: lines,
          taxable: toD128(bill.taxable),
          cgst: toD128(bill.cgst),
          sgst: toD128(bill.sgst),
          total: toD128(bill.total),
          waiterId: oidOrNull(input.waiterId),
          billTo: input.billTo,
          source: input.source,
          note: input.note ?? '',
          requestId: input.requestId ?? null,
        },
      ],
      { session },
    );

    if (input.billTo === KotBillTo.ROOM) {
      await this.folio.create(
        [
          {
            stayId: input.stayId,
            head: `Food: KOT #${number}`,
            amount: kot.total,
            source: FolioSource.FOOD,
            kotId: kot._id,
            gstPct: 0,
            taxable: kot.taxable,
            cgst: kot.cgst,
            sgst: kot.sgst,
          },
        ],
        { session },
      );
      await this.folioService.syncGst(input.stayId!, session);
    }

    afterCommit(() => {
      const payload = { id: String(kot._id), number: kot.number, status: kot.status };
      if (kot.stayId) {
        this.events.toHotelAndStay('kot.created', kot.stayId, payload);
        if (kot.billTo === KotBillTo.ROOM) {
          this.events.toHotelAndStay('folio.updated', kot.stayId, { stayId: String(kot.stayId) });
        }
      } else {
        this.events.toHotel('kot.created', payload);
      }
    });
    return { kot };
  }

  /**
   * Forward only (PLACED → PREPARING → READY → ON_THE_WAY → SERVED, steps may be
   * skipped), or CANCELLED from anything not yet served. SERVED and CANCELLED are
   * final: 409 KOT_CLOSED. Cancelling a ROOM KOT removes its folio charge; a paid
   * PAY_NOW KOT can't be cancelled (409 KOT_SETTLED: refund it instead).
   */
  async setStatus(id: Types.ObjectId, status: KotStatus, user: Principal) {
    const kot = await this.tx.run(async ({ session }) => {
      const k = await this.kots.findById(id).session(session);
      if (!k) throw notFound('KOT');
      const from = k.status;
      if (CLOSED.includes(from)) throw conflict('KOT_CLOSED', `This KOT is ${from.toLowerCase()} and can no longer change`);
      if (status !== KotStatus.CANCELLED && STATUS_ORDER.indexOf(status) <= STATUS_ORDER.indexOf(from)) {
        throw conflict('INVALID_KOT_STATUS', `A ${from} KOT can't move to ${status}`);
      }
      let folioRemoved: unknown = null;
      if (status === KotStatus.CANCELLED) {
        if (k.billTo === KotBillTo.PAY_NOW && k.settledAt) {
          throw conflict('KOT_SETTLED', 'This KOT has been paid; refund it instead of cancelling');
        }
        if (k.billTo === KotBillTo.ROOM && k.stayId) {
          const stay = await this.stays.findById(k.stayId).select('status').session(session).lean();
          if (stay && stay.status !== StayStatus.IN_HOUSE) {
            throw conflict('KOT_BILLED', 'The guest has checked out; this charge is on a closed bill');
          }
          const line = await this.folio.findOneAndUpdate({ kotId: k._id }, { $set: { deletedAt: new Date() } }, { session });
          folioRemoved = line?.amount ?? null;
          await this.folioService.syncGst(k.stayId, session);
        }
      }
      k.status = status;
      await k.save({ session });
      await this.audit.record(
        AuditAction.KOT_STATUS,
        k.stayId ?? null,
        userObjectId(user),
        { kotId: String(k._id), number: k.number, from, to: status, billTo: k.billTo, total: k.total, folioRemoved },
        session,
        k.businessDate ?? null,
      );
      return k;
    });
    const payload = { id: String(kot._id), number: kot.number, status: kot.status };
    if (kot.stayId) this.events.toHotelAndStay('kot.updated', kot.stayId, payload);
    else this.events.toHotel('kot.updated', payload);
    return kot;
  }

  /**
   * Settles PAY_NOW KOTs: one register line for the whole bill. The menu total comes
   * from the KOTs; `amount`, when sent, is what was actually taken, and the
   * difference is kept on each KOT as a discount or an extra charge.
   */
  async settle(dto: SettleBillDto, user: Principal) {
    return this.tx.run(async (tx) => {
      const ids = dto.kotIds.map(oid);
      const kots = await this.kots.find({ _id: { $in: ids } }).session(tx.session);
      if (kots.length !== new Set(dto.kotIds).size) throw notFound('KOT');
      return this.settleTx(kots, dto, user, tx);
    });
  }

  /**
   * POST /bills: a pay-now order placed and settled in one transaction, so a failure
   * leaves nothing half saved. `requestId` makes it safe to retry: the same id again
   * returns the first bill (replayed: true) and posts nothing.
   */
  async createBill(dto: CreateBillDto, user: Principal) {
    const requestId = dto.requestId;
    if (!requestId) throw badRequest('REQUEST_ID_REQUIRED', 'Send a unique requestId (or an Idempotency-Key header) with the bill');
    if (!/^[\w-]{8,100}$/.test(requestId)) throw badRequest('INVALID_REQUEST_ID', 'requestId must be 8–100 letters, digits, - or _');
    const earlier = await this.replay(requestId);
    if (earlier) return earlier;
    const input = {
      stayId: oidOrNull(dto.stayId),
      tableLabel: dto.tableLabel,
      items: dto.items,
      waiterId: dto.waiterId,
      billTo: KotBillTo.PAY_NOW,
      source: KotSource.FRONT_DESK,
      note: dto.note,
      requestId,
    };
    this.checkPlace(input);
    try {
      return await this.tx.run(async (tx) => {
        await this.daybook.requireOpenDay(tx.session);
        const { kot } = await this.placeTx(input, tx);
        const bill = await this.settleTx([kot], dto, user, tx);
        return { kot, ...bill, replayed: false };
      });
    } catch (err) {
      // The same request arrived twice at once: the other one saved the bill.
      if ((err as { code?: number }).code === 11000) {
        const other = await this.replay(requestId);
        if (other) return other;
      }
      throw err;
    }
  }

  /** The bill saved earlier under this requestId, as POST /bills returned it. */
  private async replay(requestId: string) {
    const kot = await this.kots.findOne({ requestId });
    if (!kot) return null;
    if (!kot.settlement) {
      // Cannot happen: a POST /bills KOT is saved together with its settlement.
      this.logger.error(`KOT ${kot._id} has requestId ${requestId} but no settlement`);
      throw conflict('REQUEST_ID_USED', 'This requestId was already used');
    }
    const entry = await this.entries.findById(kot.settlement.entryId).setOptions({ withDeleted: true }).lean();
    return { kot, ...this.billResult([kot], entry), replayed: true };
  }

  private async settleTx(kots: KotDocument[], pay: BillPaymentDto, user: Principal, { session, afterCommit }: TxContext) {
    const businessDate = await this.daybook.requireOpenDay(session);
    for (const kot of kots) {
      if (kot.billTo !== KotBillTo.PAY_NOW) throw conflict('KOT_ON_ROOM_BILL', `KOT #${kot.number} is on the room bill`);
      if (kot.settledAt) throw conflict('KOT_ALREADY_SETTLED', `KOT #${kot.number} is already settled`);
      if (kot.status === KotStatus.CANCELLED) throw conflict('KOT_CANCELLED', `KOT #${kot.number} was cancelled`);
    }

    const menuTotal = sum(kots.map((k) => k.total)).toDecimalPlaces(2);
    const received = pay.amount !== undefined ? dec(pay.amount).toDecimalPlaces(2) : menuTotal;
    const difference = received.minus(menuTotal);
    const adjustment = difference.isZero() ? 'NONE' : difference.isNegative() ? 'DISCOUNT' : 'EXTRA_CHARGE';
    const numbers = kots.map((k) => k.number);
    const kotRef = `KOT #${numbers.join(', #')}`;
    const roomService = kots.every((k) => k.stayId);

    let name = pay.customerName?.trim() || kots.find((k) => k.tableLabel)?.tableLabel || '';
    if (!name && roomService) {
      const stay = await this.stays.findById(kots[0].stayId).select('guestName').session(session).lean();
      name = stay?.guestName ?? '';
    }
    // The name column shows who; the KOT numbers are in the narration.
    const guestName = name || kotRef;
    const note =
      adjustment === 'DISCOUNT'
        ? ` (menu ${menuTotal.toFixed(2)}, discount ${difference.abs().toFixed(2)})`
        : adjustment === 'EXTRA_CHARGE'
          ? ` (menu ${menuTotal.toFixed(2)}, extra charge ${difference.toFixed(2)})`
          : '';

    const entry = await this.ledger.post(
      {
        businessDate,
        time: pay.time,
        guestName,
        // Room-service orders paid on delivery count apart from the restaurant.
        source: roomService ? EntrySource.ROOM_SERVICE : EntrySource.RESTAURANT,
        type: roomService ? 'Room service' : 'Restaurant',
        mode: pay.mode,
        dc: DebitCredit.CREDIT,
        amount: received.toFixed(2),
        narration: `${roomService ? 'Room service' : 'Restaurant sale'}: ${kotRef}${note}`,
        createdByUserId: userObjectId(user),
      },
      session,
    );

    const settlement = {
      entryId: entry._id,
      amount: toD128(received),
      menuTotal: toD128(menuTotal),
      difference: toD128(difference),
      adjustment,
      mode: pay.mode,
      businessDate,
      time: pay.time,
      name: name,
      kotNumbers: numbers,
    };
    const settledAt = new Date();
    const res = await this.kots.updateMany(
      { _id: { $in: kots.map((k) => k._id) }, settledAt: null },
      { $set: { settledAt, settlement } },
      { session },
    );
    if (res.modifiedCount !== kots.length) throw conflict('KOT_ALREADY_SETTLED', 'This bill is already settled');
    for (const k of kots) k.set({ settledAt, settlement });
    if (adjustment !== 'NONE') {
      await this.audit.record(
        AuditAction.KOT_BILL_ADJUSTMENT,
        kots[0].stayId ?? null,
        userObjectId(user),
        { kotIds: kots.map((k) => String(k._id)), numbers, menuTotal: menuTotal.toFixed(2), amount: received.toFixed(2), adjustment },
        session,
        businessDate,
      );
    }
    afterCommit(() => this.events.toHotel('entry.created', { id: String(entry._id), businessDate: entry.businessDate }));
    return this.billResult(kots, entry);
  }

  /** What a settle returns; also what a reprint needs. */
  private billResult(kots: KotDocument[], entry: unknown) {
    const s = kots[0].settlement!;
    // A table bill carries what its KOTs stored: no GST for new KOTs, CGST + SGST on older ones.
    const taxed = kots.some((k) => !dec(k.cgst).isZero() || !dec(k.sgst).isZero());
    return {
      entry,
      restaurant: { name: this.gst.settings.restaurantName },
      gstPct: taxed ? this.gst.settings.foodPct : 0,
      sac: this.gst.settings.sac.FOOD,
      gstin: this.gst.settings.gstin || null,
      taxable: sum(kots.map((k) => k.taxable)).toFixed(2),
      cgst: sum(kots.map((k) => k.cgst)).toFixed(2),
      sgst: sum(kots.map((k) => k.sgst)).toFixed(2),
      /** Menu total (Σ KOT totals). */
      total: dec(s.menuTotal).toFixed(2),
      menuTotal: dec(s.menuTotal).toFixed(2),
      /** Money actually received: print this. */
      amount: dec(s.amount).toFixed(2),
      difference: dec(s.difference).toFixed(2),
      adjustment: s.adjustment,
      mode: s.mode,
      time: s.time,
      settlement: s,
    };
  }

  /** Prices come from the menu in the database, whatever the client believes. */
  private async priceItems(items: KotItemDto[], session: ClientSession) {
    // Deleted items are read too, only to name them in the refusal.
    const menu = await this.menu.find({ _id: { $in: items.map((i) => i.menuItemId) } }).setOptions({ withDeleted: true }).session(session).lean();
    const byId = new Map(menu.map((m) => [String(m._id), m]));
    return items.map((item) => {
      const dish = byId.get(item.menuItemId);
      if (!dish) throw notFound('Menu item');
      if ((dish as any).deletedAt) throw conflict('ITEM_DELETED', `${dish.name} has been removed from the menu`);
      if (!dish.available) throw conflict('ITEM_UNAVAILABLE', `${dish.name} is not available right now`);
      // A snapshot: later menu edits never change this KOT or its bill.
      return { menuItemId: dish._id, name: dish.name, price: dish.price, category: dish.category, qty: item.qty, note: item.note ?? '' };
    });
  }
}
