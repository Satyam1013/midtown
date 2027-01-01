import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { conflict, notFound } from '../common/errors';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { BusinessDateService } from '../common/services/business-date.service';
import { GstSection, GstService, LEGACY_ROOM_GST_PCT, sumBreakups } from '../common/services/gst.service';
import { TaxBreakup } from '../common/services/tax.service';
import { dec } from '../common/utils/money';
import { DaybookService } from '../daybook/daybook.service';
import { TransactionService } from '../database/transaction.service';
import { DayRegisterEntry } from '../entries/schemas/day-register-entry.schema';
import { FolioService, SOURCE_SECTION } from '../folio/folio.service';
import { FolioLine, FolioSource } from '../folio/schemas/folio-line.schema';
import { Kot } from '../kots/schemas/kot.schema';
import { RoomType } from '../room-types/schemas/room-type.schema';
import { Room } from '../rooms/schemas/room.schema';
import { BillPrintDto, BillTaxDto } from './dto/stay.dto';
import { BillPrint, BillSectionAmounts } from './schemas/bill-print.schema';
import { BillGuest, BillHeader, IssuedBill, latestBill } from './schemas/issued-bill.schema';
import { Stay, StayStatus } from './schemas/stay.schema';
import { billTaxView, StayViewService } from './stay-view.service';


const money = (d: { toFixed(n: number): string }) => d.toFixed(2);

/** The value most often seen (the first on a tie); null for none. */
const mostCommon = (xs: number[]) => {
  const n = new Map<number, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/**
 * What an app adds up from GET /stays/:id/invoice: per section, the amounts before GST,
 * plus GST at the section's rate (or a line's own rate), rounded to paisa per rate as
 * the server's GST lines are. Used to check the invoice against the stay's final bill.
 */
export function invoiceAppTotal(inv: { sections: { gstRate: number; lines: { amount: number; gstRate?: number }[] }[] }) {
  let total = dec(0);
  for (const sec of inv.sections) {
    const byRate = new Map<number, ReturnType<typeof dec>>();
    for (const l of sec.lines) {
      const r = l.gstRate ?? sec.gstRate;
      byRate.set(r, (byRate.get(r) ?? dec(0)).plus(dec(String(l.amount))));
    }
    for (const [r, base] of byRate) total = total.plus(base).plus(base.times(r).dividedBy(100).toDecimalPlaces(2));
  }
  return Number(total.toFixed(2));
}

/** The bill header (room, guest, stamps) from GET /stays/:id/invoice figures. */
export function headerOf(inv: { roomNumber: string; roomType: string; persons: number; guest: BillGuest; checkInDate: string; checkInTime: string; checkOutDate: string; checkOutTime: string }): BillHeader {
  return {
    roomNumber: inv.roomNumber,
    roomType: inv.roomType,
    persons: inv.persons,
    guest: { name: inv.guest.name, phone: inv.guest.phone, address: inv.guest.address, gstin: inv.guest.gstin },
    checkInDate: inv.checkInDate,
    checkInTime: inv.checkInTime,
    checkOutDate: inv.checkOutDate,
    checkOutTime: inv.checkOutTime,
  };
}

type BillItem = { description: string; qty: number; rate: string; amount: string; gstRate: number | null };

/** The guest bill, built from the folio: sections, CGST/SGST, payments and balance. */
@Injectable()
export class StayBillService {
  constructor(
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(FolioLine.name) private readonly folio: Model<FolioLine>,
    @InjectModel(DayRegisterEntry.name) private readonly entries: Model<DayRegisterEntry>,
    @InjectModel(Kot.name) private readonly kots: Model<Kot>,
    @InjectModel(Room.name) private readonly rooms: Model<Room>,
    @InjectModel(RoomType.name) private readonly types: Model<RoomType>,
    @InjectModel(BillPrint.name) private readonly prints: Model<BillPrint>,
    @InjectModel(IssuedBill.name) private readonly issued: Model<IssuedBill>,
    private readonly view: StayViewService,
    private readonly folioService: FolioService,
    private readonly gst: GstService,
    private readonly audit: AuditService,
    private readonly daybook: DaybookService,
    private readonly dates: BusinessDateService,
    private readonly tx: TransactionService,
  ) {}

  /**
   * The bill from stored data only: folio lines, the stay's room segments and KOT items
   * as saved. Later tariff or menu price changes don't reach it. `withDeleted` also finds
   * a voided stay; `foodTime` labels food lines with the order time instead of the KOT number.
   */
  async build(stayId: Types.ObjectId) {
    return (await this.assemble(stayId)).bill;
  }

  /** `session`: read inside the caller's transaction (check-out), so its own writes are seen. */
  private async assemble(stayId: Types.ObjectId, opts: { withDeleted?: boolean; foodTime?: boolean; session?: ClientSession } = {}) {
    const session = opts.session ?? null;
    const stay = await this.stays.findById(stayId).setOptions({ withDeleted: !!opts.withDeleted }).session(session).lean();
    if (!stay) throw notFound('Stay');
    // Room segments, shifts and guests: check-out doesn't change them, so committed data is enough.
    const [decorated] = await this.view.decorate([stay]);
    const lines = await this.folio.find({ stayId }).sort({ createdAt: 1 }).session(session).lean();
    const kotIds = lines.map((l) => l.kotId).filter(Boolean);
    // One at a time: a transaction's session can't run queries in parallel.
    const kots = await this.kots.find({ _id: { $in: kotIds } }).session(session).lean();
    const entries = await this.entries.find({ _id: { $in: lines.map((l) => l.entryId).filter(Boolean) } }).session(session).lean();
    const room = await this.rooms.findById(stay.roomId).select('number roomTypeId').setOptions({ withDeleted: true }).session(session).lean();
    const kotOf = new Map(kots.map((k) => [String(k._id), k]));
    const entryOf = new Map(entries.map((e) => [String(e._id), e]));
    const s = this.gst.settings;
    // Only for lines from before breakups were stored (older checked-out stays).
    const legacyPct: Record<GstSection, number> = { STAY: LEGACY_ROOM_GST_PCT, FOOD: s.foodPct, OTHER: s.otherPct };
    // Rates staff saved for this stay: GST at these is added on top of the charges (the GST lines).
    const saved = stay.billTax ? ({ STAY: stay.billTax.stay, FOOD: stay.billTax.food, OTHER: stay.billTax.other } as Record<GstSection, number>) : null;

    const breakupOf = (l: (typeof lines)[number], section: GstSection): TaxBreakup & { pct: number } => {
      if (l.taxable != null && l.cgst != null && l.sgst != null) {
        return { pct: l.gstPct ?? 0, taxable: dec(l.taxable), cgst: dec(l.cgst), sgst: dec(l.sgst), total: dec(l.amount) };
      }
      const pct = l.gstPct ?? legacyPct[section];
      return { pct, ...this.gst.fromTotal(l.amount, pct) };
    };

    // Older stays: charges with GST inside them, per section, at their value before GST.
    const taxInside: Partial<Record<GstSection, { description: string; amount: string; gstRate: number }[]>> = {};
    const sections = (['STAY', 'FOOD', 'OTHER'] as GstSection[]).map((key) => {
      const own = lines.filter((l) => SOURCE_SECTION[l.source] === key || (l.source === FolioSource.ADJUSTMENT && (l.section ?? 'STAY') === key));
      const gstLines = lines.filter((l) => l.source === FolioSource.GST && l.section === key);
      const adjustments = own.filter((l) => l.source === FolioSource.ADJUSTMENT);
      const parts = own.map((l) => breakupOf(l, key));
      // GST at the saved rate is its own line: it adds CGST and SGST, not taxable value.
      const totals = sumBreakups([
        ...parts,
        ...gstLines.map((l) => ({ taxable: dec(0), cgst: dec(l.cgst), sgst: dec(l.sgst), total: dec(l.amount) })),
      ]);
      const chargeRates = [...new Set(parts.filter((_, i) => own[i].source !== FolioSource.ADJUSTMENT).map((p) => p.pct))];
      const rate = saved ? saved[key] : chargeRates.length === 1 ? chargeRates[0] : chargeRates.length ? null : 0;
      const itemRate = (own: number) => (saved ? saved[key] : own);
      if (parts.some((p, i) => own[i].source !== FolioSource.ADJUSTMENT && !dec(p.cgst).plus(dec(p.sgst)).isZero())) {
        taxInside[key] = own.map((l, i) => ({ description: l.head, amount: money(parts[i].taxable), gstRate: l.source === FolioSource.ADJUSTMENT && saved ? 0 : parts[i].pct }));
      }
      let items: BillItem[];
      const adjustmentItems = adjustments.map((l) => {
        const p = parts[own.indexOf(l)];
        return { description: l.head, qty: 1, rate: money(p.taxable), amount: money(p.taxable), gstRate: saved ? 0 : p.pct };
      });
      if (key === 'STAY') {
        items = decorated.roomCharges.map((c: any) => ({
          description: `${c.label}, ${c.guests} guest${c.guests === 1 ? '' : 's'}`,
          qty: c.nights,
          rate: money(dec(c.rate)),
          amount: money(dec(c.rate).times(c.nights)),
          gstRate: itemRate(c.gstPct ?? (stay.gst ? 0 : LEGACY_ROOM_GST_PCT)),
        }));
        items.push(...adjustmentItems);
      } else {
        items = own.filter((l) => l.source !== FolioSource.ADJUSTMENT).flatMap((l) => {
          const i = own.indexOf(l);
          const kot = l.kotId ? kotOf.get(String(l.kotId)) : null;
          if (kot) {
            const label = opts.foodTime ? this.dates.nowTime((kot as any).createdAt ?? new Date()) : `KOT #${kot.number}`;
            return kot.items.map((it) => ({
              description: `${it.name} (${label})`,
              qty: it.qty,
              rate: money(dec(it.price)),
              amount: money(dec(it.price).times(it.qty)),
              gstRate: itemRate(parts[i].pct),
            }));
          }
          return [{ description: l.head, qty: 1, rate: money(parts[i].taxable), amount: money(parts[i].taxable), gstRate: itemRate(parts[i].pct) }];
        });
        items.push(...adjustmentItems);
      }
      return {
        key,
        sac: s.sac[key],
        gstRate: rate,
        lines: items,
        taxable: money(totals.taxable),
        cgst: money(totals.cgst),
        sgst: money(totals.sgst),
        total: money(totals.total),
      };
    });

    // Payments: the folio's PAYMENT (negative) and REFUND (positive) lines, with the mode of their register entry.
    const byMode = new Map<string, ReturnType<typeof dec>>();
    for (const l of lines.filter((x) => [FolioSource.PAYMENT, FolioSource.REFUND, FolioSource.CREDIT].includes(x.source))) {
      const e = l.entryId ? entryOf.get(String(l.entryId)) : null;
      const mode = l.source === FolioSource.CREDIT ? 'CREDIT' : (e?.mode ?? 'OTHER');
      byMode.set(mode, (byMode.get(mode) ?? dec(0)).minus(dec(l.amount)));
    }
    const paid = [...byMode.values()].reduce((a, b) => a.plus(b), dec(0));
    const grand = sumBreakups(sections.map((x) => ({ taxable: dec(x.taxable), cgst: dec(x.cgst), sgst: dec(x.sgst), total: dec(x.total) })));
    const bill = {
      billNo: stay.billNo,
      invoiceNo: stay.invoiceNo ?? null,
      billDate: stay.billDate,
      provisional: !stay.billNo,
      hotel: { name: s.hotelName, gstin: s.gstin || null },
      taxInclusive: stay.gst?.inclusive ?? false,
      billTax: billTaxView(stay.billTax),
      stayId: stay._id,
      guestName: stay.guestName,
      phone: stay.phone,
      roomNumber: room?.number ?? null,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      nights: stay.nights,
      guests: stay.guests ?? 1,
      sections,
      taxable: money(grand.taxable),
      cgst: money(grand.cgst),
      sgst: money(grand.sgst),
      total: money(grand.total),
      payments: [...byMode.entries()].filter(([, a]) => !a.isZero()).map(([mode, amount]) => ({ mode, amount: money(amount) })),
      paid: money(paid),
      balance: money(grand.total.minus(paid)),
    };
    return { stay, room, bill, taxInside };
  }

  /**
   * GET /stays/:id/invoice: the bill for downloads and the manual bill, from stored data.
   * Read only: never assigns an invoice number ("" until there is one). Each line's
   * amount is before GST; the app adds CGST + SGST at the section's gstRate, or at the
   * line's own gstRate when it has one (discounts are not taxed: GST is on the charges).
   */
  async invoice(stayId: Types.ObjectId) {
    const inv = await this.actualInvoice(stayId);
    // A checked-out stay's bill as issued (a manual bill downloads again as it was typed).
    // Its latest saved version (PUT /bills/:stayId), so Day Book and Bill history download the same bill.
    const issued = inv.status === StayStatus.CHECKED_OUT ? await this.issued.findOne({ stayId }).lean() : null;
    if (!issued || issued.type === 'NONE') return inv;
    const latest = latestBill(issued, headerOf(inv));
    return { ...inv, ...latest.header, billType: issued.type, documents: latest.documents, sections: latest.sections, edited: !!issued.edited };
  }

  /** The server's own figures as an invoice; inside a transaction when `session` is given. */
  async actualInvoice(stayId: Types.ObjectId, session?: ClientSession) {
    const { stay, room, bill, taxInside } = await this.assemble(stayId, { withDeleted: true, foodTime: true, session });
    const type = room?.roomTypeId ? await this.types.findById(room.roomTypeId).select('name').setOptions({ withDeleted: true }).session(session ?? null).lean() : null;
    const num = (x: string) => Number(x);
    const sections = bill.sections.map((sec) => {
      const inside = taxInside[sec.key as GstSection];
      const raw = inside
        ? inside.map((l) => ({ description: l.description, qty: 1, rate: l.amount, amount: l.amount, gstRate: l.gstRate }))
        : sec.lines.map((l) => ({ ...l, description: sec.key === 'STAY' && /^Room /.test(l.description) ? `Room tariff (${l.description})` : l.description }));
      const rate = sec.gstRate ?? mostCommon(raw.filter((l) => num(l.amount) > 0).map((l) => l.gstRate ?? 0)) ?? 0;
      return {
        key: sec.key.toLowerCase() as 'stay' | 'food' | 'other',
        gstRate: rate,
        lines: raw.map((l) => ({
          description: l.description,
          qty: l.qty,
          rate: num(l.rate),
          amount: num(l.amount),
          ...((l.gstRate ?? rate) !== rate ? { gstRate: l.gstRate ?? 0 } : {}),
        })),
      };
    });
    return {
      stayId: stay._id,
      status: stay.status,
      invoiceNo: stay.invoiceNo ?? '',
      roomNumber: room?.number ?? '',
      roomType: type?.name ?? '',
      persons: stay.guests ?? 1,
      guest: { name: stay.guestName ?? '', phone: stay.phone ?? '', address: stay.guestAddress ?? '', gstin: stay.guestGstin ?? '' },
      checkInDate: stay.checkInDate ?? stay.checkIn,
      checkInTime: stay.checkInTime ?? '',
      checkOutDate: stay.checkOutDate ?? stay.checkOut,
      checkOutTime: stay.checkOutTime ?? '',
      nights: stay.nights,
      sections: sections.filter((x) => x.lines.length),
      /** The bill total, to check against what the app adds up. */
      total: num(bill.total),
      billType: null as string | null,
      documents: [] as string[],
      edited: false,
    };
  }

  /** Records a bill print for audit. Changes nothing else. */
  async recordPrint(stayId: Types.ObjectId, dto: BillPrintDto, user: Principal) {
    const bill = await this.build(stayId);
    const section = (key: string) => bill.sections.find((x) => x.key === key)!.total;
    const norm = (a?: { stay?: string; food?: string; other?: string }): BillSectionAmounts => {
      const v = (x?: string) => (x === undefined || x === null ? null : money(dec(x)));
      const out = { stay: v(a?.stay), food: v(a?.food), other: v(a?.other) };
      return { ...out, total: money([out.stay, out.food, out.other].reduce((t, x) => t.plus(x ?? 0), dec(0))) };
    };
    const amounts = norm(dto.amounts);
    const actualAmounts = norm(dto.actualAmounts);
    const serverAmounts = norm({ stay: section('STAY'), food: section('FOOD'), other: section('OTHER') });
    const diff = (k: 'stay' | 'food' | 'other' | 'total') =>
      amounts[k] === null && actualAmounts[k] === null ? null : money(dec(amounts[k] ?? 0).minus(dec(actualAmounts[k] ?? 0)));
    const difference = { stay: diff('stay'), food: diff('food'), other: diff('other'), total: diff('total')! };
    const businessDate = (await this.daybook.openDate()) ?? this.dates.today();
    const record = await this.prints.create({
      stayId,
      userId: userObjectId(user),
      businessDate,
      type: dto.type,
      which: dto.which,
      billNo: bill.billNo,
      invoiceNo: bill.invoiceNo,
      amounts,
      actualAmounts,
      serverAmounts,
      difference,
      billTax: bill.billTax ? { stay: bill.billTax.stay, food: bill.billTax.food, other: bill.billTax.other } : null,
    });
    await this.audit.record(AuditAction.BILL_PRINT, stayId, userObjectId(user), { printId: record._id, type: dto.type, which: dto.which, invoiceNo: bill.invoiceNo, amounts, actualAmounts, difference }, null, businessDate);
    return record;
  }

  /**
   * PUT /stays/:id/bill-tax: fixes the bill's GST rates, overwriting any saved
   * ones (no merge). In-house stays only. Audited with the old and new rates.
   */
  async setBillTax(stayId: Types.ObjectId, dto: BillTaxDto, user: Principal) {
    const rates = { stay: dto.rates.stay, food: dto.rates.food, other: dto.rates.other };
    return this.tx.run(async ({ session }) => {
      const stay = await this.stays.findById(stayId).session(session);
      if (!stay) throw notFound('Stay');
      if (stay.status !== StayStatus.IN_HOUSE) throw conflict('STAY_CLOSED', 'This stay has checked out; its GST rates can no longer be changed');
      const old = billTaxView(stay.billTax);
      const billTax = { ...rates, updatedBy: userObjectId(user), updatedAt: new Date() };
      // The status check is repeated in the write, so a check-out racing this call wins cleanly.
      const saved = await this.stays.findOneAndUpdate({ _id: stayId, status: StayStatus.IN_HOUSE }, { $set: { billTax } }, { new: true, session }).lean();
      if (!saved) throw conflict('STAY_CLOSED', 'This stay has checked out; its GST rates can no longer be changed');
      // The GST lines follow the new rates at once, so the balance never counts GST twice.
      await this.folioService.syncGst(stayId, session);
      const businessDate = (await this.daybook.openDate()) ?? this.dates.today();
      await this.audit.record(
        AuditAction.BILL_TAX_UPDATE,
        stayId,
        userObjectId(user),
        { old: old ? { stay: old.stay, food: old.food, other: old.other } : null, new: rates },
        session,
        businessDate,
      );
      return { stayId, billTax: rates, updatedBy: billTax.updatedBy, updatedAt: billTax.updatedAt };
    });
  }

  /** Removes the saved rates: no GST on the stay from now on. */
  async clearBillTax(stayId: Types.ObjectId, user: Principal) {
    return this.tx.run(async ({ session }) => {
      const stay = await this.stays.findById(stayId).session(session);
      if (!stay) throw notFound('Stay');
      const old = billTaxView(stay.billTax);
      const saved = await this.stays.findOneAndUpdate({ _id: stayId, status: StayStatus.IN_HOUSE }, { $set: { billTax: null } }, { new: true, session }).lean();
      if (!saved) throw conflict('STAY_CLOSED', 'This stay has checked out; its GST rates can no longer be changed');
      await this.folioService.syncGst(stayId, session);
      if (old) {
        await this.audit.record(
          AuditAction.BILL_TAX_UPDATE,
          stayId,
          userObjectId(user),
          { old: { stay: old.stay, food: old.food, other: old.other }, new: null },
          session,
          (await this.daybook.openDate()) ?? this.dates.today(),
        );
      }
      return { stayId, billTax: null };
    });
  }

  listPrints(stayId: Types.ObjectId) {
    return this.prints.find({ stayId }).sort({ createdAt: -1 }).lean();
  }

  /** Next bill number of the financial year, e.g. MTH/2026-27/00123. Inside the checkout transaction. */
  static format(prefix: string, fy: string, seq: number) {
    return `${prefix}/${fy}/${String(seq).padStart(5, '0')}`;
  }
}
