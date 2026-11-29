import { Types } from 'mongoose';
import { bearer, bootApp, Ctx } from './helpers';

const V1 = '/api/v1';
let ctx: Ctx;

beforeAll(async () => {
  ctx = await bootApp();
});

afterAll(async () => {
  await ctx.app.close();
});

const admin = () => bearer(ctx.token.ADMIN);
const mgr = () => bearer(ctx.token.MANAGER);
const staff = () => bearer(ctx.token.STAFF);
const day = (n: number) => {
  const d = new Date(`${ctx.today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
let phoneSeq = 0;
const phone = () => `98660${String(++phoneSeq).padStart(5, '0')}`;
const checkIn = async (number: string, extra: object = {}) =>
  (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: await ctx.roomId(number), guestName: `Guest ${number}`, phone: phone(), nights: 3, ...extra }).expect(201)).body.data.stay;
const roomRow = async (number: string) => (await ctx.api().get(`${V1}/rooms`).set(mgr()).expect(200)).body.data.find((r: any) => r.number === number);
const folioOf = async (stayId: string) => JSON.stringify(await ctx.model('FolioLine').find({ stayId }).sort({ _id: 1 }).lean());
const daybook = async () => (await ctx.api().get(`${V1}/daybook`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
const code = (res: any) => [res.status, res.body.code];

describe('Check-in / check-out stamps on stays', () => {
  it('are saved at check-in and shown in GET /rooms currentStay', async () => {
    await checkIn('101', { checkInDate: ctx.today, checkInTime: '11:15', checkOut: day(3), checkOutTime: '10:30' });
    const current = (await roomRow('101')).currentStay;
    expect(current).toMatchObject({ checkInDate: ctx.today, checkInTime: '11:15', checkOutDate: day(3), checkOutTime: '10:30' });
  });

  it('PATCH changes only the stamps sent; null clears; no nights, money or folio change; audited', async () => {
    const stay = await checkIn('102', { checkInTime: '09:00', checkOutTime: '11:00' });
    const folio = await folioOf(stay.id);
    const book = await daybook();
    const res = (await ctx.api().patch(`${V1}/stays/${stay.id}`).set(mgr()).send({ checkInDate: day(-1), checkInTime: '23:40' }).expect(200)).body.data.stay;
    expect(res).toMatchObject({ checkInDate: day(-1), checkInTime: '23:40', checkOutTime: '11:00', nights: 3, checkIn: ctx.today });
    const cleared = (await ctx.api().patch(`${V1}/stays/${stay.id}`).set(admin()).send({ checkOutTime: null }).expect(200)).body.data.stay;
    expect(cleared).toMatchObject({ checkInTime: '23:40', checkOutTime: null });
    expect(await folioOf(stay.id)).toBe(folio);
    expect(await daybook()).toEqual(book);

    const logs = (await ctx.model('AuditLog').find({ action: 'STAY_STAMPS_UPDATE', stayId: stay.id }).sort({ createdAt: 1 }).lean()) as any[];
    expect(logs.map((l) => l.details)).toEqual([
      { old: { checkInDate: ctx.today, checkInTime: '09:00' }, new: { checkInDate: day(-1), checkInTime: '23:40' } },
      { old: { checkOutTime: '11:00' }, new: { checkOutTime: null } },
    ]);
  });

  it('badly formed dates and times are 400 with a message', async () => {
    const stay = await checkIn('103');
    for (const body of [{ checkInTime: '25:00' }, { checkInTime: '9:30' }, { checkOutTime: '12:60' }, { checkInDate: '2026-02-30' }, { checkInDate: '29-11-2026' }]) {
      const res = await ctx.api().patch(`${V1}/stays/${stay.id}`).set(mgr()).send(body);
      expect(code(res)).toEqual([400, 'VALIDATION_ERROR']);
      expect(res.body.message).toEqual(expect.any(String));
    }
    await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: await ctx.roomId('104'), guestName: 'Bad', phone: phone(), nights: 1, checkInTime: '7pm' }).expect(400);
  });

  it('older stays fall back to checkIn and the local time the stay was created', async () => {
    const stay = await checkIn('104');
    // Raw write: Mongoose won't change createdAt.
    await ctx.model('Stay').collection.updateOne({ _id: new Types.ObjectId(stay.id) }, { $unset: { checkInDate: 1, checkInTime: 1, checkOutTime: 1 }, $set: { createdAt: new Date('2026-11-20T04:45:00Z') } });
    const one = (await ctx.api().get(`${V1}/stays/${stay.id}`).set(staff()).expect(200)).body.data;
    // 04:45 UTC is 10:15 in Asia/Kolkata.
    expect(one).toMatchObject({ checkInDate: stay.checkIn, checkInTime: '10:15', checkOutDate: stay.checkOut, checkOutTime: null });
  });

  it('checkout saves the final stamps; check-out before check-in is 400 and changes nothing', async () => {
    const stay = await checkIn('105', { checkInTime: '12:00' });
    const early = await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ checkInDate: ctx.today, checkInTime: '12:00', checkOutDate: ctx.today, checkOutTime: '11:59' });
    expect(code(early)).toEqual([400, 'CHECKOUT_BEFORE_CHECKIN']);
    expect(code(await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ checkOutDate: day(-1) }))).toEqual([400, 'CHECKOUT_BEFORE_CHECKIN']);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any).status).toBe('IN_HOUSE');

    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ businessDate: ctx.today, checkInDate: ctx.today, checkInTime: '12:05', checkOutDate: day(2), checkOutTime: '09:45' }).expect(200)).body.data;
    expect(out.stay).toMatchObject({ status: 'CHECKED_OUT', checkInDate: ctx.today, checkInTime: '12:05', checkOutDate: day(2), checkOutTime: '09:45', checkOut: stay.checkOut });
    // The day book still uses the open day.
    expect(out.settlement.businessDate).toBe(ctx.today);

    const customer = (await ctx.model('Stay').findById(stay.id).lean() as any).customerId;
    const history = (await ctx.api().get(`${V1}/customers/${customer}`).set(mgr()).expect(200)).body.data.stays;
    expect(history.find((s: any) => s.id === stay.id)).toMatchObject({ checkInDate: ctx.today, checkInTime: '12:05', checkOutDate: day(2), checkOutTime: '09:45' });
  });
});

describe('Stamps on day-book entries', () => {
  const entry = (extra: object = {}) =>
    ctx.api().post(`${V1}/entries`).set(staff()).send({ time: '10:00', guestName: `Walk ${++phoneSeq}`, type: 'Other receipt', mode: 'CASH', dc: 'CREDIT', amount: '100.00', ...extra });

  it('are stored, returned, cleared by null and kept when omitted', async () => {
    const e = (await entry({ checkInDate: ctx.today, checkInTime: '10:00', checkOutDate: day(1), checkOutTime: '09:00' }).expect(201)).body.data;
    expect(e).toMatchObject({ checkInDate: ctx.today, checkInTime: '10:00', checkOutDate: day(1), checkOutTime: '09:00' });
    const patched = (await ctx.api().patch(`${V1}/entries/${e.id}`).set(staff()).send({ checkOutTime: null, narration: 'edited' }).expect(200)).body.data;
    expect(patched).toMatchObject({ checkInDate: ctx.today, checkInTime: '10:00', checkOutDate: day(1), checkOutTime: null, narration: 'edited' });

    const list = (await ctx.api().get(`${V1}/entries`).query({ date: ctx.today }).set(staff()).expect(200)).body.data;
    expect(list.find((x: any) => x.id === e.id)).toMatchObject({ checkInDate: ctx.today, checkOutTime: null });
    const register = (await ctx.api().get(`${V1}/daybook/register`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    const lines = Array.isArray(register) ? register : register.lines ?? register.rows;
    expect(lines.find((x: any) => x.id === e.id)).toMatchObject({ checkInDate: ctx.today, checkInTime: '10:00', checkOutDate: day(1), checkOutTime: null });
    expect(await ctx.model('AuditLog').countDocuments({ action: 'ENTRY_STAMPS_UPDATE', 'details.entryId': e.id })).toBe(1);
  });

  it('are not part of duplicate detection; bad ones are 400', async () => {
    const body = { guestName: 'Same Guest', amount: '250.00' };
    await entry({ ...body, checkInTime: '10:00' }).expect(201);
    expect((await entry({ ...body, checkInTime: '18:00' }).expect(409)).body.code).toBe('DUPLICATE_ENTRY');
    expect(code(await entry({ checkInDate: ctx.today, checkOutDate: day(-1) }))).toEqual([400, 'CHECKOUT_BEFORE_CHECKIN']);
    expect(code(await entry({ checkOutTime: '24:00' }))).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('a stamp-only PATCH works on a check-in line and leaves the stay alone', async () => {
    const stay = await checkIn('106', { advance: { amount: '500.00', mode: 'CASH', time: '10:00' } });
    const line = (await ctx.model('DayRegisterEntry').findOne({ stayId: stay.id }).lean()) as any;
    const res = (await ctx.api().patch(`${V1}/entries/${line._id}`).set(staff()).send({ checkInTime: '08:30' }).expect(200)).body.data;
    expect(res).toMatchObject({ checkInTime: '08:30', amount: 500 });
    expect((await ctx.api().get(`${V1}/stays/${stay.id}`).set(staff()).expect(200)).body.data.checkInTime).toBe(stay.checkInTime);
    // Changing money on it is still refused.
    expect((await ctx.api().patch(`${V1}/entries/${line._id}`).set(staff()).send({ amount: '1.00' }).expect(400)).body.code).toBe('ENTRY_NOT_EDITABLE');
  });
});

describe('Restaurant KOTs carry no GST', () => {
  it('total = Σ qty × price; the folio and the day book get exactly that', async () => {
    const stay = await checkIn('201');
    const thali = await ctx.menuId('Veg Thali');
    const price = Number(((await ctx.model('MenuItem').findById(thali).lean()) as any).price.toString());
    const room = (await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId: stay.id, billTo: 'ROOM', items: [{ menuItemId: thali, qty: 3 }] }).expect(201)).body.data.kot;
    expect(room).toMatchObject({ total: price * 3, taxable: price * 3, cgst: 0, sgst: 0 });
    const line = (await ctx.model('FolioLine').findOne({ kotId: room.id }).lean()) as any;
    expect([Number(line.amount.toString()), line.gstPct]).toEqual([price * 3, 0]);

    const table = (await ctx.api().post(`${V1}/kots`).set(staff()).send({ tableLabel: 'T4', billTo: 'PAY_NOW', items: [{ menuItemId: thali, qty: 2 }] }).expect(201)).body.data.kot;
    const settled = (await ctx.api().post(`${V1}/bills/settle`).set(staff()).send({ kotIds: [table.id], mode: 'UPI', time: '14:00' }).expect(200)).body.data;
    expect([settled.entry.amount, settled.total, settled.cgst]).toEqual([price * 2, (price * 2).toFixed(2), '0.00']);
  });

  it("GET /kots keeps an in-house stay's earlier KOTs, each with its businessDate", async () => {
    const stay = await checkIn('202');
    const kot = (await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId: stay.id, billTo: 'ROOM', items: [{ menuItemId: await ctx.menuId('Veg Thali'), qty: 1 }] }).expect(201)).body.data.kot;
    await ctx.model('Kot').updateOne({ _id: kot.id }, { $set: { businessDate: day(-1) } });
    const rows = (await ctx.api().get(`${V1}/kots`).set(mgr()).expect(200)).body.data;
    expect(rows.find((k: any) => k.id === kot.id)).toMatchObject({ businessDate: day(-1), stayId: stay.id, roomNumber: '202', items: [expect.objectContaining({ name: 'Veg Thali', qty: 1 })] });
    const forStay = (await ctx.api().get(`${V1}/kots`).query({ stayId: stay.id }).set(mgr()).expect(200)).body.data;
    expect(forStay.map((k: any) => k.id)).toContain(kot.id);
  });
});

describe('Remove a guest from a room', () => {
  const remove = (id: string, body: object) => ctx.api().post(`${V1}/stays/${id}/guests/remove`).set(staff()).send(body);

  it('reprices only the nights left; the record is kept and shows as removed', async () => {
    const stay = await checkIn('203', { guests: 1, nights: 3 });
    const added = (await ctx.api().post(`${V1}/stays/${stay.id}/guests`).set(staff()).send({ guests: 2, name: 'Second', phone: phone(), businessDate: ctx.today }).expect(201)).body;
    const guestId = added.data.guest.id;
    const row = await roomRow('203');
    const single = Number(row.singleRate);
    const double = Number(row.doubleRate);

    expect(code(await remove(stay.id, { guestId, guests: 1, rate: String(single + 1), businessDate: day(1) }))).toEqual([400, 'RATE_MISMATCH']);
    const res = (await remove(stay.id, { guestId, guests: 1, rate: String(single), businessDate: day(1), time: '10:00', reason: 'Left early' }).expect(200)).body.data;
    expect(res.stay.guests).toBe(1);
    // Night 1 at the double rate, nights 2–3 at the single rate.
    expect(res.stay.roomCharges.map((c: any) => [c.guests, c.nights, Number(c.rate)])).toEqual([[2, 1, double], [1, 2, single]]);
    expect(Number(res.adjustment)).toBeCloseTo((single - double) * 2);
    const folio = (await ctx.model('FolioLine').find({ stayId: stay.id, source: 'TARIFF' }).lean()) as any[];
    expect(folio).toHaveLength(2);

    const guests = (await roomRow('203')).currentStay.additionalGuests;
    expect(guests[0]).toMatchObject({ isPrimary: true, name: 'Guest 203', removedAt: null });
    expect(guests.find((g: any) => g.id === guestId)).toMatchObject({ name: 'Second', isPrimary: false, removedAt: expect.any(String) });
    expect(((await ctx.model('StayGuest').findById(guestId).lean()) as any).removedReason).toBe('Left early');
    const log = (await ctx.model('AuditLog').findOne({ action: 'GUEST_REMOVED', stayId: stay.id }).lean()) as any;
    expect(log.details).toMatchObject({ from: { guests: 2 }, to: { guests: 1 }, nightsLeft: 2, reason: 'Left early' });
    expect(code(await remove(stay.id, { guestId, guests: 0 }))).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('the primary guest can never be removed; at least one guest stays; the count must drop by one', async () => {
    const stay = await checkIn('204', { guests: 3 });
    const primary = (await roomRow('204')).currentStay.additionalGuests.find((g: any) => g.isPrimary).id;
    expect(code(await remove(stay.id, { guestId: primary, guests: 2 }))).toEqual([400, 'PRIMARY_GUEST']);
    expect(code(await remove(stay.id, { guests: 1 }))).toEqual([400, 'INVALID_GUEST_COUNT']);
    expect((await remove(stay.id, { guests: 2 }).expect(200)).body.data.stay.guests).toBe(2);

    const solo = await checkIn('205', { guests: 1 });
    expect(code(await remove(solo.id, { guests: 1 }))).toEqual([400, 'LAST_GUEST']);
    expect(code(await remove(solo.id, { guests: 0 }))).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('paying more than the new total leaves a credit; no refund is posted', async () => {
    const stay = await checkIn('206', { guests: 2, nights: 2, advance: { amount: '50000.00', mode: 'CASH', time: '10:00' } });
    const lines = await ctx.model('DayRegisterEntry').countDocuments({ stayId: stay.id });
    const res = (await remove(stay.id, { guests: 1, businessDate: ctx.today }).expect(200)).body.data;
    expect(res.stay.balance).toBeLessThan(0);
    expect(await ctx.model('DayRegisterEntry').countDocuments({ stayId: stay.id })).toBe(lines);
  });
});

describe('Edit online orders', () => {
  const create = async (orderId: string, amount = '450.00') =>
    (await ctx.api().post(`${V1}/online-orders`).set(staff()).send({ platform: 'Zomato', orderId, amount, items: [{ name: 'Veg Thali', qty: 1, price: amount }] }).expect(201)).body.data;
  const edit = (id: string, body: object) => ctx.api().patch(`${V1}/online-orders/${id}`).set(staff()).send(body);

  it('a new amount corrects the one register line in place; items kept unless sent', async () => {
    const order = await create('ZOM-1');
    const before = await daybook();
    const count = await ctx.model('DayRegisterEntry').countDocuments({ source: 'ONLINE' });
    const res = (await edit(order.id, { amount: '500.00', orderId: 'ZOM-1A' }).expect(200)).body.data;
    expect(res).toMatchObject({ amount: 500, orderId: 'ZOM-1A', items: [{ name: 'Veg Thali', qty: 1, price: 450 }] });
    const line = (await ctx.model('DayRegisterEntry').findById(order.entryId).lean()) as any;
    expect([Number(line.amount.toString()), line.narration]).toEqual([500, 'Zomato ZOM-1A']);
    expect(await ctx.model('DayRegisterEntry').countDocuments({ source: 'ONLINE' })).toBe(count);
    expect((await daybook()).credits - before.credits).toBeCloseTo(50);
    const cash = (await ctx.model('CashTxn').findOne({ entryId: order.entryId }).lean()) as any;
    expect(Number(cash.amount.toString())).toBe(500);

    const items = (await edit(order.id, { items: [{ name: '2x Veg Thali, 4 Roti', qty: 1, price: '500.00' }] }).expect(200)).body.data.items;
    expect(items).toEqual([expect.objectContaining({ name: '2x Veg Thali, 4 Roti', qty: 1, price: 500 })]);
    const listed = (await ctx.api().get(`${V1}/online-orders`).query({ date: ctx.today }).set(staff()).expect(200)).body.data;
    expect(listed.find((o: any) => o.id === order.id).items).toEqual([expect.objectContaining({ name: '2x Veg Thali, 4 Roti', qty: 1, price: 500 })]);
    const log = (await ctx.model('AuditLog').findOne({ action: 'ONLINE_ORDER_UPDATE', 'details.orderId': order.id }).sort({ createdAt: 1, _id: 1 }).lean()) as any;
    expect(log.details).toMatchObject({ old: { amount: '450.00', orderId: 'ZOM-1' }, new: { amount: '500.00', orderId: 'ZOM-1A' } });
  });

  it('delivered orders can be edited, cancelled ones not; amount > 0; orderId stays unique', async () => {
    const delivered = await create('ZOM-2');
    await edit(delivered.id, { status: 'DELIVERED' }).expect(200);
    await edit(delivered.id, { amount: '460.00', status: 'DELIVERED' }).expect(200);
    const cancelled = await create('ZOM-3');
    await edit(cancelled.id, { status: 'CANCELLED' }).expect(200);
    expect(code(await edit(cancelled.id, { amount: '10.00' }))).toEqual([409, 'ORDER_CANCELLED']);
    expect(code(await edit(delivered.id, { amount: '0' }))).toEqual([400, 'VALIDATION_ERROR']);
    expect(code(await edit(delivered.id, { orderId: 'ZOM-1A' }))).toEqual([409, 'ORDER_EXISTS']);
  });

  it("an amount change is refused once the order's day is closed; other fields still change", async () => {
    const order = await create('ZOM-4');
    await ctx.api().post(`${V1}/business-day/close`).set(admin()).send({ businessDate: ctx.today, countedCash: '0', note: 'test close', time: '23:00' }).expect(200);
    const last = (await ctx.api().get(`${V1}/business-day/current`).set(admin()).expect(200)).body.data.lastClosingBalance;
    await ctx.api().post(`${V1}/business-day/start`).set(admin()).send({ businessDate: day(1), openingBalance: String(last), time: '08:00' }).expect(200);
    const res = await edit(order.id, { amount: '999.00' });
    expect(code(res)).toEqual([409, 'DAY_CLOSED']);
    expect(res.body.message).toContain('closed');
    const line = (await ctx.model('DayRegisterEntry').findById(order.entryId).lean()) as any;
    expect(Number(line.amount.toString())).toBe(450);
    await edit(order.id, { items: [{ name: 'Fixed text', qty: 1, price: '450.00' }] }).expect(200);
  });
});
