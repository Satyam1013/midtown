import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Types } from 'mongoose';
import { CurrentUser, Roles } from '../common/decorators';
import { DESK, MANAGEMENT } from '../common/enums';
import { Principal } from '../common/interfaces/principal';
import { ParseObjectIdPipe } from '../common/pipes/parse-object-id.pipe';
import { BillHistoryService } from './bill-history.service';
import { BillListQueryDto, EditBillDto } from './dto/bill.dto';

/** Bill history: stay bills issued at check-out. (POST /bills is the restaurant's, in KotsController.) */
@ApiTags('Bills')
@ApiBearerAuth()
@Controller('bills')
export class BillsController {
  constructor(private readonly history: BillHistoryService) {}

  /** Every bill issued from `from` to `to` (business dates, both included), newest first. Read only. */
  @Roles(...DESK)
  @Get()
  list(@Query() q: BillListQueryDto) {
    return this.history.list(q.from, q.to);
  }

  /** Saves a correction as a new version. The number, the original and all money records never change. */
  @Roles(...MANAGEMENT)
  @Put(':stayId')
  edit(@Param('stayId', ParseObjectIdPipe) stayId: Types.ObjectId, @Body() dto: EditBillDto, @CurrentUser() user: Principal) {
    return this.history.edit(stayId, dto, user);
  }
}
