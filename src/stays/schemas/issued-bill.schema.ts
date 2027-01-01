import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { buildSchema, ref } from '../../database/build-schema';

export type IssuedLine = { description: string; qty: number; rate: number; amount: number; gstRate?: number };
export type IssuedSection = { key: 'stay' | 'food' | 'other'; gstRate: number; lines: IssuedLine[] };
export type BillGuest = { name: string; phone: string; address: string; gstin: string };
/** The details printed at the top of a bill. Room number and type are never edited. */
export type BillHeader = {
  roomNumber: string;
  roomType: string;
  persons: number;
  guest: BillGuest;
  checkInDate: string;
  checkInTime: string;
  checkOutDate: string;
  checkOutTime: string;
};
export type EditableHeader = Omit<BillHeader, 'roomNumber' | 'roomType'>;
/** One saved correction (PUT /bills/:stayId): the whole bill as saved, with who and when. */
export type BillVersion = {
  version: number;
  savedAt: Date;
  userId: Types.ObjectId;
  header: EditableHeader;
  documents: string[];
  sections: IssuedSection[];
  issuedTotal: number;
};

// The bill chosen at check-out, saved in the check-out transaction. A record of what was
// printed only: it never changes the folio, payments, register, reports or credit.
@Schema({ collection: 'issued_bills', timestamps: true })
export class IssuedBill {
  @Prop(ref('Stay'))
  stayId: Types.ObjectId;

  /** The number given at this check-out; null when none was asked for. */
  @Prop({ type: String, default: null })
  invoiceNo: string | null;

  @Prop({ type: String, enum: ['GENERATED', 'MANUAL', 'NONE'], required: true })
  type: 'GENERATED' | 'MANUAL' | 'NONE';

  @Prop({ type: [String], default: [] })
  documents: string[];

  /** The bill as issued, as the app sent it (amounts before GST). */
  @Prop({ type: [Object], default: [] })
  sections: IssuedSection[];

  /** What those sections add up to, GST included (null when none were sent). */
  @Prop({ type: Number, default: null })
  issuedTotal: number | null;

  /** The server's own bill at check-out (GET /stays/:id/invoice sections), to compare a manual bill with. */
  @Prop({ type: [Object], default: [] })
  actualSections: IssuedSection[];

  @Prop({ type: Number, required: true })
  actualTotal: number;

  /** issuedTotal − actualTotal; null when no sections were sent. */
  @Prop({ type: Number, default: null })
  difference: number | null;

  @Prop(ref('User'))
  userId: Types.ObjectId;

  @Prop({ type: String, required: true })
  businessDate: string;

  @Prop({ type: Date, required: true })
  issuedAt: Date;

  /** Clock time of issue (hotel time zone), HH:mm. */
  @Prop({ type: String, default: null })
  issuedTime: string | null;

  /** CHECKOUT: saved at check-out. LEGACY: made from a check-out before phase 11, when it was first corrected. */
  @Prop({ type: String, enum: ['CHECKOUT', 'LEGACY'], default: 'CHECKOUT' })
  origin: 'CHECKOUT' | 'LEGACY';

  /** The header as first issued; null on records from before it was kept (read from the stay). */
  @Prop({ type: Object, default: null })
  header: BillHeader | null;

  /** Corrections, oldest first. The fields above stay as first issued. */
  @Prop({ type: [Object], default: [] })
  versions: BillVersion[];

  @Prop({ type: Boolean, default: false })
  edited: boolean;
}

/**
 * The bill as it stands: the latest version, else as first issued. Sections fall back to
 * the server's own figures when none were sent; the header to `fallback` (from the stay).
 */
export function latestBill(bill: Pick<IssuedBill, 'header' | 'versions' | 'documents' | 'sections' | 'actualSections'>, fallback: BillHeader) {
  const base = bill.header ?? fallback;
  const v = bill.versions?.length ? bill.versions[bill.versions.length - 1] : null;
  const header: BillHeader = v ? { ...v.header, roomNumber: base.roomNumber, roomType: base.roomType } : base;
  const sections = v ? v.sections : bill.sections.length ? bill.sections : bill.actualSections;
  return { header, documents: v ? v.documents : bill.documents, sections, version: v?.version ?? 0 };
}

export type IssuedBillDocument = HydratedDocument<IssuedBill>;
export const IssuedBillSchema = buildSchema(IssuedBill);
IssuedBillSchema.index({ stayId: 1 }, { unique: true, name: 'one_issued_bill_per_stay', partialFilterExpression: { deletedAt: { $type: 'null' } } });
// GET /bills: bills by business date.
IssuedBillSchema.index({ businessDate: -1, type: 1 }, { name: 'bills_by_date' });
