import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { buildSchema, ref } from '../../database/build-schema';

export enum AuditAction {
  ROOM_SHIFT = 'ROOM_SHIFT',
  GUEST_COUNT_CHANGE = 'GUEST_COUNT_CHANGE',
  DAY_START = 'DAY_START',
  DAY_CLOSE = 'DAY_CLOSE',
  DAY_REOPEN = 'DAY_REOPEN',
  OPENING_BALANCE_CHANGE = 'OPENING_BALANCE_CHANGE',
  GUEST_ADDED = 'GUEST_ADDED',
  DOCUMENT_UPLOAD = 'DOCUMENT_UPLOAD',
  DOCUMENT_VIEW = 'DOCUMENT_VIEW',
  DOCUMENT_DELETE = 'DOCUMENT_DELETE',
  CUSTOMER_UPDATE = 'CUSTOMER_UPDATE',
  CUSTOMER_MERGE = 'CUSTOMER_MERGE',
  ROOM_STATUS = 'ROOM_STATUS',
  ROOM_UPDATE = 'ROOM_UPDATE',
  BILL_PRINT = 'BILL_PRINT',
  CUSTOMER_CREDIT = 'CUSTOMER_CREDIT',
  EXPENSE_CREDIT = 'EXPENSE_CREDIT',
  EXPENSE_PAYMENT = 'EXPENSE_PAYMENT',
  STAY_ADJUSTMENT = 'STAY_ADJUSTMENT',
  CHECKOUT = 'CHECKOUT',
  ROOM_DELETE = 'ROOM_DELETE',
  BOOKING_UPDATE = 'BOOKING_UPDATE',
  BOOKING_DELETE = 'BOOKING_DELETE',
  STAY_VOID = 'STAY_VOID',
  EXPENSE_UPDATE = 'EXPENSE_UPDATE',
  EXPENSE_DELETE = 'EXPENSE_DELETE',
  ONLINE_ORDER_STATUS = 'ONLINE_ORDER_STATUS',
  KOT_STATUS = 'KOT_STATUS',
  /** A restaurant bill settled for an amount other than its menu total. */
  KOT_BILL_ADJUSTMENT = 'KOT_BILL_ADJUSTMENT',
  /** A stay was given its invoice number (on print or at check-out). */
  INVOICE_NUMBER = 'INVOICE_NUMBER',
  /** A number given before check-out (old print buttons), cancelled at check-out and never reused. */
  INVOICE_NUMBER_CANCELLED = 'INVOICE_NUMBER_CANCELLED',
  /** The bill chosen at check-out (issued_bills). */
  BILL_ISSUED = 'BILL_ISSUED',
  /** A correction saved to an issued bill (PUT /bills/:stayId): a new version, money untouched. */
  BILL_EDITED = 'BILL_EDITED',
  BOOKING_NO_SHOW = 'BOOKING_NO_SHOW',
  WITHDRAW = 'WITHDRAW',
  LAUNDRY_ORDER = 'LAUNDRY_ORDER',
  STOCK_UPDATE = 'STOCK_UPDATE',
  STOCK_DELETE = 'STOCK_DELETE',
  ATTENDANCE_MARK = 'ATTENDANCE_MARK',
  STAFF_UPDATE = 'STAFF_UPDATE',
  STAFF_DELETE = 'STAFF_DELETE',
  BILL_TAX_UPDATE = 'BILL_TAX_UPDATE',
  STAY_STAMPS_UPDATE = 'STAY_STAMPS_UPDATE',
  ENTRY_STAMPS_UPDATE = 'ENTRY_STAMPS_UPDATE',
  ONLINE_ORDER_UPDATE = 'ONLINE_ORDER_UPDATE',
  GUEST_REMOVED = 'GUEST_REMOVED',
  STAY_EXTENDED = 'STAY_EXTENDED',
  MENU_UPDATE = 'MENU_UPDATE',
  MENU_DELETE = 'MENU_DELETE',
}

@Schema({ collection: 'audit_logs', timestamps: true })
export class AuditLog {
  @Prop({ type: String, required: true, enum: Object.values(AuditAction) })
  action: AuditAction;

  @Prop(ref('Stay', { required: false }))
  stayId: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  businessDate: string | null;

  @Prop(ref('User'))
  userId: Types.ObjectId;

  /** Before/after snapshot; free-form on purpose, since it differs by action. */
  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  details: Record<string, unknown>;
}

export type AuditLogDocument = HydratedDocument<AuditLog>;
export const AuditLogSchema = buildSchema(AuditLog);

AuditLogSchema.index({ stayId: 1, createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });
AuditLogSchema.index({ businessDate: 1, createdAt: -1 });
