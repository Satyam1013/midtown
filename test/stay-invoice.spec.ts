import { bearer, bootApp, Ctx } from './helpers';

// Phase 10: GET /stays/:id/invoice (read only, from stored data), manual bills on the
// stay's invoice number, stayId on register lines.
const V1 = '/api/v1';
let ctx: Ctx;
let thali: string;
let price: number;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  for (const number of ['991', '992', '993', '994', '995']) {
    rooms[number] = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number, floor: 9, category: 'AC', roomType: 'AC Deluxe', singleRate: '1000.00', doubleRate: '1300.00' }).expect(201)).body.data.id;
  }
  thali = await ctx.menuId('Veg Thali');
  price = Number(((await ctx.model('MenuItem').findById(thali).lean()) as any).price.toString());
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
const counter = async () => ((await ctx.model('Counter').findOne({ key: 'stay-invoice-no' }).lean()) as any)?.seq ?? 0;
const invoice = async (id: string) => (await ctx.api().get(`${V1}/stays/${id}/invoice`).set(staff()).expect(200)).body.data;
const checkIn = async (room: string, phone: string, nights = 2, extra: object = {}) =>
  (await ctx.api().post(`${V1}/stays`).set(staff())
    .send({ roomId: rooms[room], guestName: `Guest ${room}`, phone, nights, guests: 2, guestAddress: 'MG Road, Indore', checkInDate: ctx.today, checkInTime: '13:10', ...extra })
    .expect(201)).body.data.stay;
const kot = async (stayId: string, billTo: string, qty = 1) =>
  (await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId, billTo, items: [{ menuItemId: thali, qty }] }).expect(201)).body.data.kot;

/** What the app does: per section, amounts before GST, then CGST + SGST at the section's (or line's) rate. */
function appTotal(inv: any) {
  let total = 0;
  for (const sec of inv.sections) {
    const byRate = new Map<number, number>();
    for (const l of sec.lines) {
      const r = l.gstRate ?? sec.gstRate;
      byRate.set(r, (byRate.get(r) ?? 0) + l.amount);
    }
    for (const [r, base] of byRate) total += base + Math.round(base * r) / 100;
  }
  return Math.round(total * 100) / 100;
}

describe('GET /stays/:id/invoice', () => {
  let stayId: string;
  let before: any;

  it('a checked-out stay: sections from stored data, totals equal the final bill, no number assigned by GET', async () => {
    const stay = await checkIn('991', '9771000001');
    stayId = stay.id;
    await ctx.api().put(`${V1}/stays/${stay.id}/bill-tax`).set(mgr()).send({ rates: { stay: 12, food: 5, other: 18 } }).expect(200);
    await kot(stay.id, 'ROOM', 2);
    const cancelled = await kot(stay.id, 'ROOM', 3);
    await ctx.api().patch(`${V1}/kots/${cancelled.id}`).set(mgr()).send({ status: 'CANCELLED' }).expect(200);
    const taxi = await ctx.model('ServiceRequest').create({ stayId: stay.id, key: 'taxi', label: 'Taxi', note: '' });
    await ctx.api().post(`${V1}/service-requests/${taxi._id}/charge`).set(staff()).send({ amount: '500.00', billTo: 'ROOM' }).expect(200);
    const wash = await ctx.model('ServiceRequest').create({ stayId: stay.id, key: 'laundry', label: 'Laundry pickup', note: '' });
    const order = (await ctx.api().post(`${V1}/laundry/orders`).set(mgr())
      .send({ source: 'ROOM_REQUEST', requestId: String(wash._id), billTo: 'ROOM', items: [{ name: 'Shirt', service: 'WASH_IRON', qty: 2, price: '60.00' }] }).expect(201)).body.data;
    for (const s of ['PICKED_UP', 'READY', 'DELIVERED']) await ctx.api().patch(`${V1}/laundry/orders/${order.id}`).set(mgr()).send({ status: s }).expect(200);

    // Running stay: no number yet, and reading it many times assigns none.
    const c0 = await counter();
    for (let i = 0; i < 5; i++) expect((await invoice(stay.id)).invoiceNo).toBe('');
    expect(await counter()).toBe(c0);
    const running = await invoice(stay.id);
    expect(appTotal(running)).toBe(running.total);

    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({ payment: { kind: 'ADVANCE', amount: '1000.00', mode: 'CASH', time: '10:00' } }).expect(200);
    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff())
      .send({ adjustments: [{ kind: 'DISCOUNT', section: 'all', amount: '100.00', reason: 'Regular' }], payments: [{ mode: 'UPI', amount: '1.00', time: '10:40' }], checkOutTime: '23:50' }).expect(200)).body.data;

    const c1 = await counter();
    const inv = await invoice(stay.id);
    expect(await counter()).toBe(c1);
    expect(inv).toMatchObject({
      invoiceNo: out.invoiceNo,
      roomNumber: '991',
      roomType: 'AC Deluxe',
      persons: 2,
      guest: { name: 'Guest 991', phone: '9771000001', address: 'MG Road, Indore', gstin: '' },
      checkInDate: ctx.today,
      checkInTime: '13:10',
      checkOutTime: '23:50',
    });
    const byKey = Object.fromEntries(inv.sections.map((s: any) => [s.key, s]));
    expect(Object.keys(byKey).sort()).toEqual(['food', 'other', 'stay']);
    expect(byKey.stay.gstRate).toBe(12);
    expect(byKey.stay.lines[0]).toMatchObject({ qty: 2, rate: 1300, amount: 2600 });
    // The discount is not taxed (GST is on the charges), so it carries its own rate 0.
    expect(byKey.stay.lines.find((l: any) => l.amount < 0)).toMatchObject({ amount: -100, gstRate: 0 });
    // Food: only the live order, with its time; cancelled orders are left out.
    expect(byKey.food).toMatchObject({ gstRate: 5, lines: [{ qty: 2, rate: price, amount: price * 2, description: expect.stringMatching(/^Veg Thali \(\d{2}:\d{2}\)$/) }] });
    // Laundry from a request counted once, with the taxi.
    expect(byKey.other.gstRate).toBe(18);
    expect(byKey.other.lines.map((l: any) => l.amount).sort()).toEqual([120, 500]);

    const bill = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect(inv.total).toBe(Number(bill.total));
    expect(appTotal(inv)).toBe(Number(bill.total));
    before = inv;
  });

  it('is unchanged after room rates and menu prices are edited', async () => {
    await ctx.api().patch(`${V1}/rooms/${rooms['991']}`).set(admin()).send({ singleRate: '5000.00', doubleRate: '6000.00' }).expect(200);
    await ctx.api().patch(`${V1}/menu/${thali}`).set(mgr()).send({ price: String(price + 100) + '.00' }).expect(200);
    expect(await invoice(stayId)).toEqual(before);
    await ctx.api().patch(`${V1}/menu/${thali}`).set(mgr()).send({ price: price.toFixed(2) }).expect(200);
  });

  it('early check-out: only the billed nights', async () => {
    const stay = await checkIn('992', '9771000002', 3);
    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(staff()).send({
      checkInDate: ctx.today, checkInTime: '13:10', checkOutDate: day(1), checkOutTime: '11:00', checkOut: day(1), earlyCheckout: true, billedNights: 1,
    }).expect(200);
    const inv = await invoice(stay.id);
    expect(inv.sections).toEqual([{ key: 'stay', gstRate: 0, lines: [expect.objectContaining({ qty: 1, rate: 1300, amount: 1300 })] }]);
    expect(inv.total).toBe(1300);
  });

  it('404 for an unknown stay, 403 for a role that may not see stays', async () => {
    await ctx.api().get(`${V1}/stays/64b000000000000000000000/invoice`).set(staff()).expect(404);
    await ctx.api().get(`${V1}/stays/${stayId}/invoice`).set(bearer(ctx.token.KITCHEN)).expect(403);
  });
});

describe('Manual bill at check-out (phase 11)', () => {
  it('changes no money figures and downloads again exactly as issued', async () => {
    const stay = await checkIn('993', '9771000003', 1);
    await ctx.api().put(`${V1}/stays/${stay.id}/bill-tax`).set(mgr()).send({ rates: { stay: 5, food: 0, other: 0 } }).expect(200);
    const real = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect(real.total).toBe('1365.00'); // 1300 + 5%

    // Staff typed a different room amount on the manual bill.
    const sections = [{ key: 'stay', gstRate: 5, lines: [{ description: 'Room tariff (typed)', qty: 1, rate: 999, amount: 999 }] }];
    const c0 = await counter();
    const out = (await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({
      payments: [{ mode: 'CASH', amount: '1365.00', time: '23:50' }],
      checkOutTime: '23:50',
      invoice: { generate: true, type: 'MANUAL', documents: ['combined'], sections },
    }).expect(200)).body.data;
    expect(out.invoiceNo).toBe(`MTH-${String(c0 + 1).padStart(6, '0')}`);

    // Money: the server's own figures, untouched by the typed bill.
    expect(out.settlement).toMatchObject({ amount: 1365, billTotal: 1365 });
    expect(out.folioBalance).toBe('0.00');
    const after = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect([after.total, after.paid, after.balance]).toEqual(['1365.00', '1365.00', '0.00']);
    const entries = (await ctx.model('DayRegisterEntry').find({ stayId: stay.id }).lean()) as any[];
    expect(entries.map((e) => e.amount.toString())).toEqual(['1365.00']);
    const customer = (await ctx.model('Customer').findById(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId).lean()) as any;
    expect(Number(customer.totalSpent.toString())).toBe(1365);

    // Stored with the real figures beside it.
    const issued = (await ctx.model('IssuedBill').findOne({ stayId: stay.id }).lean()) as any;
    expect(issued).toMatchObject({ type: 'MANUAL', documents: ['combined'], invoiceNo: out.invoiceNo, sections, issuedTotal: 1048.95, actualTotal: 1365, difference: -316.05 });
    expect(issued.actualSections[0]).toMatchObject({ key: 'stay', gstRate: 5, lines: [expect.objectContaining({ amount: 1300 })] });
    expect(issued.userId).toBeTruthy();

    // Downloads again as issued; the number and counter don't move.
    for (let i = 0; i < 3; i++) {
      const inv = await invoice(stay.id);
      expect(inv).toMatchObject({ invoiceNo: out.invoiceNo, billType: 'MANUAL', documents: ['combined'], sections, total: 1365 });
    }
    expect(await counter()).toBe(c0 + 1);

    // The manual-bills report lists it against the real total.
    const report = (await ctx.api().get(`${V1}/reports/manual-bills`).query({ date: ctx.today }).set(mgr()).expect(200)).body.data;
    expect(report.rows).toContainEqual(expect.arrayContaining(['993', 'Guest 993', out.invoiceNo, 'combined', 1365, 1048.95, -316.05]));
  });

  it('NONE keeps the actual figures on download, with no number', async () => {
    const stay = await checkIn('995', '9771000005', 1);
    await ctx.api().post(`${V1}/stays/${stay.id}/checkout`).set(staff()).send({
      payments: [{ mode: 'CASH', amount: '1300.00', time: '23:50' }], checkOutTime: '23:50', invoice: { generate: false, type: 'NONE', documents: [], sections: [] },
    }).expect(200);
    const inv = await invoice(stay.id);
    expect(inv).toMatchObject({ invoiceNo: '', billType: null, sections: [{ key: 'stay', gstRate: 0, lines: [expect.objectContaining({ amount: 1300 })] }] });
  });
});

describe('Register lines carry stayId', () => {
  it('stay entries have stayId, manual ones and expenses null; the invoice answers for the stayId', async () => {
    const stay = await checkIn('994', '9771000004', 1, { advance: { amount: '500.00', mode: 'CASH', time: '12:00' } });
    await ctx.api().post(`${V1}/entries`).set(staff()).send({ time: '12:00', guestName: 'Walk by', type: 'Misc', mode: 'CASH', dc: 'CREDIT', amount: '50.00' }).expect(201);
    await ctx.api().post(`${V1}/expenses`).set(mgr()).send({ head: 'Tea', vendor: 'Stall', mode: 'CASH', amount: '20.00' }).expect(201);

    const entries = (await ctx.api().get(`${V1}/entries`).query({ date: ctx.today }).set(mgr()).expect(200)).body.data;
    for (const e of entries) expect(e).toHaveProperty('stayId');
    expect(entries.find((e: any) => e.type === 'Check-in' && e.stayId === stay.id)).toBeTruthy();
    expect(entries.find((e: any) => e.guestName === 'Walk by').stayId).toBeNull();

    const register = (await ctx.api().get(`${V1}/daybook/register`).query({ date: ctx.today }).set(mgr()).expect(200)).body.data;
    const lines = register.lines ?? register;
    for (const l of lines) expect(l).toHaveProperty('stayId');
    const advance = lines.find((l: any) => l.stayId === stay.id);
    expect(advance).toBeTruthy();
    expect(lines.find((l: any) => l.kind === 'expense').stayId).toBeNull();
    expect((await invoice(advance.stayId)).roomNumber).toBe('994');
  });
});
