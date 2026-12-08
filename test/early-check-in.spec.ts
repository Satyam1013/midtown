// Must be set before the app boots; test/setup-env.ts turns the rule off for other suites.
process.env.EARLY_CHECK_IN_BEFORE = '08:00';

import { bearer, bootApp, Ctx } from './helpers';

const V1 = '/api/v1';
let ctx: Ctx;

beforeAll(async () => {
  ctx = await bootApp();
});

afterAll(async () => {
  await ctx.app.close();
});

const day = (n: number) => {
  const d = new Date(`${ctx.today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const checkIn = async (room: string, body: object) =>
  (await ctx.api().post(`${V1}/stays`).set(bearer(ctx.token.STAFF)).send({ roomId: await ctx.roomId(room), guestName: 'Early Guest', phone: `98770${room}11`.slice(0, 10), ...body }).expect(201)).body.data.stay;

describe('Check-in before 08:00 counts from the previous night', () => {
  it('01:00 on the day, leaving the next day at noon: 2 nights, first night the day before', async () => {
    const stay = await checkIn('101', { checkInDate: ctx.today, checkInTime: '01:00', checkOut: day(1), checkOutTime: '12:00' });
    expect(stay).toMatchObject({ checkIn: day(-1), checkOut: day(1), nights: 2, checkInDate: ctx.today, checkInTime: '01:00' });
  });

  it('07:59 shifts, 08:00 does not', async () => {
    expect(await checkIn('102', { checkInDate: ctx.today, checkInTime: '07:59', checkOut: day(1) })).toMatchObject({ checkIn: day(-1), nights: 2 });
    expect(await checkIn('103', { checkInDate: ctx.today, checkInTime: '08:00', checkOut: day(1) })).toMatchObject({ checkIn: ctx.today, nights: 1 });
  });

  it('with a night count, the early night is one of them', async () => {
    expect(await checkIn('104', { checkInDate: ctx.today, checkInTime: '03:30', nights: 1 })).toMatchObject({ checkIn: day(-1), checkOut: ctx.today, nights: 1 });
  });

  it('a business day still on the previous date is not shifted again', async () => {
    expect(await checkIn('105', { businessDate: day(-1), checkInDate: ctx.today, checkInTime: '01:00', checkOut: day(1) })).toMatchObject({ checkIn: day(-1), nights: 2 });
  });
});
