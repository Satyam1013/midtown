import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { buildSchema, money, ref } from '../../database/build-schema';

export enum KotStatus {
  /** Just placed; the kitchen hasn't started. Apps may show it as PREPARING. */
  PLACED = 'PLACED',
  PREPARING = 'PREPARING',
  READY = 'READY',
  /** Room service on its way (kitchen and guest apps). */
  ON_THE_WAY = 'ON_THE_WAY',
  SERVED = 'SERVED',
  /** Final. A ROOM KOT's folio charge is removed; never counted in sales or reports. */
  CANCELLED = 'CANCELLED',
}

export enum KotBillTo {
  ROOM = 'ROOM',
  PAY_NOW = 'PAY_NOW',
}

export enum KotSource {
  FRONT_DESK = 'FRONT_DESK',
  GUEST_APP = 'GUEST_APP',
}

// Snapshot of a menu line at order time; later menu price changes don't
// alter an existing KOT.
@Schema({ _id: false })
export class KotItem {
  @Prop(ref('MenuItem', { required: false }))
  menuItemId: Types.ObjectId | null;

  @Prop({ required: true })
  name: string;

  @Prop(money())
  price: Types.Decimal128;

  /** The menu category when ordered; '' on lines from before it was stored, until migrated. */
  @Prop({ type: String, default: '' })
  category: string;

  @Prop({ required: true, min: 1 })
  qty: number;

  @Prop({ type: String, default: '' })
  note: string;
}
export const KotItemSchema = SchemaFactory.createForClass(KotItem);

@Schema({ _id: false })
export class KotSettlement {
  /** The register line. */
  @Prop(ref('DayRegisterEntry'))
  entryId: Types.ObjectId;

  /** Money received for the whole bill, as posted to the register. */
  @Prop(money())
  amount: Types.Decimal128;

  /** Σ of the bill's KOT totals (menu prices). */
  @Prop(money())
  menuTotal: Types.Decimal128;

  /** amount − menuTotal: negative is a discount, positive an extra charge, 0 none. */
  @Prop(money())
  difference: Types.Decimal128;

  @Prop({ type: String, enum: ['NONE', 'DISCOUNT', 'EXTRA_CHARGE'], required: true })
  adjustment: 'NONE' | 'DISCOUNT' | 'EXTRA_CHARGE';

  @Prop({ type: String, required: true })
  mode: string;

  @Prop({ type: String, required: true })
  businessDate: string;

  @Prop({ type: String, required: true })
  time: string;

  /** Who the bill is for, as on the register line. */
  @Prop({ type: String, default: '' })
  name: string;

  @Prop({ type: [Number], default: [] })
  kotNumbers: number[];
}
export const KotSettlementSchema = SchemaFactory.createForClass(KotSettlement);

@Schema({ collection: 'kots', timestamps: true })
export class Kot {
  /** Running KOT number shown on the kitchen ticket. */
  @Prop({ required: true, min: 1 })
  number: number;

  /** The business day the order was placed on (the open day, else the hotel's calendar date). */
  @Prop({ type: String, default: null, match: /^\d{4}-\d{2}-\d{2}$/ })
  businessDate: string | null;

  @Prop(ref('Stay', { required: false }))
  stayId: Types.ObjectId | null;

  @Prop({ type: String, trim: true, default: null })
  tableLabel: string | null;

  @Prop({ type: [KotItemSchema], required: true })
  items: KotItem[];

  /** Sum of items before GST. */
  @Prop(money())
  taxable: Types.Decimal128;

  @Prop(money())
  cgst: Types.Decimal128;

  @Prop(money())
  sgst: Types.Decimal128;

  /** taxable + cgst + sgst, computed server-side. */
  @Prop(money())
  total: Types.Decimal128;

  @Prop(ref('Staff', { required: false }))
  waiterId: Types.ObjectId | null;

  @Prop({ type: String, enum: Object.values(KotStatus), default: KotStatus.PLACED })
  status: KotStatus;

  @Prop({ type: String, required: true, enum: Object.values(KotBillTo) })
  billTo: KotBillTo;

  @Prop({ type: String, required: true, enum: Object.values(KotSource) })
  source: KotSource;

  @Prop({ type: String, default: '' })
  note: string;

  /** PAY_NOW KOTs: set when settled through POST /bills/settle or POST /bills. */
  @Prop({ type: Date, default: null })
  settledAt: Date | null;

  /** What was actually taken for the bill this KOT was settled in (the same on every KOT of that bill). */
  @Prop({ type: KotSettlementSchema, default: null })
  settlement: KotSettlement | null;

  /** POST /bills: the app's request id, so a retried request returns the first bill instead of a second one. */
  @Prop({ type: String, default: null })
  requestId: string | null;
}

export type KotDocument = HydratedDocument<Kot>;
export const KotSchema = buildSchema(Kot);

KotSchema.index({ number: 1 }, { unique: true });
KotSchema.index({ status: 1, createdAt: 1 }); // kitchen queue
KotSchema.index({ stayId: 1, createdAt: -1 }); // guest order tracker
KotSchema.index({ createdAt: -1 });
KotSchema.index({ businessDate: 1, createdAt: -1 }); // daily list and date-range reports
KotSchema.index({ requestId: 1 }, { unique: true, name: 'one_bill_per_request', partialFilterExpression: { requestId: { $type: 'string' } } });
