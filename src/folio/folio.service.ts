import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import Decimal from 'decimal.js';
import { dec, toD128 } from '../common/utils/money';
import { Stay, StayStatus } from '../stays/schemas/stay.schema';
import { FolioLine, FolioSource } from './schemas/folio-line.schema';

export type BillSection = 'STAY' | 'FOOD' | 'OTHER';
export const BILL_SECTIONS: BillSection[] = ['STAY', 'FOOD', 'OTHER'];
/** Which section each charge line counts in. Adjustments and GST lines carry their own `section`. */
export const SOURCE_SECTION: Partial<Record<FolioSource, BillSection>> = {
  [FolioSource.TARIFF]: 'STAY',
  [FolioSource.FOOD]: 'FOOD',
  [FolioSource.OTHER]: 'OTHER',
};
const RATE_KEY: Record<BillSection, 'stay' | 'food' | 'other'> = { STAY: 'stay', FOOD: 'food', OTHER: 'other' };

/**
 * GST on a section: base × rate / 100, rounded to 2 decimals, split into CGST and SGST
 * (CGST takes the odd paisa). Example: 1075 at 5% → 53.75 = 26.88 + 26.87.
 */
export function gstOn(base: Decimal, pct: number) {
  const tax = base.times(pct).dividedBy(100).toDecimalPlaces(2);
  const cgst = tax.dividedBy(2).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { taxable: base, tax, cgst, sgst: tax.minus(cgst) };
}

@Injectable()
export class FolioService {
  constructor(
    @InjectModel(FolioLine.name) private readonly lines: Model<FolioLine>,
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
  ) {}

  /**
   * Rewrites the stay's GST lines from its saved rates (`billTax`) and its charges:
   * per section, GST = (room/food/other charges, before GST) × rate. No rate saved,
   * or 0, means no GST line. Adjustments are not taxed. Call it in the same
   * transaction as any change to a stay's charges or rates; it is idempotent.
   * Checked-out and voided stays are left as they are, except by the check-out
   * itself (`closing`), which runs after the stay is marked checked out.
   */
  async syncGst(stayId: Types.ObjectId | string, session: ClientSession, opts: { closing?: boolean } = {}) {
    const stay = await this.stays.findById(stayId).select('status billTax').session(session).lean();
    if (!stay) return;
    if (stay.status !== StayStatus.IN_HOUSE && !(opts.closing && stay.status === StayStatus.CHECKED_OUT)) return;
    const rows = await this.lines
      .aggregate<{ _id: FolioSource; total: Types.Decimal128 }>([
        { $match: { stayId: stay._id, deletedAt: null, source: { $in: Object.keys(SOURCE_SECTION) } } },
        { $group: { _id: '$source', total: { $sum: '$amount' } } },
      ])
      .session(session);
    const existing = await this.lines.find({ stayId: stay._id, source: FolioSource.GST }).session(session);
    for (const section of BILL_SECTIONS) {
      const pct = Number(stay.billTax?.[RATE_KEY[section]] ?? 0);
      const base = rows.filter((r) => SOURCE_SECTION[r._id] === section).reduce((t, r) => t.plus(dec(r.total)), dec(0));
      const g = gstOn(base, pct);
      const [line, ...extra] = existing.filter((l) => l.section === section);
      for (const x of extra) await this.lines.updateOne({ _id: x._id }, { $set: { deletedAt: new Date() } }, { session });
      if (g.tax.isZero()) {
        if (line) await this.lines.updateOne({ _id: line._id }, { $set: { deletedAt: new Date() } }, { session });
        continue;
      }
      const fields = {
        head: `GST ${pct}% on ${section.toLowerCase()} (CGST ${pct / 2}% + SGST ${pct / 2}%)`,
        amount: toD128(g.tax),
        gstPct: pct,
        taxable: toD128(g.taxable),
        cgst: toD128(g.cgst),
        sgst: toD128(g.sgst),
      };
      if (line) await this.lines.updateOne({ _id: line._id }, { $set: fields }, { session });
      else await this.lines.create([{ stayId: stay._id, source: FolioSource.GST, section, ...fields }], { session });
    }
  }

  /** Guest's bill. `paid` is money received net of refunds. */
  async summary(stayId: Types.ObjectId) {
    const lines = await this.lines.find({ stayId }).sort({ createdAt: 1 }).lean();
    const by: Record<string, Decimal> = { TARIFF: dec(0), FOOD: dec(0), OTHER: dec(0), PAYMENT: dec(0), REFUND: dec(0), GST: dec(0) };
    for (const line of lines) by[line.source] = (by[line.source] ?? dec(0)).plus(dec(line.amount));
    const total = by.TARIFF.plus(by.FOOD).plus(by.OTHER).plus(by.ADJUSTMENT ?? 0).plus(by.GST);
    // Payments are negative lines and refunds positive, so this is money received net of refunds.
    // Balance moved to customer credit settles the stay like a payment does.
    const paid = by.PAYMENT.plus(by.REFUND).plus(by.CREDIT ?? 0).negated();
    return {
      lines,
      total: total.toFixed(2),
      paid: paid.toFixed(2),
      balance: total.minus(paid).toFixed(2),
      // Checkout total = room charges + food (KOTs) + other charges + GST at the saved rates + adjustments − payments.
      breakdown: {
        roomCharges: by.TARIFF.toFixed(2),
        food: by.FOOD.toFixed(2),
        adjustments: (by.ADJUSTMENT ?? dec(0)).toFixed(2),
        otherCharges: by.OTHER.toFixed(2),
        gst: by.GST.toFixed(2),
        payments: paid.toFixed(2),
        total: total.minus(paid).toFixed(2),
      },
    };
  }

  /** Balance per stay, from a single aggregation. */
  async balances(stayIds: Types.ObjectId[], session?: ClientSession) {
    const rows = await this.lines
      .aggregate<{ _id: Types.ObjectId; balance: Types.Decimal128 }>([
        { $match: { stayId: { $in: stayIds } } },
        { $group: { _id: '$stayId', balance: { $sum: '$amount' } } },
      ])
      .session(session ?? null);
    return new Map(rows.map((r) => [String(r._id), r.balance]));
  }
}
