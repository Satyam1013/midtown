import { bearer, bootApp, Ctx } from './helpers';

// Phase 5: a stay shortened before check-out bills only the nights stayed;
// bookedNights keeps what was booked.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  const make = async (number: string, single: string, double: string) => {
    const res = await ctx.api().post(`${V1}/rooms`).set(admin())
      .send({ number, floor: 9, category: 'AC', roomType: 'AC Standard', singleRate: single, doubleRate: double }).expect(201);
    rooms[number] = res.body.data.id;
  };
  for (const n of ['901', '902', '903', '904', '905', '906', '907', '908', '909', '910']) await make(n, '1000.00', '1300.00');
  await make('920', '1500.00', '1800.00');
  await make('921', '1500.00', '1800.00');
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
const admin = () => bearer(ctx.token.ADMIN);
const day = (n: number) => {
  const d = new Date(`${ctx.today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
let seq = 0;
const checkIn = async (room: string, nights = 3, guests = 1) =>
  (await ctx.api().post(`${V1}/stays`).set(staff())
    .send({ roomId: rooms[room], guestName: `Early ${room}`, phone: `96660${String(++seq).padStart(5, '0')}`, nights, guests, checkInDate: ctx.today, checkInTime: '12:00' })
    .expect(201)).body.data.stay;
const shorten = (id: string, nights: number, extra: object = {}) =>
  ctx.api().patch(`${V1}/stays/${id}`).set(staff()).send({
    checkInDate: ctx.today, checkInTime: '12:00', checkOutDate: day(nights), checkOutTime: '11:00', checkOut: day(nights),
    earlyCheckout: true, billedNights: nights, ...extra,
  });
const bill = async (id: string) => (await ctx.api().get(`${V1}/stays/${id}/bill`).set(staff()).expect(200)).body.data;
const tariff = async (id: string) =>
  ((await ctx.model('FolioLine').find({ stayId: id, source: 'TARIFF', deletedAt: null }).sort({ createdAt: 1 }).lean()) as any[]).map((l) => Number(l.amount.toString()));
const currentStay = async (room: string) => (await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === room).currentStay;

describe('PATCH /stays/:id: early check-out', () => {
  it('3 nights shortened to 2, unpaid: billed 2 nights, booked 3 kept; audited; room free after', async () => {
    const stay = await checkIn('901');
    expect(Number((await bill(stay.id)).balance)).toBe(3000);
    const res = (await shorten(stay.id, 2).expect(200)).body.data.stay;
    expect(res).toMatchObject({ nights: 2, bookedNights: 3, bookedCheckOutDate: day(3), checkOut: day(2), status: 'IN_HOUSE' });
    expect(res.roomCharges).toEqual([expect.objectContaining({ nights: 2, amount: 2000 })]);
    expect(Number((await bill(stay.id)).balance)).toBe(2000);
    expect(await tariff(stay.id)).toEqual([2000]);
    expect(await currentStay('901')).toMatchObject({ nights: 2, bookedNights: 3 });

    const log = (await ctx.model('AuditLog').findOne({ stayId: stay.id, action: 'STAY_EXTENDED' }).lean()) as any;
    expect(log.userId).toBeTruthy();
    expect(log.details).toMatchObject({ from: { nights: 3 }, to: { nights: 2 }, earlyCheckout: true });
    expect([Number(log.details.totalBefore.toString()), Number(log.details.totalAfter.toString())]).toEqual([3000, 2000]);

    // Shortening again never overwrites what was booked.
    expect((await shorten(stay.id, 1).expect(200)).body.data.stay).toMatchObject({ nights: 1, bookedNights: 3, bookedCheckOutDate: day(3) });
    // The room's later dates are free for a booking.
    expect(await ctx.model('Stay').exists({ roomId: rooms['901'], status: 'IN_HOUSE', checkOut: { $gt: day(1) } })).toBeNull();
  });

  it('fully paid: balance goes negative, a refund brings it to 0, check-out keeps the 2 nights', async () => {
    const stay = await checkIn('902');
    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ payment: { kind: 'ADVANCE', amount: '3000.00', mode: 'CASH', time: '12:05' } }).expect(200);
    await shorten(stay.id, 2).expect(200);
    expect(Number((await bill(stay.id)).balance)).toBe(-1000);
    expect(Number((await currentStay('902')).balance)).toBe(-1000);

    const refund = (await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ payment: { kind: 'REFUND', amount: '1000.00', mode: 'CASH', time: '10:50' } }).expect(200)).body.data;
    expect(refund.entry).toMatchObject({ dc: 'DEBIT', businessDate: ctx.today, amount: 1000 });
    expect(Number((await bill(stay.id)).balance)).toBe(0);

    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ checkOutDate: day(2), checkOutTime: '11:00', time: '11:00' }).expect(200);
    const done = (await ctx.model('Stay').findById(stay.id).lean()) as any;
    expect(done).toMatchObject({ status: 'CHECKED_OUT', nights: 2, bookedNights: 3, checkOutDate: day(2), checkOutTime: '11:00' });
    const settlement = (await ctx.model('Settlement').findOne({ stayId: stay.id }).lean()) as any;
    expect(Number(settlement.billTotal.toString())).toBe(2000);
    expect(Number((await bill(stay.id)).balance)).toBe(0);

    // History: billed nights, booked nights, final total, actual check-out date.
    const customerId = String(done.customerId);
    const history = (await ctx.api().get(`${V1}/customers/${customerId}`).set(mgr()).expect(200)).body.data.stays.find((s: any) => s.id === stay.id);
    expect(history).toMatchObject({ nights: 2, bookedNights: 3, total: 2000, checkOutDate: day(2) });
    const summary = (await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(mgr()).expect(200)).body.data;
    expect(summary).toMatchObject({ nights: 2, bookedNights: 3, total: '2000.00', checkOutDate: day(2) });
    expect(summary.changes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'EARLY_CHECKOUT', label: 'Stay shortened: 3 nights → 2 nights (check-out ' + day(2) + ')', amount: '-1000.00' })]));
  });

  it('after a room shift: each night at the room it was spent in; a shift with no night left is dropped', async () => {
    // Night 1 in 903 (1000), nights 2–3 in 920 (1500): shortened to 2 → 1000 + 1500.
    const a = await checkIn('903');
    await ctx.api().post(`${V1}/stays/${a.id}/shift`).set(admin()).send({ toRoomId: rooms['920'], guests: 1, businessDate: day(1), time: '12:00' }).expect(200);
    expect(Number((await bill(a.id)).balance)).toBe(4000);
    const res = (await shorten(a.id, 2).expect(200)).body.data.stay;
    expect(res.roomCharges.map((c: any) => [c.roomNumber, c.nights])).toEqual([['903', 1], ['920', 1]]);
    expect(Number((await bill(a.id)).balance)).toBe(2500);
    expect(res.shifts[0]).toMatchObject({ adjustment: 500 });

    // Shift for night 3 only, then leave after 2: the shifted night and its adjustment go.
    const b = await checkIn('904');
    await ctx.api().post(`${V1}/stays/${b.id}/shift`).set(admin()).send({ toRoomId: rooms['921'], guests: 1, businessDate: day(2), time: '12:00' }).expect(200);
    expect(Number((await bill(b.id)).balance)).toBe(3500);
    const res2 = (await shorten(b.id, 2).expect(200)).body.data.stay;
    expect(res2.roomCharges.map((c: any) => [c.roomNumber, c.nights])).toEqual([['904', 2]]);
    expect(res2.shifts[0]).toMatchObject({ adjustment: 0 });
    expect(Number((await bill(b.id)).balance)).toBe(2000);
    expect(await tariff(b.id)).toEqual([2000]);
  });

  it('with saved GST: GST follows the billed nights', async () => {
    const stay = await checkIn('905');
    await ctx.api().put(`${V1}/stays/${stay.id}/bill-tax`).set(mgr()).send({ rates: { stay: 12, food: 0, other: 0 } }).expect(200);
    expect(Number((await bill(stay.id)).balance)).toBe(3360);
    await shorten(stay.id, 2).expect(200);
    expect(Number((await bill(stay.id)).balance)).toBe(2240);
    const gst = (await ctx.model('FolioLine').find({ stayId: stay.id, source: 'GST', deletedAt: null }).lean()) as any[];
    expect(gst.reduce((t, l) => t + Number(l.amount.toString()), 0)).toBe(240);
  });

  it('an extra guest added mid-stay is charged only for billed nights', async () => {
    // Second guest from night 2: 1000 + 1300 + 1300 booked; shortened to 2 → 1000 + 1300.
    const stay = await checkIn('906');
    await ctx.api().post(`${V1}/stays/${stay.id}/guests`).set(staff()).send({ guests: 2, businessDate: day(1), name: 'Second' }).expect(201);
    expect(Number((await bill(stay.id)).balance)).toBe(3600);
    const res = (await shorten(stay.id, 2).expect(200)).body.data.stay;
    expect(Number((await bill(stay.id)).balance)).toBe(2300);
    expect(res.guestList[0]).toMatchObject({ nightsLeft: 1, adjustment: 300 });
  });

  it('rejects a billedNights that does not match the dates, or an "early" check-out that is longer', async () => {
    const stay = await checkIn('907');
    const bad = (await shorten(stay.id, 2, { billedNights: 1 }).expect(400)).body;
    expect(bad).toMatchObject({ code: 'BILLED_NIGHTS_MISMATCH' });
    expect(bad.message).toContain('is 2 nights, not 1');
    expect((await shorten(stay.id, 4).expect(400)).body.code).toBe('EARLY_CHECKOUT_LONGER');
    for (const b of [{ billedNights: 0 }, { billedNights: 1.5 }, { earlyCheckout: 'yes' }]) await shorten(stay.id, 2, b).expect(400);
    expect((await ctx.model('Stay').findById(stay.id).lean() as any)).toMatchObject({ nights: 3, bookedNights: null });
  });

  it('an arrival before 08:00 counts from the night before when checking billedNights', async () => {
    // Arrived 01:00 today, while the business day was still yesterday: nights count from yesterday.
    const res = (await ctx.api().post(`${V1}/stays`).set(staff())
      .send({ roomId: rooms['909'], guestName: 'Night Owl', phone: '9666099999', businessDate: day(-1), checkInDate: ctx.today, checkInTime: '01:00', checkOut: day(3) }).expect(201)).body.data.stay;
    expect(res).toMatchObject({ checkIn: day(-1), nights: 4 });
    const out = (await shorten(res.id, 2, { checkInTime: '01:00', billedNights: 3 }).expect(200)).body.data.stay;
    expect(out).toMatchObject({ nights: 3, bookedNights: 4, checkOut: day(2) });
  });

  it('without a PATCH, check-out keeps every booked night even when the guest leaves early', async () => {
    const stay = await checkIn('908');
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ checkOutDate: day(1), checkOutTime: '10:00', time: '10:00', payments: [{ amount: '3000.00', mode: 'UPI', time: '10:00' }] }).expect(200);
    const done = (await ctx.model('Stay').findById(stay.id).lean()) as any;
    expect(done).toMatchObject({ nights: 3, bookedNights: null, checkOutDate: day(1) });
    expect(Number(((await ctx.model('Settlement').findOne({ stayId: stay.id }).lean()) as any).billTotal.toString())).toBe(3000);
  });
});
