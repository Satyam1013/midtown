import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { badRequest, notFound } from '../common/errors';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { BusinessDateService } from '../common/services/business-date.service';
import { assertStampOrder } from '../common/stamps';
import { TransactionService } from '../database/transaction.service';
import { EditBillDto } from './dto/bill.dto';
import { BillHeader, BillVersion, IssuedBill, IssuedSection, latestBill } from './schemas/issued-bill.schema';
import { Settlement } from './schemas/settlement.schema';
import { Stay, StayStatus } from './schemas/stay.schema';
import { headerOf, invoiceAppTotal, StayBillService } from './stay-bill.service';

type IssuedLean = IssuedBill & { _id: Types.ObjectId };

/**
 * Bill history: bills issued at check-out (issued_bills), and check-outs from before
 * phase 11 that have an invoice number, built from the stay's figures. Corrections are
 * saved as new versions; the bill as first issued, the invoice number and every money
 * record stay as they were.
 */
@Injectable()
export class BillHistoryService {
  constructor(
    @InjectModel(IssuedBill.name) private readonly issued: Model<IssuedBill>,
    @InjectModel(Stay.name) private readonly stays: Model<Stay>,
    @InjectModel(Settlement.name) private readonly settlements: Model<Settlement>,
    private readonly bills: StayBillService,
    private readonly audit: AuditService,
    private readonly dates: BusinessDateService,
    private readonly tx: TransactionService,
  ) {}

  /** GET /bills?from&to: every bill issued in the range (business date of the check-out), newest first. */
  async list(from: string, to: string) {
    if (to < from) throw badRequest('INVALID_RANGE', '`to` must not be before `from`');
    const records = await this.issued.find({ businessDate: { $gte: from, $lte: to }, type: { $ne: 'NONE' } }).lean();
    // Before phase 11 (or from an older app): numbered check-outs with no record.
    const numbered = await this.stays
      .find({ status: StayStatus.CHECKED_OUT, invoiceNo: { $type: 'string' }, billDate: { $gte: from, $lte: to } })
      .select('_id billDate checkedOutAt invoiceNo')
      .lean();
    const recorded = new Set(
      (await this.issued.find({ stayId: { $in: numbered.map((s) => s._id) } }).select('stayId').lean()).map((r) => String(r.stayId)),
    );
    const rows = [
      ...(await Promise.all(records.map((r) => this.rowOf(r)))),
      ...(await Promise.all(numbered.filter((s) => !recorded.has(String(s._id))).map((s) => this.legacyRow(s)))),
    ];
    rows.sort((a, b) => b.issuedDate.localeCompare(a.issuedDate) || b.issuedTime.localeCompare(a.issuedTime) || b.invoiceNo.localeCompare(a.invoiceNo));
    return { bills: rows };
  }

  /** PUT /bills/:stayId: saves a correction as a new version. Changes only the bill record. */
  async edit(stayId: Types.ObjectId, dto: EditBillDto, user: Principal) {
    if (!dto.sections.some((s) => s.lines.length)) throw badRequest('BILL_EMPTY', 'A bill needs at least one line');
    if (new Set(dto.sections.map((s) => s.key)).size !== dto.sections.length) throw badRequest('BILL_SECTION_REPEATED', 'Each section (stay, food, other) can appear only once');
    assertStampOrder(dto);
    const id = await this.tx.run(async ({ session }) => {
      const bill = (await this.issued.findOne({ stayId }).session(session).lean()) ?? (await this.legacyRecord(stayId, user, session));
      if (!bill || bill.type === 'NONE') throw notFound('Bill');
      // Records from before the header was kept: keep the original as the stay shows it.
      const header = bill.header ?? headerOf(await this.bills.actualInvoice(stayId, session));
      const sections: IssuedSection[] = dto.sections.map((s) => ({
        key: s.key,
        gstRate: s.gstRate,
        lines: s.lines.map((l) => ({ description: l.description, qty: l.qty, rate: l.rate, amount: l.amount, ...(l.gstRate !== undefined ? { gstRate: l.gstRate } : {}) })),
      }));
      const version: BillVersion = {
        version: (bill.versions?.length ?? 0) + 1,
        savedAt: new Date(),
        userId: userObjectId(user),
        header: {
          persons: dto.persons,
          guest: { name: dto.guest.name, phone: dto.guest.phone ?? '', address: dto.guest.address ?? '', gstin: dto.guest.gstin ?? '' },
          checkInDate: dto.checkInDate,
          checkInTime: dto.checkInTime,
          checkOutDate: dto.checkOutDate,
          checkOutTime: dto.checkOutTime,
        },
        documents: dto.documents,
        sections,
        issuedTotal: invoiceAppTotal({ sections }),
      };
      const before = latestBill(bill, header);
      await this.issued.updateOne({ _id: bill._id }, { $push: { versions: version }, $set: { edited: true, header } }, { session });
      await this.audit.record(
        AuditAction.BILL_EDITED,
        stayId,
        userObjectId(user),
        {
          issuedBillId: bill._id,
          invoiceNo: bill.invoiceNo,
          version: version.version,
          before: { header: before.header, documents: before.documents, total: invoiceAppTotal({ sections: before.sections }) },
          after: { header: version.header, documents: version.documents, total: version.issuedTotal },
        },
        session,
      );
      return bill._id;
    });
    return this.rowOf((await this.issued.findById(id).lean())!);
  }

  /**
   * A check-out from before phase 11 with an invoice number gets its record when first
   * corrected: the bill as first issued is the stay's figures frozen at check-out.
   */
  private async legacyRecord(stayId: Types.ObjectId, user: Principal, session: ClientSession): Promise<IssuedLean | null> {
    const stay = await this.stays.findById(stayId).session(session).lean();
    if (!stay || stay.status !== StayStatus.CHECKED_OUT || !stay.invoiceNo) return null;
    const inv = await this.bills.actualInvoice(stayId, session);
    const settlement = await this.settlements.findOne({ stayId }).select('createdByUserId').session(session).lean();
    const issuedAt = stay.checkedOutAt ?? new Date();
    const [doc] = await this.issued.create(
      [
        {
          stayId,
          invoiceNo: stay.invoiceNo,
          type: 'GENERATED',
          documents: ['combined'],
          sections: inv.sections,
          issuedTotal: invoiceAppTotal(inv),
          actualSections: inv.sections,
          actualTotal: inv.total,
          difference: 0,
          // Who checked the guest out; the first editor when that is not on record.
          userId: settlement?.createdByUserId ?? userObjectId(user),
          businessDate: stay.billDate ?? inv.checkOutDate,
          issuedAt,
          issuedTime: this.dates.nowTime(issuedAt),
          origin: 'LEGACY',
          header: headerOf(inv),
        },
      ],
      { session },
    );
    return doc.toObject() as IssuedLean;
  }

  private async rowOf(r: IssuedLean) {
    const fallback = r.header ? null : headerOf(await this.bills.actualInvoice(r.stayId));
    const latest = latestBill(r, (r.header ?? fallback) as BillHeader);
    return {
      stayId: r.stayId,
      invoiceNo: r.invoiceNo ?? '',
      issuedDate: r.businessDate,
      issuedTime: r.issuedTime ?? this.dates.nowTime(r.issuedAt),
      type: r.type,
      documents: latest.documents,
      edited: !!r.edited,
      version: latest.version,
      ...latest.header,
      sections: latest.sections,
    };
  }

  private async legacyRow(s: { _id: Types.ObjectId; billDate: string | null; checkedOutAt: Date | null; invoiceNo: string | null }) {
    const inv = await this.bills.actualInvoice(s._id);
    return {
      stayId: s._id,
      invoiceNo: s.invoiceNo ?? '',
      issuedDate: s.billDate ?? inv.checkOutDate,
      issuedTime: s.checkedOutAt ? this.dates.nowTime(s.checkedOutAt) : inv.checkOutTime,
      type: 'GENERATED' as const,
      documents: ['combined'],
      edited: false,
      version: 0,
      ...headerOf(inv),
      sections: inv.sections,
    };
  }
}
