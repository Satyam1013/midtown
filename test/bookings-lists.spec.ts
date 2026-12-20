import { bearer, bootApp, Ctx } from './helpers';

// Phase 7: bookings in three lists (upcoming, expired, cancelled), complete, sorted, with the right status.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  for (const n of ['971', '972', '973', '974', '975', '976', '977', '978', '979']) {
    rooms[n] = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number: n, floor: 9, category: 'AC', roomType: 'AC Standard', singleRate: '1000.00', doubleRate: '1300.00' }).expect(201)).body.data.id;
  }
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
const day = (n: number) => {
  const d = new Date(`${ctx.today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
let seq = 0;
const post = (room: string, arrival: number, extra: object = {}) =>
  ctx.api().post(`${V1}/bookings`).set(staff())
    .send({ source: 'Walk-in', guestName: `Booker ${++seq}`, phone: `98880${String(seq).padStart(5, '0')}`, roomId: rooms[room], pax: 1, arrivalDate: day(arrival), departureDate: day(arrival + 1), ...extra });
const book = async (room: string, arrival: number, extra: object = {}) => (await post(room, arrival, extra).expect(201)).body.data;
/** A booking made earlier whose arrival date has now passed (the API refuses past dates). */
const backdate = async (id: string, arrival: number, status?: string) =>
  ctx.model('Booking').updateOne({ _id: id }, { $set: { arrivalDate: day(arrival), departureDate: day(arrival + 2), ...(status ? { status } : {}) } });
const list = async (q: object = {}) => (await ctx.api().get(`${V1}/bookings`).query(q).set(staff()).expect(200)).body;
const statusOf = async (id: string) => (await list()).data.find((b: any) => b.id === id)?.status;

describe('Booking statuses', () => {
  it("yesterday's unarrived booking is EXPIRED and frees its room; today's is not; checked-in and cancelled never expire", async () => {
    const yesterday = await book('971', 5);
    await backdate(yesterday.id, -1, 'ARRIVING');
    const today = await book('972', 0);
    const checkedIn = await book('973', 0);
    await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: rooms['973'], guestName: 'Arrived', phone: '9888099990', nights: 1, bookingId: checkedIn.id }).expect(201);
    await backdate(checkedIn.id, -2);
    const cancelled = await book('974', 3, { });
    await ctx.api().patch(`${V1}/bookings/${cancelled.id}`).set(mgr()).send({ status: 'CANCELLED' }).expect(200);
    await backdate(cancelled.id, -2);

    expect(await statusOf(yesterday.id)).toBe('EXPIRED');
    expect(await statusOf(today.id)).toBe('CONFIRMED');
    expect(await statusOf(checkedIn.id)).toBe('CHECKED_IN');
    expect(await statusOf(cancelled.id)).toBe('CANCELLED');
    expect(((await ctx.model('Booking').findById(yesterday.id).lean()) as any).expiredOn).toBe(ctx.today);
    // Its room is free again for the nights it still covered.
    await book('971', 0);
  });

  it('a booking whose arrival has passed holds no room even before anything marks it expired', async () => {
    const b = await book('975', 4);
    await backdate(b.id, -1);
    const free = (await ctx.api().get(`${V1}/rooms/available`).query({ from: ctx.today, to: day(1) }).set(staff()).expect(200)).body.data;
    expect(free.map((r: any) => r.number)).toContain('975');
  });

  it('rescheduling an expired booking to today or later revives it as ARRIVING; a past date is refused', async () => {
    const b = await book('976', 6);
    await backdate(b.id, -3);
    expect(await statusOf(b.id)).toBe('EXPIRED');
    expect((await ctx.api().patch(`${V1}/bookings/${b.id}`).set(mgr()).send({ arrivalDate: day(-1), departureDate: day(1) }).expect(400)).body)
      .toMatchObject({ code: 'ARRIVAL_IN_PAST', message: 'The arrival date cannot be in the past' });
    // An unchanged past date is fine: an expired booking can still be edited, then cancelled.
    expect((await ctx.api().patch(`${V1}/bookings/${b.id}`).set(mgr()).send({ note: 'Called, no answer' }).expect(200)).body.data).toMatchObject({ status: 'EXPIRED', note: 'Called, no answer' });
    const revived = (await ctx.api().patch(`${V1}/bookings/${b.id}`).set(mgr()).send({ arrivalDate: ctx.today, departureDate: day(2) }).expect(200)).body.data;
    expect(revived).toMatchObject({ status: 'ARRIVING', arrivalDate: ctx.today, expiredOn: null });
    await ctx.api().patch(`${V1}/bookings/${b.id}`).set(mgr()).send({ status: 'CANCELLED' }).expect(200);
  });

  it('POST refuses a past arrival date and a departure not after arrival', async () => {
    expect((await post('977', -1).expect(400)).body).toMatchObject({ code: 'ARRIVAL_IN_PAST', message: 'The arrival date cannot be in the past' });
    expect((await post('977', 2, { departureDate: day(2) }).expect(400)).body.code).toBe('INVALID_DATES');
    expect((await post('977', 2, { departureDate: day(1) }).expect(400)).body.code).toBe('INVALID_DATES');
    await post('977', 0).expect(201);
  });
});

describe('GET /bookings', () => {
  it('without parameters returns every booking (no page cap), plain dates, every row field', async () => {
    const base = ((await ctx.model('Booking').findOne().lean()) as any);
    const extra = Array.from({ length: 230 }, (_, i) => ({
      ...base, _id: undefined, ref: `BULK-${i}`, guestName: `Bulk ${String(i).padStart(3, '0')}`, roomId: null, status: 'CANCELLED', arrivalDate: day(-30 - (i % 20)), departureDate: day(-28 - (i % 20)),
    }));
    await ctx.model('Booking').insertMany(extra);
    const total = await ctx.model('Booking').countDocuments({ deletedAt: null });
    const res = await list();
    expect(res.data).toHaveLength(total);
    expect(res.meta).toMatchObject({ total });
    const row = res.data.find((b: any) => b.roomNumber);
    for (const f of ['id', 'source', 'ref', 'guestName', 'phone', 'roomId', 'roomNumber', 'roomTypeId', 'rooms', 'pax', 'arrivalDate', 'departureDate', 'amount', 'payment', 'note', 'status']) expect(row).toHaveProperty(f);
    expect(res.data.every((b: any) => /^\d{4}-\d{2}-\d{2}$/.test(b.arrivalDate) && /^\d{4}-\d{2}-\d{2}$/.test(b.departureDate))).toBe(true);
    // Paging only when asked.
    expect((await list({ limit: 10, page: 2 }))).toMatchObject({ data: expect.any(Array), meta: { page: 2, limit: 10, total } });
    expect((await list({ limit: 10 })).data).toHaveLength(10);
  });

  it('upcoming first by arrival, then the rest latest arrival first, ties by guest name', async () => {
    const tie = [await book('978', 9, { guestName: 'Zed Tie' }), await book('979', 9, { guestName: 'Amy Tie' })];
    const rows = (await list()).data;
    const today = ctx.today;
    const isUpcoming = (b: any) => ['REQUESTED', 'CONFIRMED', 'ARRIVING'].includes(b.status) && b.arrivalDate >= today;
    const firstRest = rows.findIndex((b: any) => !isUpcoming(b));
    expect(rows.slice(0, firstRest).every(isUpcoming)).toBe(true);
    expect(rows.slice(firstRest).some(isUpcoming)).toBe(false);
    const up = rows.slice(0, firstRest).map((b: any) => b.arrivalDate);
    expect(up).toEqual([...up].sort());
    const rest = rows.slice(firstRest).map((b: any) => b.arrivalDate);
    expect(rest).toEqual([...rest].sort().reverse());
    const at9 = rows.filter((b: any) => b.arrivalDate === day(9)).map((b: any) => b.guestName);
    expect(at9.indexOf('Amy Tie')).toBeLessThan(at9.indexOf('Zed Tie'));
    expect(tie).toHaveLength(2);
  });

  it('view=upcoming|expired|cancelled', async () => {
    const up = (await list({ view: 'upcoming' })).data;
    expect(up.length).toBeGreaterThan(0);
    expect(up.every((b: any) => ['REQUESTED', 'CONFIRMED', 'ARRIVING'].includes(b.status) && b.arrivalDate >= ctx.today)).toBe(true);
    expect(up.some((b: any) => b.arrivalDate === ctx.today)).toBe(true);
    const arrivals = up.map((b: any) => b.arrivalDate);
    expect(arrivals).toEqual([...arrivals].sort());

    const expired = (await list({ view: 'expired' })).data;
    expect(expired.length).toBeGreaterThan(0);
    expect(expired.every((b: any) => b.status === 'EXPIRED')).toBe(true);
    const cancelled = (await list({ view: 'CANCELLED' })).data;
    expect(cancelled.length).toBeGreaterThan(200);
    expect(cancelled.every((b: any) => b.status === 'CANCELLED')).toBe(true);
    const c = cancelled.map((b: any) => b.arrivalDate);
    expect(c).toEqual([...c].sort().reverse());
    await ctx.api().get(`${V1}/bookings`).query({ view: 'later' }).set(staff()).expect(400);
  });
});
