import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { DebitCredit, PaymentMode } from '../../common/enums';
import { businessDate, buildSchema, LIVE, money, ref } from '../../database/build-schema';

/** Where a register line came from. Only MANUAL lines are edited through /entries. */
export enum EntrySource {
  MANUAL = 'MANUAL',
  CHECKIN = 'CHECKIN',
  CHECKOUT = 'CHECKOUT',
  STAY_PAYMENT = 'STAY_PAYMENT',
  RESTAURANT = 'RESTAURANT',
  ROOM_SERVICE = 'ROOM_SERVICE',
  ONLINE = 'ONLINE',
  REQUEST = 'REQUEST',
  REFUND = 'REFUND',
  /** A customer paying off credit (udhaar). */
  CUSTOMER_CREDIT = 'CUSTOMER_CREDIT',
  /** Paying a vendor for an expense bought on credit. */
  EXPENSE_PAYMENT = 'EXPENSE_PAYMENT',
  /** Money taken out of the business (type "Withdraw"): a DEBIT, not an expense. Edited through /entries. */
  WITHDRAW = 'WITHDRAW',
  /** A laundry order paid at delivery (type "Laundry"). */
  LAUNDRY = 'LAUNDRY',
  OTHER = 'OTHER',
}

@Schema({ collection: 'day_register_entries', timestamps: true })
export class DayRegisterEntry {
  @Prop(businessDate())
  businessDate: string;

  /** Wall-clock time of the entry, 'HH:mm', as shown in the register. */
  @Prop({ required: true, match: /^\d{2}:\d{2}$/ })
  time: string;

  @Prop(ref('Room', { required: false }))
  roomId: Types.ObjectId | null;

  /** Set when the entry was posted from a stay (advance / part payment / refund). */
  @Prop(ref('Stay', { required: false }))
  stayId: Types.ObjectId | null;

  @Prop({ type: String, trim: true, default: '' })
  guestName: string;

  @Prop({ type: String, trim: true, default: null })
  phone: string | null;

  @Prop({ type: String, trim: true, default: null })
  vehicle: string | null;

  /** Check-in / Check-out / Advance / Part payment / Refund / Other receipt / Restaurant / Expense */
  @Prop({ required: true, trim: true })
  type: string;

  @Prop({ type: String, required: true, enum: Object.values(PaymentMode) })
  mode: PaymentMode;

  @Prop({ type: String, required: true, enum: Object.values(DebitCredit) })
  dc: DebitCredit;

  /** Zero is allowed (a register line with no money yet); never negative. */
  @Prop(money())
  amount: Types.Decimal128;

  @Prop({ type: String, default: '' })
  narration: string;

  /** Check-in / check-out stamps the desk recorded on this line. Information only: they never change the stay. */
  @Prop({ type: String, default: null })
  checkInDate: string | null;

  @Prop({ type: String, default: null })
  checkInTime: string | null;

  @Prop({ type: String, default: null })
  checkOutDate: string | null;

  @Prop({ type: String, default: null })
  checkOutTime: string | null;

  /** The CashTxn this entry produced; null while amount is zero. */
  @Prop(ref('CashTxn', { required: false }))
  txnId: Types.ObjectId | null;

  @Prop(ref('User'))
  createdByUserId: Types.ObjectId;

  /** Null on entries from before sources; derived when read. */
  @Prop({ type: String, enum: [...Object.values(EntrySource), null], default: null })
  source: EntrySource | null;

  /** Set on rows taken at check-out: the register shows the settlement, not each row. */
  @Prop(ref('Settlement', { required: false }))
  settlementId: Types.ObjectId | null;

  /** Covered by the no-duplicate index. False only for split checkout rows. */
  @Prop({ type: Boolean, default: true })
  dupCheck: boolean;

  /** Checkout only: folio balance the guest left unpaid. Never written off silently. */
  @Prop(money({ required: false, default: null }))
  shortfall: Types.Decimal128 | null;

  /** A reversal posted on the open day for an entry on a closed day (a voided stay's payment). */
  @Prop(ref('DayRegisterEntry', { required: false }))
  reversalOf: Types.ObjectId | null;
}

export type DayRegisterEntryDocument = HydratedDocument<DayRegisterEntry>;
export const DayRegisterEntrySchema = buildSchema(DayRegisterEntry);

DayRegisterEntrySchema.index({ businessDate: 1, createdAt: 1 });
DayRegisterEntrySchema.index({ roomId: 1, businessDate: 1 });
DayRegisterEntrySchema.index({ stayId: 1 });
DayRegisterEntrySchema.index({ settlementId: 1 });
DayRegisterEntrySchema.index({ shortfall: 1, businessDate: 1 });
// Database backstop for the "no double entry" rule. The service checks
// first and answers 409 DUPLICATE_ENTRY; this index catches the race where
// two desks submit the same entry at the same moment. Guest name compares
// case-insensitively (collation strength 2).
DayRegisterEntrySchema.index(
  { businessDate: 1, roomId: 1, type: 1, amount: 1, guestName: 1 },
  {
    // v2 adds dupCheck; EntriesModule drops the old `no_duplicate_entry` at startup.
    name: 'no_duplicate_entry_v2',
    unique: true,
    collation: { locale: 'en', strength: 2 },
    partialFilterExpression: { ...LIVE, roomId: { $type: 'objectId' }, amount: { $gt: 0 }, dupCheck: true },
  },
);
