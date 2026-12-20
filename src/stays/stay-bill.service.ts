import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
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
import { Room } from '../rooms/schemas/room.schema';
import { BillPrintDto, BillTaxDto } from './dto/stay.dto';
import { BillPrint, BillSectionAmounts } from './schemas/bill-print.schema';
import { Stay, StayStatus } from './schemas/stay.schema';
import { billTaxView, StayViewService } from './stay-view.service';


const money = (d: { toFixed(n: number): string }) => d.toFixed(2);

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
    @InjectModel(BillPrint.name) private readonly prints: Model<BillPrint>,
    private readonly view: StayViewService,
    private readonly folioService: FolioService,
    private readonly gst: GstService,
    private readonly audit: AuditService,
    private readonly daybook: DaybookService,
    private readonly dates: BusinessDateService,
    private readonly tx: TransactionService,
  ) {}

  async build(stayId: Types.ObjectId) {
    const stay = await this.stays.findById(stayId).lean();
    if (!stay) throw notFound('Stay');
    const [decorated] = await this.view.decorate([stay]);
    const lines = await this.folio.find({ stayId }).sort({ createdAt: 1 }).lean();
    const kotIds = lines.map((l) => l.kotId).filter(Boolean);
    const [kots, entries, room] = await Promise.all([
      this.kots.find({ _id: { $in: kotIds } }).lean(),
      this.entries.find({ _id: { $in: lines.map((l) => l.entryId).filter(Boolean) } }).lean(),
      this.rooms.findById(stay.roomId).select('number').setOptions({ withDeleted: true }).lean(),
    ]);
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
            return kot.items.map((it) => ({
              description: `${it.name} (KOT #${kot.number})`,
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
    return {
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
      amounts,
      actualAmounts,
      serverAmounts,
      difference,
      billTax: bill.billTax ? { stay: bill.billTax.stay, food: bill.billTax.food, other: bill.billTax.other } : null,
    });
    await this.audit.record(AuditAction.BILL_PRINT, stayId, userObjectId(user), { printId: record._id, type: dto.type, which: dto.which, amounts, actualAmounts, difference }, null, businessDate);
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
