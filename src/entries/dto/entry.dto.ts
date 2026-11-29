import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsMongoId, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { IsBusinessDate, IsCalendarDate, IsClockTime, IsDecimal } from '../../common/dto/common.dto';
import { DebitCredit, PaymentMode } from '../../common/enums';

export class CreateEntryDto {
  /** Ignored: postings always go to the open business day. Accepted for older apps. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @IsClockTime()
  @ApiProperty({ type: String })
  time: string;

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  roomId?: string | null;

  @IsOptional() @IsString() @MaxLength(100)
  @ApiPropertyOptional({ type: String })
  guestName?: string;

  @IsOptional() @IsString() @MaxLength(20)
  @ApiPropertyOptional({ type: String, nullable: true })
  phone?: string | null;

  @IsOptional() @IsString() @MaxLength(30)
  @ApiPropertyOptional({ type: String, nullable: true })
  vehicle?: string | null;

  @IsString() @IsNotEmpty() @MaxLength(50)
  @ApiProperty({ type: String })
  type: string;

  /** Required, except for a Withdraw (BANK by default). */
  @IsOptional() @IsEnum(PaymentMode)
  @ApiProperty({ enum: PaymentMode })
  mode: PaymentMode;

  /** Required, except for a Withdraw (always DEBIT). */
  @IsOptional() @IsEnum(DebitCredit)
  @ApiProperty({ enum: DebitCredit })
  dc: DebitCredit;

  @IsDecimal({ min: '0' })
  @ApiProperty({ type: String })
  amount: string;

  @IsOptional() @IsString() @MaxLength(300)
  @ApiPropertyOptional({ type: String })
  narration?: string;

  /** Stamps stored on this line only; they never change a stay or the duplicate check. null clears on PATCH. */
  @IsOptional() @IsCalendarDate()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkInDate?: string | null;

  @IsOptional() @IsClockTime()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkInTime?: string | null;

  @IsOptional() @IsCalendarDate()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkOutDate?: string | null;

  @IsOptional() @IsClockTime()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkOutTime?: string | null;
}

export class UpdateEntryDto {
  @IsOptional() @IsClockTime()
  @ApiPropertyOptional({ type: String })
  time?: string;

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  roomId?: string | null;

  @IsOptional() @IsString() @MaxLength(100)
  @ApiPropertyOptional({ type: String })
  guestName?: string;

  @IsOptional() @IsString() @MaxLength(20)
  @ApiPropertyOptional({ type: String, nullable: true })
  phone?: string | null;

  @IsOptional() @IsString() @MaxLength(30)
  @ApiPropertyOptional({ type: String, nullable: true })
  vehicle?: string | null;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(50)
  @ApiPropertyOptional({ type: String })
  type?: string;

  @IsOptional() @IsEnum(PaymentMode)
  @ApiPropertyOptional({ enum: PaymentMode })
  mode?: PaymentMode;

  @IsOptional() @IsEnum(DebitCredit)
  @ApiPropertyOptional({ enum: DebitCredit })
  dc?: DebitCredit;

  @IsOptional() @IsDecimal({ min: '0' })
  @ApiPropertyOptional({ type: String })
  amount?: string;

  @IsOptional() @IsString() @MaxLength(300)
  @ApiPropertyOptional({ type: String })
  narration?: string;

  /** Stamps stored on this line only; they never change a stay or the duplicate check. null clears on PATCH. */
  @IsOptional() @IsCalendarDate()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkInDate?: string | null;

  @IsOptional() @IsClockTime()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkInTime?: string | null;

  @IsOptional() @IsCalendarDate()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkOutDate?: string | null;

  @IsOptional() @IsClockTime()
  @ApiPropertyOptional({ type: String, nullable: true })
  checkOutTime?: string | null;
}

/** The entry type for money withdrawn from the business. Compared without case. */
export const WITHDRAW_TYPE = 'Withdraw';
export const isWithdraw = (type: string | null | undefined) => (type ?? '').trim().toLowerCase() === 'withdraw';
