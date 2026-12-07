import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsEnum, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { DateQueryDto, IsBusinessDate, IsDecimal } from '../../common/dto/common.dto';

export enum InvoiceLineKind {
  ROOM = 'ROOM',
  FOOD = 'FOOD',
}

export class InvoiceLineDto {
  @IsString() @IsNotEmpty() @MaxLength(200)
  @ApiProperty({ type: String })
  description: string;

  @IsEnum(InvoiceLineKind)
  @ApiProperty({ enum: InvoiceLineKind })
  kind: InvoiceLineKind;

  @IsDecimal({ positive: true })
  @ApiProperty({ type: String })
  qty: string;

  @IsDecimal({ min: '0' })
  @ApiProperty({ type: String })
  rate: string;

  /** GST % as staff enter it, added on top of qty × rate. Omitted means no GST: there is no fixed rate. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }, { message: 'gstPct must be a number with at most 2 decimals' })
  @Min(0, { message: 'gstPct can’t be negative' }) @Max(100, { message: 'gstPct can be at most 100' })
  @ApiPropertyOptional({ type: Number, example: 5, default: 0 })
  gstPct?: number;
}

export class CreateInvoiceDto {
  @IsBusinessDate()
  @ApiProperty({ type: String })
  businessDate: string;

  @IsString() @IsNotEmpty() @MaxLength(150)
  @ApiProperty({ type: String })
  party: string;

  @IsOptional() @ValidateIf((o) => o.partyGstin) @IsString()
  @Matches(/^[0-9A-Za-z]{15}$/, { message: 'partyGstin must be a 15-character GSTIN' })
  @ApiPropertyOptional({ type: String, nullable: true })
  partyGstin?: string | null;

  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String, nullable: true })
  stayId?: string | null;

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => InvoiceLineDto)
  @ApiProperty({ type: [InvoiceLineDto] })
  lines: InvoiceLineDto[];
}

export class InvoiceQueryDto extends DateQueryDto {
  @IsOptional() @IsMongoId()
  @ApiPropertyOptional({ type: String })
  stayId?: string;
}
