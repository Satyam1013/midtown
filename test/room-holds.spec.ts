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
let seq = 0;
const created = (r: any) => {
  if (r.status !== 201) throw new Error(`expected 201, got ${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const book = (number: string, from: number, to: number, extra: object = {}) =>
  ctx.roomId(number).then((roomId) =>
    ctx.api().post(`${V1}/bookings`).set(staff())
      .send({ source: 'Phone', guestName: `Booker ${++seq}`, phone: `98880000${String(seq).padStart(2, '0')}`, roomId, pax: 1, arrivalDate: day(from), departureDate: day(to), ...extra }),
  );
const status = async (number: string) => ((await ctx.model('Room').findOne({ number }).lean()) as any).status;
const walkIn = async (number: string, nights: number, phone: string) =>
  ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: await ctx.roomId(number), guestName: 'Walk In', phone, nights });

describe('Booking a room (phase 9: the room is only a note)', () => {
  it('two bookings for the same room and dates are accepted, and so are overlapping ones', async () => {
    await book('301', 10, 13).then(created);
    await book('301', 10, 13).then(created);
    for (const [from, to] of [[12, 14], [9, 11], [11, 12]]) await book('301', from, to).then(created);
  });

  it('PATCH can move a booking onto a room another booking names for the same dates', async () => {
    await book('304', 10, 12).then(created);
    const b = (await book('303', 10, 12).then(created)).body.data;
    const moved = (await ctx.api().patch(`${V1}/bookings/${b.id}`).set(mgr()).send({ roomId: await ctx.roomId('304') }).expect(200)).body.data;
    expect(moved).toMatchObject({ roomNumber: '304' });
  });

  it('a room occupied until a date can be booked from that date, not the day before', async () => {
    await walkIn('302', 2, '9888100001').then(created); // checks out day(2)
    expect((await book('302', 1, 3)).status).toBe(409);
    await book('302', 2, 4).then(created);
  });

  it('room exists, type, capacity, out of order and maintenance are still checked', async () => {
    const missing = await ctx.api().post(`${V1}/bookings`).set(staff())
      .send({ source: 'Phone', guestName: 'Nowhere', phone: '9888000098', roomId: '64b000000000000000000000', pax: 1, arrivalDate: day(20), departureDate: day(21) });
    expect(missing.status).toBe(404);
    const deluxe = (await ctx.api().get(`${V1}/room-types`).set(staff()).expect(200)).body.data.find((t: any) => t.name === 'Deluxe').id;
    expect((await book('305', 20, 21, { roomTypeId: deluxe })).body.code).toBe('ROOM_NOT_AVAILABLE'); // 305 is Executive
    await ctx.api().patch(`${V1}/rooms/${await ctx.roomId('305')}`).set(admin()).send({ sleeps: 1 }).expect(200);
    expect((await book('305', 20, 21, { pax: 2 })).body).toMatchObject({ code: 'ROOM_NOT_AVAILABLE', message: expect.stringContaining('sleeps at most 1') });

    const ooo = await ctx.roomId('306');
    await ctx.api().patch(`${V1}/rooms/${ooo}/status`).set(mgr()).send({ status: 'OOO' }).expect(200);
    expect((await book('306', 20, 21)).body.code).toBe('ROOM_NOT_AVAILABLE');
    await ctx.api().patch(`${V1}/rooms/${ooo}/status`).set(mgr()).send({ status: 'VACANT' }).expect(200);
    await ctx.api().patch(`${V1}/rooms/${ooo}/status`).set(mgr()).send({ status: 'MAINTENANCE', expectedBackDate: day(25) }).expect(200);
    expect((await book('306', 20, 21)).body).toMatchObject({ code: 'ROOM_NOT_AVAILABLE', message: expect.stringContaining('maintenance') });
    await book('306', 25, 26).then(created);

    expect((await ctx.api().post(`${V1}/bookings`).set(staff()).send({ source: 'Phone', guestName: 'No room', phone: '9888000099', pax: 1, arrivalDate: day(30), departureDate: day(31) }).expect(400)).body.code).toBe('VALIDATION_ERROR');
  });

  it('two bookings sent together for the same room are both accepted', async () => {
    const results = await Promise.all([book('204', 40, 42), book('204', 41, 43)]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
  });
});

describe('Rooms named on bookings stay free', () => {
  it('the room shows VACANT while only a booking (for today) names it', async () => {
    await book('101', 0, 2).then(created);
    expect(await status('101')).toBe('VACANT');
    const row = (await ctx.api().get(`${V1}/rooms`).set(mgr()).expect(200)).body.data.find((r: any) => r.number === '101');
    expect(row.status).toBe('VACANT');
    expect(row.prebooking).toMatchObject({ arrivalDate: ctx.today, departureDate: day(2) }); // shown as information
  });

  it('a room named on a booking can be checked in by another guest, and shifted into', async () => {
    const booking = (await book('102', 0, 3).then(created)).body.data;
    await walkIn('102', 2, '9888100002').then(created);
    expect(await status('102')).toBe('OCCUPIED');
    // The booking itself is untouched: still waiting, still noting 102.
    expect(((await ctx.model('Booking').findById(booking.id).lean()) as any)).toMatchObject({ status: 'CONFIRMED' });

    await book('106', 0, 2).then(created);
    const other = (await walkIn('203', 1, '9888100003').then(created)).body.data.stay;
    await ctx.api().post(`${V1}/stays/${other.id}/shift`).set(staff()).send({ toRoomId: await ctx.roomId('106'), guests: 1, businessDate: ctx.today, time: '10:00' }).expect(200);
    expect(await status('106')).toBe('OCCUPIED');
  });

  it('a future booking does not stop a walk-in over those nights', async () => {
    await book('103', 3, 5).then(created);
    await walkIn('103', 4, '9888100005').then(created);
  });

  it('check-in from a booking into another room marks it CHECKED_IN and keeps the booking\'s room', async () => {
    const booking = (await book('104', 0, 2).then(created)).body.data;
    const stay = (await ctx.api().post(`${V1}/stays`).set(staff())
      .send({ roomId: await ctx.roomId('105'), guestName: 'Booked Guest', phone: '9888100004', nights: 2, bookingId: booking.id }).expect(201)).body.data.stay;
    expect(String(((await ctx.model('Stay').findById(stay.id).lean()) as any).roomId)).toBe(await ctx.roomId('105'));
    const saved = (await ctx.model('Booking').findById(booking.id).lean()) as any;
    expect(saved.status).toBe('CHECKED_IN');
    expect(String(saved.roomId)).toBe(await ctx.roomId('104'));
    expect(saved.checkedInRoomIds.map(String)).toEqual([await ctx.roomId('105')]);
    expect([await status('104'), await status('105')]).toEqual(['VACANT', 'OCCUPIED']);
    const row = (await ctx.api().get(`${V1}/bookings`).set(mgr()).expect(200)).body.data.find((b: any) => b.id === booking.id);
    expect(row).toMatchObject({ roomNumber: '104', checkedInRoomNumbers: ['105'] });
  });

  it('a booking with no roomId on check-in still goes into its noted room', async () => {
    const booking = (await book('206', 0, 1).then(created)).body.data;
    const stay = (await ctx.api().post(`${V1}/stays`).set(staff()).send({ guestName: 'Booked', phone: '9888100008', nights: 1, bookingId: booking.id }).expect(201)).body.data.stay;
    expect(String(((await ctx.model('Stay').findById(stay.id).lean()) as any).roomId)).toBe(await ctx.roomId('206'));
  });

  it('GET /rooms/available does not subtract rooms named on bookings', async () => {
    const free = (await ctx.api().get(`${V1}/rooms/available`).query({ from: day(10), to: day(13) }).set(staff()).expect(200)).body.data.map((r: any) => r.number);
    expect(free).toContain('301'); // named on bookings for 10–13
    await ctx.api().get(`${V1}/rooms/available`).query({ from: day(3), to: day(3) }).set(staff()).expect(400);
  });

  it('a room left PREBOOKED from before reads VACANT, takes a walk-in, and is reset when the day starts', async () => {
    const [a, b] = [await ctx.roomId('201'), await ctx.roomId('202')];
    await ctx.model('Room').updateMany({ _id: { $in: [a, b] } }, { $set: { status: 'PREBOOKED' } });
    const rows = (await ctx.api().get(`${V1}/rooms`).set(mgr()).expect(200)).body.data;
    expect(rows.find((r: any) => r.number === '201').status).toBe('VACANT');
    await walkIn('201', 1, '9888100009').then(created);
    expect(await status('201')).toBe('OCCUPIED');

    await ctx.api().post(`${V1}/business-day/close`).set(admin()).send({ businessDate: ctx.today, countedCash: '0', note: 'test', time: '23:00' }).expect(200);
    expect(await status('202')).toBe('VACANT');
    const last = (await ctx.api().get(`${V1}/business-day/current`).set(admin()).expect(200)).body.data.lastClosingBalance;
    await book('205', 1, 3).then(created);
    await ctx.api().post(`${V1}/business-day/start`).set(admin()).send({ businessDate: day(1), openingBalance: String(last), time: '08:00' }).expect(200);
    expect(await status('205')).toBe('VACANT'); // the arrival day starting doesn't hold it either
  });
});
