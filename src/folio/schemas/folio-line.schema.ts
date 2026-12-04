import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { buildSchema, LIVE, money, ref } from '../../database/build-schema';

export enum FolioSource {
  TARIFF = 'TARIFF',
  FOOD = 'FOOD',
  PAYMENT = 'PAYMENT',
  REFUND = 'REFUND',
  OTHER = 'OTHER',
  /** Unpaid balance moved to the customer's credit at check-out (negative, like a payment). */
  CREDIT = 'CREDIT',
  /** A check-out adjustment (discount, half day, complimentary); `section` says which part of the bill. */
  ADJUSTMENT = 'ADJUSTMENT',
  /**
   * GST at the rate staff saved for the stay, one line per section, kept in step
   * with the section's charges by FolioService.syncGst. Never posted otherwise.
   */
  GST = 'GST',
}

@Schema({ collection: 'folio_lines', timestamps: true })
export class FolioLine {
  @Prop(ref('Stay'))
  stayId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  head: string;

  /** Positive = charge to the guest; negative = payment received. */
  @Prop(money())
  amount: Types.Decimal128;

  @Prop({ type: String, required: true, enum: Object.values(FolioSource) })
  source: FolioSource;

  /** Day-register entry that recorded the money movement (payments / refunds). */
  @Prop(ref('DayRegisterEntry', { required: false }))
  entryId: Types.ObjectId | null;

  /** Laundry order billed to the room. */
  @Prop(ref('LaundryOrder', { required: false }))
  laundryOrderId: Types.ObjectId | null;

  /** KOT billed to the room (FOOD lines). */
  @Prop(ref('Kot', { required: false }))
  kotId: Types.ObjectId | null;

  /** ADJUSTMENT and GST lines: the bill section they belong to. */
  @Prop({ type: String, enum: ['STAY', 'FOOD', 'OTHER', null], default: null })
  section: 'STAY' | 'FOOD' | 'OTHER' | null;

  /** GST breakup of `amount` (a charge line). Null on lines from before breakups. */
  @Prop({ type: Number, default: null })
  gstPct: number | null;

  @Prop(money({ required: false, default: null }))
  taxable: Types.Decimal128 | null;

  @Prop(money({ required: false, default: null }))
  cgst: Types.Decimal128 | null;

  @Prop(money({ required: false, default: null }))
  sgst: Types.Decimal128 | null;
}

export type FolioLineDocument = HydratedDocument<FolioLine>;
export const FolioLineSchema = buildSchema(FolioLine);

FolioLineSchema.index({ stayId: 1, createdAt: 1 });
// One folio line per entry and per KOT: retries can't double-post.
FolioLineSchema.index(
  { entryId: 1 },
  { unique: true, partialFilterExpression: { ...LIVE, entryId: { $type: 'objectId' } } },
);
FolioLineSchema.index(
  { laundryOrderId: 1 },
  { unique: true, partialFilterExpression: { ...LIVE, laundryOrderId: { $type: 'objectId' } } },
);
FolioLineSchema.index(
  { kotId: 1 },
  { unique: true, partialFilterExpression: { ...LIVE, kotId: { $type: 'objectId' } } },
);
