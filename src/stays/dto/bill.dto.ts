import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { IsCalendarDate, IsClockTime, IsGstin } from '../../common/dto/common.dto';
import { INVOICE_DOCUMENTS } from './stay.dto';

const money2 = { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false };
const trim = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class BillListQueryDto {
  @ApiProperty({ type: String, example: '2027-01-01' })
  @IsCalendarDate()
  from: string;

  @ApiProperty({ type: String, example: '2027-01-31' })
  @IsCalendarDate()
  to: string;
}

export class BillGuestDto {
  @ApiProperty() @trim @IsString() @IsNotEmpty() @MaxLength(120)
  name: string;

  @ApiProperty() @trim @IsString() @MaxLength(20)
  phone: string;

  @ApiProperty() @trim @IsString() @MaxLength(300)
  address: string;

  /** Empty, or a 15-character GSTIN. */
  @ApiProperty({ required: false }) @IsOptional() @IsGstin()
  gstin?: string | null;
}

/**
 * A bill line. qty and gstRate are zero or more. rate and amount may be negative only
 * for a discount line, which bills built from the charges contain (GET /bills returns them).
 */
export class BillLineDto {
  @ApiProperty() @trim @IsString() @IsNotEmpty({ message: 'Every line needs a description' }) @MaxLength(300)
  description: string;

  @ApiProperty() @IsNumber(money2) @Min(0) @Max(100000)
  qty: number;

  @ApiProperty() @IsNumber(money2) @Min(-100000000) @Max(100000000)
  rate: number;

  @ApiProperty() @IsNumber(money2) @Min(-100000000) @Max(100000000)
  amount: number;

  @ApiProperty({ required: false }) @IsOptional() @IsNumber(money2) @Min(0) @Max(100)
  gstRate?: number;
}

export class BillSectionDto {
  @ApiProperty({ enum: ['stay', 'food', 'other'] }) @IsIn(['stay', 'food', 'other'])
  key: 'stay' | 'food' | 'other';

  @ApiProperty() @IsNumber(money2) @Min(0) @Max(100)
  gstRate: number;

  @ApiProperty({ type: [BillLineDto] })
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => BillLineDto)
  lines: BillLineDto[];
}

/** PUT /bills/:stayId: the corrected bill. The invoice number is not part of it and never changes. */
export class EditBillDto {
  @ApiProperty({ type: BillGuestDto }) @ValidateNested() @Type(() => BillGuestDto)
  guest: BillGuestDto;

  @ApiProperty() @IsInt() @Min(1) @Max(100)
  persons: number;

  @ApiProperty() @IsCalendarDate()
  checkInDate: string;

  @ApiProperty() @IsClockTime()
  checkInTime: string;

  @ApiProperty() @IsCalendarDate()
  checkOutDate: string;

  @ApiProperty() @IsClockTime()
  checkOutTime: string;

  @ApiProperty({ enum: INVOICE_DOCUMENTS, isArray: true })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5) @IsIn(INVOICE_DOCUMENTS, { each: true })
  documents: (typeof INVOICE_DOCUMENTS)[number][];

  @ApiProperty({ type: [BillSectionDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => BillSectionDto)
  sections: BillSectionDto[];
}
