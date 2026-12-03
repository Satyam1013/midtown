import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsEmail, IsEnum, IsIn, IsInt, IsMongoId, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { DocumentType } from '../schemas/customer-document.schema';
import { CreditKind } from '../schemas/customer-credit-entry.schema';
import { IsAddress, IsBusinessDate, IsClockTime, IsDecimal, IsGstin } from '../../common/dto/common.dto';
import { PaymentMode } from '../../common/enums';

export class LookupQueryDto {
  @ApiProperty({ type: String })
  @IsString() @MaxLength(20)
  phone: string;
}

export class CustomerListQueryDto {
  /** Case-insensitive part of the name or phone; searches every customer. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(60)
  q?: string;

  /** Same as `q` (older clients). */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(60)
  search?: string;

  @ApiPropertyOptional({ type: Number })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  /** `meta.nextCursor` from the previous page. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ enum: ['repeat', 'nodoc', 'all'] })
  @IsOptional() @IsIn(['repeat', 'nodoc', 'all'])
  filter?: 'repeat' | 'nodoc' | 'all';

  /** true: only customers who owe money. */
  @ApiPropertyOptional({ type: String, enum: ['true', 'false'] })
  @IsOptional() @IsIn(['true', 'false'])
  hasCredit?: 'true' | 'false';

  /** Same as hasCredit: true lists only customers with dueAmount > 0. */
  @ApiPropertyOptional({ type: String, enum: ['true', 'false'] })
  @IsOptional() @IsIn(['true', 'false'])
  hasDue?: 'true' | 'false';

  /** recent (default): last visit first. due_desc: most owed first. */
  @ApiPropertyOptional({ enum: ['recent', 'due_desc'] })
  @IsOptional() @IsIn(['recent', 'due_desc'])
  sort?: 'recent' | 'due_desc';
}

export class UpdateCustomerDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @IsString() @MaxLength(20)
  phone?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @ValidateIf((o) => o.email !== '' && o.email !== null) @IsEmail() @MaxLength(120)
  email?: string | null;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(1000)
  notes?: string;

  /** Blank or null clears it. */
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 500 })
  @IsAddress()
  address?: string | null;

  /** Blank or null clears it. */
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsGstin()
  gstin?: string | null;
}

export class MergeCustomerDto {
  @ApiProperty({ type: String })
  @IsMongoId()
  intoCustomerId: string;
}

export class UploadDocumentDto {
  @ApiProperty({ enum: DocumentType })
  @IsEnum(DocumentType, { message: 'type must be one of AADHAAR, DRIVING_LICENCE, PASSPORT, VOTER_ID, PAN, OTHER' })
  type: DocumentType;

  /** "Aadhaar front", "PAN card"… Unique per customer, ignoring case: the same label replaces that document. Defaults to the type's name. */
  @ApiPropertyOptional({ type: String, maxLength: 60 })
  @IsOptional() @IsString() @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  @MaxLength(60, { message: 'The label can be at most 60 characters' })
  label?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(40)
  number?: string;

  /** Overrides the uploaded file's own name. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(200)
  fileName?: string;

  /** Not accepted: ID documents are private, so the file itself must be uploaded (multipart field `file`). */
  @ApiPropertyOptional({ type: String, deprecated: true })
  @IsOptional() @IsString() @MaxLength(2000)
  fileUrl?: string;
}

export class SignedLinkQueryDto {
  @IsString() exp: string;
  @IsString() u: string;
  @IsString() sig: string;
}

export class CreditEntryDto {
  @ApiProperty({ enum: CreditKind })
  @IsEnum(CreditKind)
  kind: CreditKind;

  @ApiProperty({ type: String })
  @IsDecimal({ positive: true })
  amount: string;

  /** PAYMENT only. */
  @ApiPropertyOptional({ enum: PaymentMode })
  @IsOptional() @IsEnum(PaymentMode)
  mode?: PaymentMode;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(300)
  narration?: string;

  /** CHARGE: the date it's for (default: the open day). PAYMENT: ignored, the open business day is used. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsClockTime()
  time?: string;
}
