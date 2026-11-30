import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { IsDecimal } from '../../common/dto/common.dto';

export class CreateMenuItemDto {
  @ApiProperty({ type: String })
  @IsString() @IsNotEmpty() @MaxLength(80)
  name: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(500)
  description?: string;

  @ApiProperty({ type: String })
  @IsDecimal({ positive: true })
  price: string;

  @ApiProperty({ type: String })
  @IsString() @IsNotEmpty() @MaxLength(40)
  category: string;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  isVeg?: boolean;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  available?: boolean;
}

/** PATCH /menu/:id: the same rules as creating; an omitted field (photoUrl too) is kept. */
export class UpdateMenuItemDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsDecimal({ positive: true })
  price?: string;

  /** Free text; the app suggests Starters, Soup, Snacks, Main Course, Rice & Biryani, Breads, Salad, Papad, Raita & Curd, Desserts, Beverages. */
  @ApiPropertyOptional({ type: String })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(40)
  category?: string;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  isVeg?: boolean;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional() @IsBoolean()
  available?: boolean;

  /** Omitted: the photo is kept. null: removed. A new photo is uploaded with POST /menu/:id/photo. */
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional() @ValidateIf((_o, v) => v !== null) @IsString() @MaxLength(500)
  photoUrl?: string | null;
}
