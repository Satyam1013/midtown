import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { registerDecorator, IsInt, IsOptional, Matches, Max, Min, ValidationOptions } from 'class-validator';

export const BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const IsBusinessDate = () => Matches(BUSINESS_DATE_RE, { message: '$property must be YYYY-MM-DD' });
/** 24-hour HH:mm, 00:00–23:59. */
export const CLOCK_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const IsClockTime = () => Matches(CLOCK_TIME_RE, { message: '$property must be a 24-hour time, HH:mm' });

/** A real calendar date, YYYY-MM-DD (2026-02-30 is refused). */
export const isCalendarDate = (v: unknown) => {
  if (typeof v !== 'string' || !BUSINESS_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
export function IsCalendarDate(validation?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'isCalendarDate',
      target: target.constructor,
      propertyName,
      options: { message: `${propertyName} must be a real date, YYYY-MM-DD`, ...validation },
      validator: { validate: isCalendarDate },
    });
}

/** Indian GSTIN: 2-digit state code, PAN, entity number, 'Z', check character. */
export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Trims; '' and null become null, so "no value" never reaches the database as ''. */
export const TrimToNull = (upper = false) =>
  Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const v = upper ? value.trim().toUpperCase() : value.trim();
    return v === '' ? null : v;
  });

/** Optional GSTIN: blank means none; anything else must be a valid GSTIN (case is ignored). */
export function IsGstin(validation?: ValidationOptions) {
  return (target: object, propertyName: string) => {
    TrimToNull(true)(target, propertyName);
    registerDecorator({
      name: 'isGstin',
      target: target.constructor,
      propertyName,
      options: { message: 'Enter a valid 15-character GSTIN, for example 27ABCDE1234F1Z5', ...validation },
      validator: { validate: (v: unknown) => v === null || v === undefined || (typeof v === 'string' && GSTIN_RE.test(v)) },
    });
  };
}

/** Optional free-text address: trimmed, blank means none, at most 500 characters. */
export function IsAddress(validation?: ValidationOptions) {
  return (target: object, propertyName: string) => {
    TrimToNull()(target, propertyName);
    registerDecorator({
      name: 'isAddress',
      target: target.constructor,
      propertyName,
      options: { message: 'The address must be text of at most 500 characters', ...validation },
      validator: { validate: (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.length <= 500) },
    });
  };
}

/** Decimal string or number; turned into a string so it never lives on as a float. */
export function IsDecimal(opts: { min?: string; positive?: boolean } = {}, validation?: ValidationOptions) {
  return (target: object, propertyName: string) => {
    Transform(({ value }) => (typeof value === 'number' ? String(value) : value))(target, propertyName);
    registerDecorator({
      name: 'isDecimal',
      target: target.constructor,
      propertyName,
      options: validation,
      validator: {
        validate(value: unknown) {
          if (typeof value !== 'string' || !/^-?\d{1,12}(\.\d{1,4})?$/.test(value)) return false;
          const n = Number(value); // range check only, never used as an amount
          if (opts.positive && !(n > 0)) return false;
          if (opts.min !== undefined && n < Number(opts.min)) return false;
          return true;
        },
        defaultMessage: () => `${propertyName} must be a valid ${opts.positive ? 'positive ' : ''}amount`,
      },
    });
  };
}

export class PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  @ApiPropertyOptional({ type: Number })
  page?: number;

  // The apps load whole lists without paging, so the default is generous.
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500)
  @ApiPropertyOptional({ type: Number })
  limit?: number;
}

export class DateQueryDto extends PageQueryDto {
  @IsOptional() @IsBusinessDate()
  @ApiPropertyOptional({ type: String })
  date?: string;
}

export const pageOf = (q: PageQueryDto) => {
  const page = q.page ?? 1;
  const limit = q.limit ?? 200;
  return { page, limit, skip: (page - 1) * limit };
};
