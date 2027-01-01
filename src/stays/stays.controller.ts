import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Types } from 'mongoose';
import { AdminOnly, CurrentUser, Roles } from '../common/decorators';
import { DESK, MANAGEMENT } from '../common/enums';
import { Principal } from '../common/interfaces/principal';
import { ParseObjectIdPipe } from '../common/pipes/parse-object-id.pipe';
import { AddGuestDto, BillPrintDto, BillTaxDto, RemoveGuestDto, CheckInDto, CheckOutDto, ShiftRoomDto, UpdateStayDto, VoidStayDto } from './dto/stay.dto';
import { StayBillService } from './stay-bill.service';
import { StaySummaryService } from './stay-summary.service';
import { StaysService } from './stays.service';

@ApiTags('Stays')
@ApiBearerAuth()
@Roles(...DESK)
@Controller('stays')
export class StaysController {
  constructor(
    private readonly stays: StaysService,
    private readonly bills: StayBillService,
    private readonly summaries: StaySummaryService,
  ) {}

  /** The guest bill: STAY / FOOD / OTHER sections with CGST + SGST. Provisional until check-out. */
  @Get(':id/bill')
  bill(@Param('id', ParseObjectIdPipe) id: Types.ObjectId) {
    return this.bills.build(id);
  }

  /**
   * The bill for downloads and manual bills, rebuilt from stored data (running,
   * checked-out or voided stays). Read only: invoiceNo is "" until one is assigned.
   */
  @Get(':id/invoice')
  invoice(@Param('id', ParseObjectIdPipe) id: Types.ObjectId) {
    return this.bills.invoice(id);
  }

  /** Records that a bill was printed. Audit only: no accounting changes. */
  @Post(':id/bill-prints')
  recordPrint(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: BillPrintDto, @CurrentUser() user: Principal) {
    return this.bills.recordPrint(id, dto, user);
  }

  /**
   * Saves the stay's GST rates per section (overwrites); 0 means no GST. GST at these
   * rates is added on top of the charges and the balance changes at once. The server
   * never adds GST without them. In-house stays only; 409 STAY_CLOSED after check-out.
   */
  @Put(':id/bill-tax')
  setBillTax(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: BillTaxDto, @CurrentUser() user: Principal) {
    return this.bills.setBillTax(id, dto, user);
  }

  /** Clears the saved rates: `billTax` becomes null and the stay has no GST. */
  @Delete(':id/bill-tax')
  clearBillTax(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @CurrentUser() user: Principal) {
    return this.bills.clearBillTax(id, user);
  }

  @Roles(...MANAGEMENT)
  @Get(':id/bill-prints')
  listPrints(@Param('id', ParseObjectIdPipe) id: Types.ObjectId) {
    return this.bills.listPrints(id);
  }

  @Post()
  checkIn(@Body() dto: CheckInDto, @CurrentUser() user: Principal) {
    return this.stays.checkIn(dto, user);
  }

  @Get('in-house')
  inHouse() {
    return this.stays.inHouse();
  }

  /** Guests (removed ones too), payments and price changes of a stay. Read only; arrays are never missing. */
  @Get(':id/summary')
  summary(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @CurrentUser() user: Principal) {
    return this.summaries.summary(id, user);
  }

  /** One stay as the apps read it, with billTax (null until saved). */
  @Get(':id')
  one(@Param('id', ParseObjectIdPipe) id: Types.ObjectId) {
    return this.stays.one(id);
  }

  @Patch(':id')
  update(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: UpdateStayDto, @CurrentUser() user: Principal) {
    return this.stays.update(id, dto, user);
  }

  /** ADMIN only: void an in-house stay created by mistake. 204; 409 STAY_CLOSED / STAY_HAS_PAYMENTS. */
  @AdminOnly()
  @HttpCode(204)
  @Delete(':id')
  async remove(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: VoidStayDto, @CurrentUser() user: Principal) {
    await this.stays.voidStay(id, user, dto?.reason);
  }

  @HttpCode(201)
  @Post(':id/guests')
  addGuest(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: AddGuestDto, @CurrentUser() user: Principal) {
    return this.stays.addGuest(id, dto, user);
  }

  /** One guest leaves: the count drops by one and nights left are repriced. Returns the updated stay. */
  @HttpCode(200)
  @Post(':id/guests/remove')
  removeGuest(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: RemoveGuestDto, @CurrentUser() user: Principal) {
    return this.stays.removeGuest(id, dto, user);
  }

  @HttpCode(200)
  @Post(':id/shift')
  shift(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @Body() dto: ShiftRoomDto, @CurrentUser() user: Principal) {
    return this.stays.shift(id, dto, user);
  }

  /** The stay's invoice number (MTH-000001), given now if it has none; the same one ever after. No body. */
  @HttpCode(200)
  @Post(':id/invoice-number')
  invoiceNumber(@Param('id', ParseObjectIdPipe) id: Types.ObjectId, @CurrentUser() user: Principal) {
    return this.stays.invoiceNumber(id, user);
  }

  @HttpCode(200)
  @Post(':id/checkout')
  checkOut(
    @Param('id', ParseObjectIdPipe) id: Types.ObjectId,
    @Body() dto: CheckOutDto,
    @CurrentUser() user: Principal,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.stays.checkOut(id, dto, user, idempotencyKey);
  }
}
