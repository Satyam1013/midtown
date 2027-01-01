import { MAX_GUESTS } from '../../config/pricing';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { businessDate, buildSchema, LIVE, money, ref } from '../../database/build-schema';

export enum StayStatus {
  IN_HOUSE = 'IN_HOUSE',
  CHECKED_OUT = 'CHECKED_OUT',
  /** Voided by DELETE /stays/:id: created by mistake. Also soft-deleted. */
  CANCELLED = 'CANCELLED',
}

/**
 * One stretch of the stay in one room at one rate. A guest-count change or a
 * room shift closes the current segment and opens the next, so earlier
 * nights keep the price they were charged at.
 */
@Schema({ _id: true })
export class RoomCharge {
  @Prop({ required: true })
  label: string;

  @Prop(ref('Room'))
  roomId: Types.ObjectId;

  @Prop({ required: true })
  roomNumber: string;

  @Prop({ required: true, min: 1, max: MAX_GUESTS })
  guests: number;

  @Prop(money())
  rate: Types.Decimal128;

  @Prop({ required: true, min: 0 })
  nights: number;

  /** The TARIFF folio line billing this segment (rate × nights + GST). */
  @Prop(ref('FolioLine', { required: false }))
  folioLineId: Types.ObjectId | null;

  /** GST slab applied to this segment. */
  @Prop({ type: Number, default: null })
  gstPct: number | null;
}
export const RoomChargeSchema = SchemaFactory.createForClass(RoomCharge);

@Schema({ collection: 'stays', timestamps: true })
export class Stay {
  @Prop(ref('Room'))
  roomId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  guestName: string;

  /** Guest OTP login matches against this, so it is stored normalized (digits only). */
  @Prop({ type: String, trim: true, default: '' })
  phone: string;

  @Prop({ type: String, trim: true, default: null })
  vehicle: string | null;

  /** As given at check-in: a snapshot, so later profile edits don't change old stays or bills. */
  @Prop({ type: String, trim: true, default: null })
  guestAddress: string | null;

  /** As given at check-in, uppercase. Informational: it changes no tax amount. */
  @Prop({ type: String, trim: true, default: null })
  guestGstin: string | null;

  // 'YYYY-MM-DD'. The front-ends slice these to 10 characters; a UTC timestamp
  // would show the previous day for anything before 05:30 IST.
  @Prop(businessDate())
  checkIn: string;

  /** Planned end of stay, 'YYYY-MM-DD'. Drives nights and room holds. */
  @Prop(businessDate())
  checkOut: string;

  // Stamps as staff confirmed them, local hotel time (HH:mm, never UTC). They
  // don't drive nights, holds or money: checkIn / checkOut above do. Null on
  // older stays; reads fall back to checkIn and the creation time.
  /** Check-in date as stamped; null means checkIn. */
  @Prop({ type: String, default: null })
  checkInDate: string | null;

  @Prop({ type: String, default: null })
  checkInTime: string | null;

  /** Actual departure date, set at check-out. While in house the planned checkOut is shown. */
  @Prop({ type: String, default: null })
  checkOutDate: string | null;

  /** Planned departure time while in house; the actual one once checked out. */
  @Prop({ type: String, default: null })
  checkOutTime: string | null;

  /** Nights billed. Shortened by an early check-out (then bookedNights keeps the original). */
  @Prop({ required: true, min: 1 })
  nights: number;

  /** Nights before the first shortening; null when the stay was never shortened. Never overwritten. */
  @Prop({ type: Number, default: null })
  bookedNights: number | null;

  /** Planned check-out before the first shortening; null when never shortened. Never overwritten. */
  @Prop({ type: String, default: null })
  bookedCheckOutDate: string | null;

  /** Current nightly rate, before GST (the last segment's). */
  @Prop(money())
  rate: Types.Decimal128;

  /** Current number of guests, 1–4. */
  @Prop({ required: true, min: 1, max: MAX_GUESTS, default: 1 })
  guests: number;

  /** In order; nights add up to `nights`. Empty on stays from before segments. */
  @Prop({ type: [RoomChargeSchema], default: [] })
  roomCharges: RoomCharge[];

  @Prop({ type: String, enum: Object.values(StayStatus), default: StayStatus.IN_HOUSE })
  status: StayStatus;

  /** Actual check-out time. Guest tokens for this stay are dead once set. */
  @Prop({ type: Date, default: null })
  checkedOutAt: Date | null;

  @Prop(ref('Booking', { required: false }))
  bookingId: Types.ObjectId | null;

  /** GST mode fixed at check-in. Null on older stays, which keep 12% on top. */
  @Prop({ type: { inclusive: { type: Boolean, required: true } }, default: null, _id: false })
  gst: { inclusive: boolean } | null;

  /**
   * Invoice number, MTH-000001 onwards: given once, when the bill is first printed
   * at check-out only (older stays may have one from POST /stays/:id/invoice-number), never reused.
   */
  @Prop({ type: String, default: null })
  invoiceNo: string | null;

  /** When and how the invoice number was given: PRINT (POST /stays/:id/invoice-number) or CHECKOUT. */
  @Prop({ type: Date, default: null })
  invoiceNoAt: Date | null;

  @Prop({ type: String, enum: ['PRINT', 'CHECKOUT', null], default: null })
  invoiceNoSource: 'PRINT' | 'CHECKOUT' | null;

  /** Set when a stay with an invoice number is deleted: the number stays cancelled, never reused. */
  @Prop({ type: Date, default: null })
  invoiceCancelledAt: Date | null;

  @Prop({ type: Types.ObjectId, default: null })
  invoiceCancelledByUserId: Types.ObjectId | null;

  /**
   * Numbers this stay held and lost: given before check-out by the old print buttons and
   * replaced at a check-out that chose its bill. Cancelled for good, never given again.
   */
  @Prop({
    type: [{ invoiceNo: { type: String, required: true }, cancelledAt: { type: Date, required: true }, cancelledByUserId: { type: Types.ObjectId, required: true }, reason: { type: String, default: '' }, _id: false }],
    default: [],
  })
  cancelledInvoiceNos: { invoiceNo: string; cancelledAt: Date; cancelledByUserId: Types.ObjectId; reason: string }[];

  /** Sequential bill number, e.g. MTH/2026-27/00123, given once at check-out. */
  @Prop({ type: String, default: null })
  billNo: string | null;

  @Prop({ type: String, default: null })
  billDate: string | null;

  /** The main guest. Null only on stays from before customers, until migrated. */
  @Prop(ref('Customer', { required: false }))
  customerId: Types.ObjectId | null;

  /** Voided stays only: who voided it and why. */
  @Prop(ref('User', { required: false }))
  deletedByUserId: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  voidReason: string | null;

  /**
   * GST rates (% of total GST, split half CGST and half SGST) the manager fixed
   * for this stay's bill, per section. Null: the rates charged on each line.
   * Only the bill's tax breakup uses them; folio, payments and cash never change.
   */
  @Prop({
    type: {
      stay: { type: Number, required: true },
      food: { type: Number, required: true },
      other: { type: Number, required: true },
      updatedBy: { type: Types.ObjectId, ref: 'User', required: true },
      updatedAt: { type: Date, required: true },
    },
    default: null,
    _id: false,
  })
  billTax: BillTaxRates | null;
}

export interface BillTaxRates {
  stay: number;
  food: number;
  other: number;
  updatedBy: Types.ObjectId;
  updatedAt: Date;
}

export type StayDocument = HydratedDocument<Stay>;
export const StaySchema = buildSchema(Stay);
StaySchema.index({ customerId: 1, checkIn: -1 });
StaySchema.index({ billNo: 1 }, { unique: true, name: 'one_bill_number', partialFilterExpression: { billNo: { $type: 'string' } } });
// Deleted stays keep their number too, so it can never be given again.
StaySchema.index({ invoiceNo: 1 }, { unique: true, name: 'one_invoice_number', partialFilterExpression: { invoiceNo: { $type: 'string' } } });

// At most one live in-house stay per room.
StaySchema.index(
  { roomId: 1 },
  { unique: true, partialFilterExpression: { ...LIVE, status: StayStatus.IN_HOUSE }, name: 'one_in_house_stay_per_room' },
);
StaySchema.index({ roomId: 1, checkIn: -1 });
StaySchema.index({ status: 1, checkIn: -1 });
StaySchema.index({ phone: 1 });
StaySchema.index({ checkIn: 1 }); // date-range reports
