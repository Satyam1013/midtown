import { bearer, bootApp, Ctx } from './helpers';

// Phase 8: a checked-out stay shows every charge; the summary bill and the history total agree.
const V1 = '/api/v1';
let ctx: Ctx;
let roomId: string;
let thali: string;
let price: number;

beforeAll(async () => {
  ctx = await bootApp();
  roomId = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
    .send({ number: '981', floor: 9, category: 'AC', roomType: 'AC Standard', singleRate: '1000.00', doubleRate: '1300.00' }).expect(201)).body.data.id;
  thali = await ctx.menuId('Veg Thali');
  price = Number(((await ctx.model('MenuItem').findById(thali).lean()) as any).price.toString());
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
const kot = async (stayId: string, billTo: string, qty = 1) =>
  (await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId, billTo, items: [{ menuItemId: thali, qty }] }).expect(201)).body.data.kot;

describe('Stay bill in the summary and the customer history', () => {
  it('checked-out stay: food on several days, a priced service, room laundry from a request, discount, GST, credit', async () => {
    const stay = (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId, guestName: 'Bill Guest', phone: '9881000001', nights: 2 }).expect(201)).body.data.stay;
    await ctx.api().put(`${V1}/stays/${stay.id}/bill-tax`).set(mgr()).send({ rates: { stay: 12, food: 5, other: 0 } }).expect(200);

    // Food: two room-billed KOTs on different days; one cancelled, one paid at once.
    const day1 = await kot(stay.id, 'ROOM', 2);
    const day2 = await kot(stay.id, 'ROOM', 1);
    await ctx.model('Kot').updateOne({ _id: day1.id }, { $set: { businessDate: '2026-01-01' } });
    const cancelled = await kot(stay.id, 'ROOM', 3);
    await ctx.api().patch(`${V1}/kots/${cancelled.id}`).set(mgr()).send({ status: 'CANCELLED' }).expect(200);
    const payNow = await kot(stay.id, 'PAY_NOW', 1);
    await ctx.api().post(`${V1}/bills/settle`).set(staff()).send({ kotIds: [payNow.id], mode: 'CASH', time: '13:00' }).expect(200);

    // A priced service on the room, and a laundry request billed as a room laundry order (counted once).
    const taxi = await ctx.model('ServiceRequest').create({ stayId: stay.id, key: 'taxi', label: 'Taxi', note: '' });
    await ctx.api().post(`${V1}/service-requests/${taxi._id}/charge`).set(staff()).send({ amount: '500.00', billTo: 'ROOM' }).expect(200);
    await ctx.api().patch(`${V1}/service-requests/${taxi._id}`).set(staff()).send({ status: 'DONE' }).expect(200);
    const wash = await ctx.model('ServiceRequest').create({ stayId: stay.id, key: 'laundry', label: 'Laundry pickup', note: '' });
    const order = (await ctx.api().post(`${V1}/laundry/orders`).set(mgr())
      .send({ source: 'ROOM_REQUEST', requestId: String(wash._id), billTo: 'ROOM', items: [{ name: 'Shirt', service: 'WASH_IRON', qty: 2, price: '60.00' }] }).expect(201)).body.data;
    for (const s of ['PICKED_UP', 'READY', 'DELIVERED']) await ctx.api().patch(`${V1}/laundry/orders/${order.id}`).set(mgr()).send({ status: s }).expect(200);

    // Pay part, put the rest on credit (udhaar) at check-out, with a 100 discount.
    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ payment: { kind: 'ADVANCE', amount: '1000.00', mode: 'CASH', time: '10:00' } }).expect(200);
    const food = price * 3;
    const room = 2000;
    const tax = room * 0.12 + Math.round(food * 5) / 100;
    const total = room + food + 500 + 120 + tax - 100;
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ adjustments: [{ kind: 'DISCOUNT', section: 'all', amount: '100.00', reason: 'Regular' }], creditAmount: (total - 1000).toFixed(2), time: '11:00' }).expect(200);

    const summary = (await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(staff()).expect(200)).body.data;
    expect(summary.bill).toEqual({ room: '2000.00', food: food.toFixed(2), services: '500.00', laundry: '120.00', tax: tax.toFixed(2), discount: '100.00', total: total.toFixed(2) });
    expect(summary.total).toBe(total.toFixed(2));
    // Every order of every day, the excluded ones too, so the app can show them.
    expect(summary.foodOrders.map((k: any) => k.id).sort()).toEqual([day1.id, day2.id, cancelled.id, payNow.id].sort());
    expect(summary.foodOrders.find((k: any) => k.id === day1.id)).toMatchObject({ businessDate: '2026-01-01', billTo: 'ROOM', status: 'PLACED', items: [expect.objectContaining({ name: 'Veg Thali', qty: 2 })] });
    expect(summary.laundryOrders).toEqual([expect.objectContaining({ id: order.id, billTo: 'ROOM', requestId: String(wash._id), status: 'DELIVERED', amount: 120 })]);
    expect(summary.serviceRequests.find((r: any) => r.id === String(taxi._id))).toMatchObject({ price: 500, billTo: 'ROOM', status: 'DONE', stayStatus: 'CHECKED_OUT' });
    expect(summary.serviceRequests.find((r: any) => r.id === String(wash._id))).toMatchObject({ price: null, laundryOrderId: order.id });

    const customerId = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    const detail = (await ctx.api().get(`${V1}/customers/${customerId}`).set(mgr()).expect(200)).body.data;
    const row = detail.stays.find((s: any) => s.id === stay.id);
    // The credit line no longer lowers the total; the balance is 0 once it is on credit.
    expect(row).toMatchObject({ total: Number(total.toFixed(2)), paid: 1000, credit: Number((total - 1000).toFixed(2)), balance: 0 });
    expect(Number(summary.bill.total)).toBe(row.total);
    expect(detail.totalSpent).toBe(row.total);

    // The lists return a checked-out stay's records too.
    expect((await ctx.api().get(`${V1}/kots`).query({ stayId: stay.id }).set(mgr()).expect(200)).body.data).toHaveLength(4);
    expect((await ctx.api().get(`${V1}/laundry/orders`).query({ stayId: stay.id }).set(mgr()).expect(200)).body.data).toHaveLength(1);
    expect((await ctx.api().get(`${V1}/service-requests`).query({ stayId: stay.id }).set(staff()).expect(200)).body.data).toHaveLength(2);
  });

  it('a stay with nothing extra has empty arrays and a room-only bill', async () => {
    const plainRoom = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number: '982', floor: 9, category: 'AC', roomType: 'AC Standard', singleRate: '1000.00', doubleRate: '1300.00' }).expect(201)).body.data.id;
    const stay = (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: plainRoom, guestName: 'Plain', phone: '9881000002', nights: 1 }).expect(201)).body.data.stay;
    const s = (await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(staff()).expect(200)).body.data;
    expect(s).toMatchObject({ foodOrders: [], laundryOrders: [], serviceRequests: [], bill: { room: '1000.00', food: '0.00', services: '0.00', laundry: '0.00', tax: '0.00', discount: '0.00', total: '1000.00' } });
  });
});
