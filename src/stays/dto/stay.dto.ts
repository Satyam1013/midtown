import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsDefined, IsInt, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { IsAddress, IsBusinessDate, IsCalendarDate, IsClockTime, IsDecimal, IsGstin } from '../../common/dto/common.dto';
import { PaymentMode } from '../../common/enums';
import { MAX_GUESTS, MIN_GUESTS } from '../../config/pricing';

/** Money taken at check-in or check-out. */
export class TakePaymentDto {
  @ApiProperty({ type: String })
  @IsDecimal({ min: '0' })
  amount: string;

  @ApiProperty({ enum: PaymentMode })
  @IsEnum(PaymentMode)
  mode: PaymentMode;

  @ApiProperty({ type: String })
  @IsClockTime()
  time: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  narration?: string;
}

export enum AdjustmentKind {
  /** Reduces the bill. */
  DISCOUNT = 'DISCOUNT',
  /** Adds a half-day charge (late check-out). */
  HALF_DAY = 'HALF_DAY',
  /** Waives a charge. */
  COMPLIMENTARY = 'COMPLIMENTARY',
}

/** DISCOUNT_FLAT, DISCOUNT_PERCENT… are all a discount: `amount` is what comes off. */
const adjustmentKind = (v: unknown) => {
  if (typeof v !== 'string') return v;
  const k = v.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (k.startsWith('DISCOUNT')) return AdjustmentKind.DISCOUNT;
  if (k.startsWith('COMPLIMENTARY') || k === 'COMP') return AdjustmentKind.COMPLIMENTARY;
  if (k.startsWith('HALF_DAY') || k === 'HALFDAY') return AdjustmentKind.HALF_DAY;
  return k;
};

/** A discount, half day or complimentary item, at check-out or during the stay (PATCH /stays/:id). */
export class CheckoutAdjustmentDto {
  /** DISCOUNT (also DISCOUNT_FLAT, DISCOUNT_PERCENT), HALF_DAY or COMPLIMENTARY. */
  @ApiProperty({ enum: [...Object.values(AdjustmentKind), 'DISCOUNT_FLAT', 'DISCOUNT_PERCENT'] })
  @Transform(({ value }) => adjustmentKind(value))
  @IsEnum(AdjustmentKind, { message: 'kind must be DISCOUNT (or DISCOUNT_FLAT / DISCOUNT_PERCENT), HALF_DAY or COMPLIMENTARY' })
  kind: AdjustmentKind;

  /** What the app entered (a percentage or flat value); stored for the record. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(20)
  value?: string;

  /** The part of the bill it applies to; ALL (any case) is the whole bill. A half day is always on the stay. */
  @ApiProperty({ enum: ['STAY', 'FOOD', 'OTHER', 'ALL'] })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['STAY', 'FOOD', 'OTHER', 'ALL'], { message: 'section must be stay, food, other or all' })
  section: 'STAY' | 'FOOD' | 'OTHER' | 'ALL';

  /** How much the balance changes, as entered (GST is not added to or taken out of it). Always positive; the kind decides the direction. */
  @ApiProperty({ type: String })
  @IsDecimal({ positive: true })
  amount: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(200)
  reason?: string;

  /** Accepted for the record (audit); the open business day is used. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;
}

export class SplitPaymentDto {
  @ApiProperty({ enum: PaymentMode })
  @IsEnum(PaymentMode)
  mode: PaymentMode;

  @ApiProperty({ type: String })
  @IsDecimal({ positive: true })
  amount: string;

  /** Defaults to the check-out's time. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  narration?: string;
}

export class CheckInDto {
  /** Optional with a bookingId that holds a room: that room is used. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsMongoId()
  roomId?: string;

  @ApiProperty({ type: String })
  @IsString() @IsNotEmpty() @MaxLength(100)
  guestName: string;

  /** A returning customer picked from lookup. Without it the phone finds or creates one. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsMongoId()
  customerId?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(20)
  phone?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsString() @MaxLength(30)
  vehicle?: string | null;

  /** Stored on the stay; a non-empty value is also saved to the customer's profile. */
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 500 })
  @IsAddress()
  guestAddress?: string | null;

  /** Uppercased. Stored on the stay; a non-empty value is also saved to the customer's profile. */
  @ApiPropertyOptional({ type: String, nullable: true, example: '27ABCDE1234F1Z5' })
  @IsGstin()
  guestGstin?: string | null;

  /** Defaults to the current date in the hotel's timezone. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  checkOut?: string;

  @ApiPropertyOptional({ type: Number })
  @IsOptional() @IsInt() @Min(1)
  nights?: number;

  /** 1–4, default 1. Decides the rate. */
  @ApiPropertyOptional({ type: Number })
  @IsOptional() @IsInt() @Min(MIN_GUESTS) @Max(MAX_GUESTS)
  guests?: number;

  /** Accepted for compatibility and ignored: the server works the rate out. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  rate?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsMongoId()
  bookingId?: string | null;

  /** Advance taken at check-in; posted with the check-in, on the open business day. */
  @ApiPropertyOptional({ type: TakePaymentDto })
  @IsOptional() @ValidateNested() @Type(() => TakePaymentDto)
  advance?: TakePaymentDto;

  /** Check-in date as stamped (YYYY-MM-DD). Without businessDate it is also the date nights count from. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsCalendarDate()
  checkInDate?: string;

  /** Check-in time, HH:mm hotel time; defaults to now. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  checkInTime?: string;

  /** Planned check-out time, HH:mm. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  checkOutTime?: string;

  /** Group check-in from the admin app: total guests across the group's rooms. Accepted and ignored; each room is priced on its own `guests`. */
  @ApiPropertyOptional({ type: Number })
  @IsOptional() @IsInt() @Min(1) @Max(200)
  groupSize?: number;

  /** Group check-in from the admin app: marks the lead room. Accepted and ignored. */
  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  isGroupPrimary?: boolean;
}

export enum StayPaymentKind {
  ADVANCE = 'ADVANCE',
  PART_PAYMENT = 'PART_PAYMENT',
  REFUND = 'REFUND',
}

export class StayPaymentDto {
  @ApiProperty({ enum: StayPaymentKind })
  @IsEnum(StayPaymentKind)
  kind: StayPaymentKind;

  @ApiProperty({ type: String })
  @IsDecimal({ positive: true })
  amount: string;

  @ApiProperty({ enum: PaymentMode })
  @IsEnum(PaymentMode)
  mode: PaymentMode;

  /** Ignored: payments always go to the open business day. Accepted for older apps. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiProperty({ type: String })
  @IsClockTime()
  time: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  narration?: string;
}


export class UpdateStayDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(100)
  guestName?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(20)
  phone?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsString() @MaxLength(30)
  vehicle?: string | null;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  checkOut?: string;

  /** Stamp only: changes no nights, money or folio. null clears it (falls back to the check-in date). */
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsCalendarDate()
  checkInDate?: string | null;

  /** Stamp only. null clears it. */
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsClockTime()
  checkInTime?: string | null;

  /** Planned check-out time; stamp only. null clears it. */
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsClockTime()
  checkOutTime?: string | null;

  /** New guest count. Only nights from businessDate onwards are repriced. */
  @ApiPropertyOptional({ type: Number })
  @IsOptional() @IsInt() @Min(MIN_GUESTS) @Max(MAX_GUESTS)
  guests?: number;

  /** The date a guest-count change takes effect; defaults to today. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: StayPaymentDto })
  @IsOptional() @ValidateNested() @Type(() => StayPaymentDto)
  payment?: StayPaymentDto;

  /** Discounts (and half day, complimentary) during the stay: the balance changes at once, by exactly `amount`. */
  @ApiPropertyOptional({ type: [CheckoutAdjustmentDto] })
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => CheckoutAdjustmentDto)
  adjustments?: CheckoutAdjustmentDto[];

  /** The day the guest leaves; the same as checkOut (used when checkOut is absent). */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsCalendarDate()
  checkOutDate?: string;

  /** "Bill N nights only": the stay is being shortened before check-out; billedNights may not be more than now. */
  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  earlyCheckout?: boolean;

  /** The nights the app expects to bill; checked against check-out − arrival (400 if different). */
  @ApiPropertyOptional({ type: Number })
  @IsOptional() @IsInt() @Min(1) @Max(365)
  billedNights?: number;
}

export const INVOICE_TYPES = ['GENERATED', 'MANUAL', 'NONE'] as const;
export const INVOICE_DOCUMENTS = ['combined', 'stay', 'food', 'other', 'separate'] as const;
const money2 = { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false };

/** One line of the bill as issued. Numbers; amount is before GST (negative for a discount). */
export class IssuedLineDto {
  @ApiProperty() @IsString() @MaxLength(300)
  description: string;

  @ApiProperty() @IsNumber(money2) @Min(0) @Max(100000)
  qty: number;

  @ApiProperty() @IsNumber(money2) @Min(-100000000) @Max(100000000)
  rate: number;

  @ApiProperty() @IsNumber(money2) @Min(-100000000) @Max(100000000)
  amount: number;

  /** The line's own GST rate, when it differs from the section's. */
  @ApiPropertyOptional() @IsOptional() @IsNumber(money2) @Min(0) @Max(100)
  gstRate?: number;
}

export class IssuedSectionDto {
  @ApiProperty({ enum: ['stay', 'food', 'other'] }) @IsIn(['stay', 'food', 'other'])
  key: 'stay' | 'food' | 'other';

  @ApiProperty() @IsNumber(money2) @Min(0) @Max(100)
  gstRate: number;

  @ApiProperty({ type: [IssuedLineDto] })
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => IssuedLineDto)
  lines: IssuedLineDto[];
}

/**
 * The bill chosen on the check-out sheet. `generate` decides whether the stay gets an
 * invoice number; type, documents and sections are only a record of what was printed
 * and never change money figures.
 */
export class CheckoutInvoiceDto {
  @ApiProperty() @IsBoolean()
  generate: boolean;

  @ApiProperty({ enum: INVOICE_TYPES }) @IsIn(INVOICE_TYPES)
  type: (typeof INVOICE_TYPES)[number];

  @ApiProperty({ enum: INVOICE_DOCUMENTS, isArray: true })
  @IsArray() @ArrayMaxSize(5) @IsIn(INVOICE_DOCUMENTS, { each: true })
  documents: (typeof INVOICE_DOCUMENTS)[number][];

  @ApiProperty({ type: [IssuedSectionDto] })
  @IsArray() @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => IssuedSectionDto)
  sections: IssuedSectionDto[];
}

export class CheckOutDto {
  /** Ignored: checkout always posts to the open business day. Accepted for older apps. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  /** Money received at checkout. Anything still owed is recorded as the shortfall. */
  @ApiPropertyOptional({ type: TakePaymentDto })
  @IsOptional() @ValidateNested() @Type(() => TakePaymentDto)
  payment?: TakePaymentDto;

  /** Split payment: one register line per row, all in the checkout's transaction. Use instead of `payment`. */
  @ApiPropertyOptional({ type: [SplitPaymentDto] })
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => SplitPaymentDto)
  payments?: SplitPaymentDto[];

  /** Final check-in stamp, as confirmed by staff. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsCalendarDate()
  checkInDate?: string;

  /** Final check-in time. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  checkInTime?: string;

  /** Actual check-out date; defaults to today. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsCalendarDate()
  checkOutDate?: string;

  /** Actual check-out time; defaults to `time`, else now. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  checkOutTime?: string;

  /** Clock time of the check-out; defaults to the first payment's time, else now. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;

  /** What the user typed; shown on the one register row for this check-out. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  narration?: string;

  /** Discounts, half-day charges, complimentary items: applied to the folio first, in the same transaction. */
  @ApiPropertyOptional({ type: [CheckoutAdjustmentDto] })
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => CheckoutAdjustmentDto)
  adjustments?: CheckoutAdjustmentDto[];

  /**
   * The bill chosen on the check-out sheet. Missing (older apps): as before, the stay
   * keeps any number it has or gets the next one. Sent: a number only when `generate`.
   */
  @ApiPropertyOptional({ type: CheckoutInvoiceDto })
  @IsOptional() @ValidateNested() @Type(() => CheckoutInvoiceDto)
  invoice?: CheckoutInvoiceDto;

  /** Moves this much of the unpaid balance onto the customer's credit (udhaar) instead of leaving a shortfall. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  creditAmount?: string;
}

export class ShiftRoomDto {
  /** The guest's ROOM_SHIFT request, closed as DONE by the shift. Omit for a shift the manager starts. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsMongoId()
  requestId?: string;

  @ApiProperty({ type: String })
  @IsMongoId()
  toRoomId: string;

  @ApiProperty({ type: Number })
  @IsInt() @Min(MIN_GUESTS) @Max(MAX_GUESTS)
  guests: number;

  /** Accepted and ignored: the new rate comes from the target room. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  rate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  reason?: string;

  @ApiProperty({ type: String })
  @IsBusinessDate()
  businessDate: string;

  @ApiProperty({ type: String })
  @IsClockTime()
  time: string;
}

export class AddGuestDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(100)
  name?: string;

  /** Finds or creates the guest's customer, as at check-in. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(20)
  phone?: string;

  /** An existing customer picked from search; no new customer is created. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsMongoId()
  customerId?: string;

  /** The new total number of guests (2–4). */
  @ApiProperty({ type: Number })
  @IsInt() @Min(2)
  guests: number;

  /** Accepted and ignored: the server works the rate out. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  rate?: string;

  /** The date the guest joins; defaults to the open business day. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;
}

export class SectionAmountsDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ min: '0' })
  stay?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ min: '0' })
  food?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ min: '0' })
  other?: string;
}

export class BillPrintDto {
  @ApiProperty({ enum: ['MANUAL', 'GENERATED'] })
  @IsIn(['MANUAL', 'GENERATED'])
  type: 'MANUAL' | 'GENERATED';

  @ApiProperty({ enum: ['combined', 'stay', 'food', 'other', 'separate'] })
  @IsIn(['combined', 'stay', 'food', 'other', 'separate'])
  which: 'combined' | 'stay' | 'food' | 'other' | 'separate';

  @ApiProperty({ type: SectionAmountsDto })
  @ValidateNested() @Type(() => SectionAmountsDto)
  amounts: SectionAmountsDto;

  @ApiProperty({ type: SectionAmountsDto })
  @ValidateNested() @Type(() => SectionAmountsDto)
  actualAmounts: SectionAmountsDto;
}

/** One rate per bill section: a percentage of total GST, 0–100, up to 2 decimals. */
export class BillTaxRatesDto {
  @ApiProperty({ type: Number, example: 5 })
  @IsDefined() @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0) @Max(100)
  stay: number;

  @ApiProperty({ type: Number, example: 5 })
  @IsDefined() @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0) @Max(100)
  food: number;

  @ApiProperty({ type: Number, example: 18 })
  @IsDefined() @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0) @Max(100)
  other: number;
}

export class BillTaxDto {
  @ApiProperty({ type: BillTaxRatesDto })
  @IsDefined() @ValidateNested() @Type(() => BillTaxRatesDto)
  rates: BillTaxRatesDto;
}

export class RemoveGuestDto {
  /** The added guest who is leaving (from currentStay.additionalGuests). Without it only the count drops. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsMongoId()
  guestId?: string;

  /** The new total: the current count minus one, at least 1. */
  @ApiProperty({ type: Number })
  @IsInt() @Min(MIN_GUESTS) @Max(MAX_GUESTS)
  guests: number;

  /** The nightly rate the app worked out; refused if it isn't the server's. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  rate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  reason?: string;

  /** The date the guest leaves; nights from it on are repriced. Defaults to the open business day. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsCalendarDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;
}

export class VoidStayDto {
  /** Why the stay is being removed; kept in the audit log. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  reason?: string;
}
