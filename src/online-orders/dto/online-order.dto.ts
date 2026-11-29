import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { Allow, ArrayMinSize, IsArray, IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { OnlineOrderStatus } from '../schemas/online-order.schema';
import { IsBusinessDate, IsDecimal } from '../../common/dto/common.dto';

export class OnlineOrderItemDto {
  @IsString() @IsNotEmpty() @MaxLength(200)
  @ApiProperty({ type: String })
  name: string;

  @IsInt() @Min(1)
  @ApiProperty({ type: Number })
  qty: number;

  @IsDecimal({ min: '0' })
  @ApiProperty({ type: String })
  price: string;
}

export class CreateOnlineOrderDto {
  /** Ignored: postings always go to the open business day. Accepted for older apps. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsBusinessDate()
  businessDate?: string;

  @IsString() @IsNotEmpty() @MaxLength(30)
  @ApiProperty({ type: String })
  platform: string;

  @IsString() @IsNotEmpty() @MaxLength(60)
  @ApiProperty({ type: String })
  orderId: string;

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => OnlineOrderItemDto)
  @ApiProperty({ type: [OnlineOrderItemDto] })
  items: OnlineOrderItemDto[];

  @IsDecimal({ positive: true })
  @ApiProperty({ type: String })
  amount: string;

  /** Ignored: there is no commission. Accepted so older apps keep working. */
  @Allow()
  @ApiPropertyOptional({ type: String, deprecated: true })
  commissionPct?: unknown;

  /** Defaults to PREPARING. A new order can't start CANCELLED. */
  @IsOptional() @IsIn([OnlineOrderStatus.PREPARING, OnlineOrderStatus.PICKED_UP, OnlineOrderStatus.DELIVERED])
  @ApiPropertyOptional({ enum: [OnlineOrderStatus.PREPARING, OnlineOrderStatus.PICKED_UP, OnlineOrderStatus.DELIVERED] })
  status?: OnlineOrderStatus;
}

/** PATCH /online-orders/:id: a status change, an edit, or both. Every field is optional. */
export class UpdateOnlineOrderDto {
  @IsOptional() @IsEnum(OnlineOrderStatus)
  @ApiPropertyOptional({ enum: OnlineOrderStatus })
  status?: OnlineOrderStatus;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(30)
  @ApiPropertyOptional({ type: String })
  platform?: string;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  @ApiPropertyOptional({ type: String })
  orderId?: string;

  /** The order value; moves the order's register line in place. */
  @IsOptional() @IsDecimal({ positive: true })
  @ApiPropertyOptional({ type: String })
  amount?: string;

  /** Replaces the item list when sent; omitted keeps it, even if amount changes. */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => OnlineOrderItemDto)
  @ApiPropertyOptional({ type: [OnlineOrderItemDto] })
  items?: OnlineOrderItemDto[];
}

/** Older name, kept for imports. */
export { UpdateOnlineOrderDto as SetOnlineOrderStatusDto };
