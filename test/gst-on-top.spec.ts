import { bearer, bootApp, Ctx } from './helpers';

// GST only as staff enter it: listed prices are before GST, the server never adds
// GST by itself, and GST at the rates saved with PUT /stays/:id/bill-tax is added
// on top, per section, once.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};
let food145: string;

beforeAll(async () => {
  ctx = await bootApp();
  const make = async (number: string, single: string, double: string) => {
    const res = await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number, floor: 8, category: 'AC', roomType: 'AC Standard', singleRate: single, doubleRate: double }).expect(201);
    rooms[number] = res.body.data.id;
  };
  await make('801', '1075.00', '1400.00');
  await make('802', '1075.00', '1400.00');
  await make('803', '2000.00', '2500.00');
  await make('804', '9000.00', '9500.00');
  await make('805', '1500.00', '1800.00');
  await make('806', '1075.00', '1400.00');
  food145 = (await ctx.api().post(`${V1}/menu`).set(mgr()).send({ name: 'Paneer Roll 145', price: '145.00', category: 'Snacks' }).expect(201)).body.data.id;
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
let seq = 0;
const checkIn = async (room: string, nights = 1, guests = 1) =>
  (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: rooms[room], guestName: `Guest ${room}`, phone: `95550${String(++seq).padStart(5, '0')}`, nights, guests }).expect(201)).body.data;
const balance = async (room: string) => (await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === room).currentStay.balance;
const currentStay = async (room: string) => (await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === room).currentStay;
const rates = (stayId: string, r: { stay: number; food: number; other: number }) => ctx.api().put(`${V1}/stays/${stayId}/bill-tax`).set(mgr()).send({ rates: r }).expect(200);
const food = (stayId: string, qty = 1) =>
  ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId, billTo: 'ROOM', items: [{ menuItemId: food145, qty }] }).expect(201);
const listedCharges = async (stayId: string) =>
  (await ctx.model('FolioLine').find({ stayId, source: { $in: ['TARIFF', 'FOOD', 'OTHER'] } }).lean()).reduce((t: number, l: any) => t + Number(l.amount.toString()), 0);
const gstLines = (stayId: string) => ctx.model('FolioLine').countDocuments({ stayId, source: 'GST' });
const vacate = (room: string) => ctx.model('Room').updateOne({ _id: rooms[room] }, { $set: { status: 'VACANT' } });

describe('GST only as staff enter it', () => {
  it('stay 1075 + food 145: no rate 1220; 0% 1220; 5% 1281; 18% then cleared; never counted twice', async () => {
    const { stay } = await checkIn('801');
    await food(stay.id);
    expect(await balance('801')).toBe(1220);
    expect((await currentStay('801')).billTax).toBeNull();
    expect(await gstLines(stay.id)).toBe(0);

    await rates(stay.id, { stay: 0, food: 0, other: 0 });
    expect(await balance('801')).toBe(1220);
    expect((await currentStay('801')).billTax).toMatchObject({ stay: 0, food: 0, other: 0 });
    expect(await gstLines(stay.id)).toBe(0);

    await rates(stay.id, { stay: 5, food: 5, other: 0 });
    expect(await balance('801')).toBe(1281); // 1220 + 53.75 + 7.25
    expect((await currentStay('801')).billTax).toMatchObject({ stay: 5, food: 5, other: 0 });
    // Saving the same rates again changes nothing.
    await rates(stay.id, { stay: 5, food: 5, other: 0 });
    expect(await balance('801')).toBe(1281);
    expect(await gstLines(stay.id)).toBe(2);

    const bill = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect(bill.sections.find((s: any) => s.key === 'STAY')).toMatchObject({ gstRate: 5, taxable: '1075.00', cgst: '26.88', sgst: '26.87', total: '1128.75' });
    expect(bill.sections.find((s: any) => s.key === 'FOOD')).toMatchObject({ gstRate: 5, taxable: '145.00', cgst: '3.63', sgst: '3.62', total: '152.25' });
    expect(bill).toMatchObject({ total: '1281.00', balance: '1281.00' });

    await rates(stay.id, { stay: 18, food: 5, other: 18 });
    expect(await balance('801')).toBe(1220 + 193.5 + 7.25);

    // Clearing: DELETE, or rates of 0.
    await ctx.api().delete(`${V1}/stays/${stay.id}/bill-tax`).set(mgr()).expect(200);
    expect(await balance('801')).toBe(1220);
    expect((await currentStay('801')).billTax).toBeNull();
    expect(await gstLines(stay.id)).toBe(0);
    await rates(stay.id, { stay: 5, food: 5, other: 0 });
    await rates(stay.id, { stay: 0, food: 0, other: 0 });
    expect(await balance('801')).toBe(1220);
  });

  it('paying exactly the balance at 5% checks out with no due and no customer credit', async () => {
    const { stay, customer } = await checkIn('802');
    await food(stay.id);
    await rates(stay.id, { stay: 5, food: 5, other: 0 });
    expect(await balance('802')).toBe(1281);
    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ payment: { amount: '1281.00', mode: 'UPI', time: '11:00' } }).expect(200)).body.data;
    expect(out).toMatchObject({ shortfall: 0, folioBalance: '0.00' });
    expect(out.settlement).toMatchObject({ billTotal: 1281, amount: 1281, shortfall: null, creditAmount: null });
    expect(out.finalBill).toMatchObject({ total: '1281.00', paid: '1281.00', balance: '0.00' });
    const c = (await ctx.api().get(`${V1}/customers/${customer.id}`).set(staff()).expect(200)).body.data;
    expect(c).toMatchObject({ dueAmount: '0.00', totalSpent: 1281 });
    expect(await ctx.model('CustomerCreditEntry').countDocuments({ customerId: customer.id })).toBe(0);
    await vacate('802');
  });

  it('food, extra night, extra guest and room shift add no GST of their own; at 0% the balance is exactly the listed charges', async () => {
    const { stay } = await checkIn('803', 1); // 2000
    await food(stay.id, 2); // 290
    expect(await balance('803')).toBe(2290);

    const nextDay = (await ctx.model('Stay').findById(stay.id).lean() as any).checkIn;
    const plus = (n: number) => { const d = new Date(`${nextDay}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ checkOut: plus(3) }).expect(200); // 3 nights × 2000
    expect(await balance('803')).toBe(6290);

    await ctx.api().post(`${V1}/stays/${stay.id}/guests`).set(staff()).send({ name: 'Second', guests: 2, businessDate: ctx.today, time: '18:00' }).expect(201); // 2500 a night from today
    const afterGuest = await balance('803');
    expect(afterGuest).toBe(await listedCharges(stay.id));
    expect(afterGuest).toBe(7790); // 3 × 2500 + 290

    await ctx.api().post(`${V1}/stays/${stay.id}/shift`).set(staff()).send({ toRoomId: rooms['805'], guests: 2, businessDate: ctx.today, time: '19:00' }).expect(200); // 1800 a night
    expect(await gstLines(stay.id)).toBe(0);
    const shifted = await balance('805');
    expect(shifted).toBe(await listedCharges(stay.id));
    expect(shifted).toBe(3 * 1800 + 290);

    // Rate 0 saved: still exactly the listed charges.
    await rates(stay.id, { stay: 0, food: 0, other: 0 });
    expect(await balance('805')).toBe(await listedCharges(stay.id));

    // With 5% saved, GST is the listed charges × 5%, once; a later KOT updates it.
    await rates(stay.id, { stay: 5, food: 5, other: 0 });
    expect(await balance('805')).toBe((3 * 1800 + 290) * 1.05);
    await food(stay.id);
    expect(await balance('805')).toBe((3 * 1800 + 435) * 1.05);
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({}).expect(200);
    await vacate('805');
    await vacate('803');
  });

  it('a room above 7,500 a night gets no automatic GST', async () => {
    const { stay } = await checkIn('804', 2);
    expect(await balance('804')).toBe(18000);
    expect(await gstLines(stay.id)).toBe(0);
    const bill = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect(bill.sections.find((s: any) => s.key === 'STAY')).toMatchObject({ gstRate: 0, cgst: '0.00', sgst: '0.00', total: '18000.00' });
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ payment: { amount: '18000.00', mode: 'CARD', time: '11:00' } }).expect(200);
    await vacate('804');
  });

  it('guest requests and laundry are charged their price; GST only at the saved "other" rate', async () => {
    const { stay } = await checkIn('806'); // 1075
    const req = await ctx.model('ServiceRequest').create({ stayId: stay.id, key: 'taxi', label: 'Taxi' });
    await ctx.api().post(`${V1}/service-requests/${req._id}/charge`).set(staff()).send({ amount: '200.00', billTo: 'ROOM' }).expect(200);
    expect(await balance('806')).toBe(1275);
    await rates(stay.id, { stay: 0, food: 0, other: 18 });
    expect(await balance('806')).toBe(1275 + 36);
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({ payment: { amount: '1311.00', mode: 'CASH', time: '11:00' } }).expect(200);
    await vacate('806');
  });

  it('adjustments are taken as entered: no GST is added to or taken out of them', async () => {
    const { stay } = await checkIn('802'); // 1075
    await rates(stay.id, { stay: 5, food: 0, other: 0 }); // 1128.75
    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ adjustments: [{ kind: 'DISCOUNT', section: 'STAY', amount: '100.00', reason: 'Regular guest' }], payment: { amount: '1028.75', mode: 'CASH', time: '11:00' } }).expect(200)).body.data;
    expect(out).toMatchObject({ shortfall: 0, folioBalance: '0.00' });
    await vacate('802');
  });

  it('PATCH /stays/:id takes a discount during the stay in the app\'s shape (DISCOUNT_FLAT, section all): the balance drops by exactly the amount', async () => {
    const { stay } = await checkIn('806'); // 1075
    await rates(stay.id, { stay: 5, food: 0, other: 0 }); // 1128.75
    const patch = (adjustments: object[]) => ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ adjustments });
    await patch([{ kind: 'DISCOUNT_FLAT', value: '100.00', section: 'all', amount: '100.00', businessDate: ctx.today, time: '11:33' }]).expect(200);
    expect(await balance('806')).toBe(1028.75);
    // GST stays on the charges: the discount comes off after it.
    expect(await gstLines(stay.id)).toBe(1);
    await patch([{ kind: 'DISCOUNT_PERCENT', value: '10', section: 'stay', amount: '50.00' }]).expect(200);
    expect(await balance('806')).toBe(978.75);

    const tooBig = await patch([{ kind: 'DISCOUNT_FLAT', section: 'all', amount: '5000.00' }]).expect(400);
    expect(tooBig.body).toMatchObject({ code: 'ADJUSTMENT_TOO_HIGH', message: expect.stringContaining('bill') });
    expect((await patch([{ kind: 'CASHBACK', section: 'all', amount: '1.00' }]).expect(400)).body.message).toMatch(/kind must be/);
    expect((await patch([{ kind: 'DISCOUNT', section: 'rooms', amount: '1.00' }]).expect(400)).body.message).toMatch(/section must be/);
    expect(await balance('806')).toBe(978.75);

    const logs = await ctx.model('AuditLog').countDocuments({ stayId: stay.id, action: 'STAY_ADJUSTMENT' });
    expect(logs).toBe(2);
    // Check-out takes the same shape and settles on the same figure.
    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ adjustments: [{ kind: 'DISCOUNT_FLAT', section: 'all', amount: '8.75' }], payment: { amount: '970.00', mode: 'CASH', time: '12:00' } }).expect(200)).body.data;
    expect(out).toMatchObject({ shortfall: 0, folioBalance: '0.00' });
    await vacate('806');
  });
});
