import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsEnum, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { IsBusinessDate, IsClockTime, IsDecimal, PageQueryDto } from '../../common/dto/common.dto';
import { PaymentMode } from '../../common/enums';
import { KotBillTo, KotStatus } from '../schemas/kot.schema';

export class KotItemDto {
  @IsMongoId()
  @ApiProperty({ type: String })
  menuItemId: string;

  @IsInt() @Min(1) @Max(100)
  @ApiProperty({ type: Number })
  qty: number;

  @IsOptional() @IsString() @MaxLength(200)
  @ApiPropertyOptional({ type: String })
  note?: string;
}

export class CreateKotDto {
  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  stayId?: string | null;

  @IsOptional() @IsString() @MaxLength(50)
  @ApiPropertyOptional({ type: String, nullable: true })
  tableLabel?: string | null;

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => KotItemDto)
  @ApiProperty({ type: [KotItemDto] })
  items: KotItemDto[];

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  waiterId?: string | null;

  @IsEnum(KotBillTo)
  @ApiProperty({ enum: KotBillTo })
  billTo: KotBillTo;

  @IsOptional() @IsString() @MaxLength(300)
  @ApiPropertyOptional({ type: String })
  note?: string;
}

export class GuestOrderDto {
  /** The room to deliver to and, with billTo ROOM, to charge. Must be checked in. */
  @IsMongoId()
  @ApiProperty({ type: String })
  stayId: string;

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => KotItemDto)
  @ApiProperty({ type: [KotItemDto] })
  items: KotItemDto[];

  @IsEnum(KotBillTo)
  @ApiProperty({ enum: KotBillTo })
  billTo: KotBillTo;

  @IsOptional() @IsString() @MaxLength(300)
  @ApiPropertyOptional({ type: String })
  note?: string;
}

export class SetKotStatusDto {
  @IsEnum(KotStatus)
  @ApiProperty({ enum: KotStatus })
  status: KotStatus;
}

export class KotQueryDto extends PageQueryDto {
  @IsOptional() @IsEnum(KotStatus)
  @ApiPropertyOptional({ enum: KotStatus })
  status?: KotStatus;

  /** Business date; defaults to the open business day (else today). Not applied when only stayId is given (ADMIN). */
  @IsOptional() @IsBusinessDate()
  @ApiPropertyOptional({ type: String })
  date?: string;

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String })
  stayId?: string;
}

/** How a restaurant bill is paid: shared by POST /bills/settle and POST /bills. */
export class BillPaymentDto {
  @IsEnum(PaymentMode)
  @ApiProperty({ enum: PaymentMode })
  mode: PaymentMode;

  /** Ignored: postings always go to the open business day. Accepted for older apps. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @IsClockTime()
  @ApiProperty({ type: String })
  time: string;

  /**
   * Money actually taken, when it differs from the menu total. It is what the register
   * gets; the difference is kept as a discount (less) or an extra charge (more).
   * Omitted: the menu total.
   */
  @IsOptional() @IsDecimal({ positive: true }, { message: 'amount must be more than 0, with at most 2 decimals' })
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amount must be more than 0, with at most 2 decimals' })
  @ApiPropertyOptional({ type: String, example: '400.00' })
  amount?: string;

  /** Customer name for the register line; else the table, else the room's guest. */
  @IsOptional() @IsString() @MaxLength(100)
  @ApiPropertyOptional({ type: String })
  customerName?: string;
}

export class SettleBillDto extends BillPaymentDto {
  @IsArray() @ArrayMinSize(1) @IsMongoId({ each: true })
  @ApiProperty({ type: [String] })
  kotIds: string[];
}

/** POST /bills: a pay-now order placed and settled together, in one transaction. */
export class CreateBillDto extends BillPaymentDto {
  /** The app's unique id for this bill (e.g. a UUID). Sending it again returns the first bill. */
  @IsOptional() @IsString() @Matches(/^[\w-]{8,100}$/, { message: 'requestId must be 8–100 letters, digits, - or _' })
  @ApiPropertyOptional({ type: String, example: '3f6c2a7e-8a1b-4c55-9d0e-2b7f1c9a4e10', description: 'Required, here or as an Idempotency-Key header' })
  requestId?: string;

  @IsOptional() @IsString() @MaxLength(50)
  @ApiPropertyOptional({ type: String, nullable: true })
  tableLabel?: string | null;

  /** Room service paid on delivery. */
  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  stayId?: string | null;

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => KotItemDto)
  @ApiProperty({ type: [KotItemDto] })
  items: KotItemDto[];

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  waiterId?: string | null;

  @IsOptional() @IsString() @MaxLength(300)
  @ApiPropertyOptional({ type: String })
  note?: string;
}
