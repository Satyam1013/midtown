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
const phone = () => `97770${String(++seq).padStart(5, '0')}`;
const checkIn = async (number: string, extra: object = {}) =>
  (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: await ctx.roomId(number), guestName: `Guest ${number}`, phone: phone(), nights: 3, ...extra }).expect(201)).body.data.stay;
const pay = (stayId: string, kind: string, amount: string, mode: string) =>
  ctx.api().patch(`${V1}/stays/${stayId}`).set(mgr()).send({ payment: { kind, amount, mode, businessDate: ctx.today, time: '12:00', narration: `${kind} ${mode}` } });
const balanceOf = async (number: string) => (await ctx.api().get(`${V1}/rooms`).set(mgr()).expect(200)).body.data.find((r: any) => r.number === number).currentStay.balance;
const summary = async (stayId: string) => (await ctx.api().get(`${V1}/stays/${stayId}/summary`).set(mgr()).expect(200)).body.data;

describe('Stay summary', () => {
  it('a fresh stay has three empty-or-filled arrays; unknown stay is 404', async () => {
    const stay = await checkIn('101');
    const s = await summary(stay.id);
    expect(s).toEqual({
      nights: stay.nights, bookedNights: null, invoiceNo: null, checkOutDate: stay.checkOut, total: expect.any(String),
      guests: [expect.objectContaining({ name: 'Guest 101', isPrimary: true, removedAt: null })], payments: [], changes: [],
      foodOrders: [], laundryOrders: [], serviceRequests: [], bill: expect.objectContaining({ total: expect.any(String) }),
    });
    await ctx.api().get(`${V1}/stays/64b000000000000000000000/summary`).set(mgr()).expect(404);
  });

  it('after an advance, adding and removing a guest, extending and a refund', async () => {
    const stay = await checkIn('102', { guests: 1, advance: { amount: '3000.00', mode: 'UPI', time: '14:10' } });
    const added = (await ctx.api().post(`${V1}/stays/${stay.id}/guests`).set(staff()).send({ guests: 2, name: 'Sunil', phone: phone(), businessDate: ctx.today, time: '15:00' }).expect(201)).body.data;
    await ctx.api().post(`${V1}/stays/${stay.id}/guests/remove`).set(staff()).send({ guestId: added.guest.id, guests: 1, businessDate: day(1), time: '11:05', reason: 'Left' }).expect(200);
    await ctx.api().patch(`${V1}/stays/${stay.id}`).set(mgr()).send({ checkOut: day(4) }).expect(200);
    await pay(stay.id, 'REFUND', '500.00', 'CASH').expect(200);

    const s = await summary(stay.id);
    expect(s.guests).toEqual([
      expect.objectContaining({ name: 'Guest 102', isPrimary: true, removedAt: null, addedAt: ctx.today }),
      expect.objectContaining({ id: added.guest.id, name: 'Sunil', isPrimary: false, addedAt: ctx.today, removedAt: day(1) }),
    ]);
    // No ID numbers or file links.
    expect(JSON.stringify(s.guests)).not.toMatch(/number|url/i);

    expect(s.payments.map((p: any) => [p.kind, p.mode, p.dc, p.amount])).toEqual([
      ['ADVANCE', 'UPI', 'CREDIT', '3000.00'],
      ['REFUND', 'CASH', 'DEBIT', '500.00'],
    ]);

    expect(s.changes.map((c: any) => c.kind)).toEqual(['GUEST_ADDED', 'GUEST_REMOVED', 'EXTRA_NIGHTS']);
    expect(s.changes[0]).toMatchObject({ label: 'Guest added: Sunil (1 → 2 guests)', time: '15:00', byName: expect.any(String), estimated: false });
    expect(s.changes[1]).toMatchObject({ label: 'Guest removed: Sunil (2 → 1 guests)', businessDate: day(1), time: '11:05' });
    expect(s.changes[2]).toMatchObject({ label: expect.stringContaining('Stay extended: 3 nights → 4 nights'), fromRate: null, toRate: null });
    expect(s.changes[0].fromRate).not.toBeNull();

    // Charges at check-in + every change = the folio's charges; less what was paid = the balance to collect.
    const tariff = (await ctx.model('FolioLine').find({ stayId: stay.id }).lean()) as any[];
    const charges = tariff.filter((l) => !['PAYMENT', 'REFUND', 'CREDIT'].includes(l.source)).reduce((t, l) => t + Number(l.amount.toString()), 0);
    const paid = s.payments.reduce((t: number, p: any) => t + (p.dc === 'CREDIT' ? 1 : -1) * Number(p.amount), 0);
    expect(await balanceOf('102')).toBeCloseTo(charges - paid, 2);
    // Each change's amount is what it moved the folio by: the room charge at check-in plus the changes is today's charge.
    const atCheckIn = Number(stay.roomCharges[0].billed);
    expect(atCheckIn + s.changes.reduce((t: number, c: any) => t + Number(c.amount), 0)).toBeCloseTo(charges, 2);
  });
});

describe('Account transfer', () => {
  it('is accepted on a part payment and shown as ACCOUNT_TRANSFER', async () => {
    const stay = await checkIn('103');
    const before = (await ctx.api().get(`${V1}/daybook`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    const res = (await pay(stay.id, 'PART_PAYMENT', '1234.00', 'ACCOUNT_TRANSFER').expect(200)).body.data;
    expect(res.entry).toMatchObject({ mode: 'ACCOUNT_TRANSFER', amount: 1234 });
    const after = (await ctx.api().get(`${V1}/daybook`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    expect(after.credits - before.credits).toBeCloseTo(1234);

    const register = (await ctx.api().get(`${V1}/daybook/register`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    const lines = Array.isArray(register) ? register : register.lines ?? register.rows;
    expect(lines.find((l: any) => l.id === res.entry.id)).toMatchObject({ mode: 'ACCOUNT_TRANSFER' });
    const customer = ((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId;
    const history = (await ctx.api().get(`${V1}/customers/${customer}`).set(mgr()).expect(200)).body.data.payments;
    expect(history.find((p: any) => p.id === res.entry.id)).toMatchObject({ mode: 'ACCOUNT_TRANSFER' });
    expect((await summary(stay.id)).payments).toEqual([expect.objectContaining({ kind: 'PART_PAYMENT', mode: 'ACCOUNT_TRANSFER', amount: '1234.00' })]);
  });

  it('a manual entry can be corrected to it', async () => {
    const e = (await ctx.api().post(`${V1}/entries`).set(staff()).send({ time: '10:00', guestName: 'Transfer fix', type: 'Other receipt', mode: 'CASH', dc: 'CREDIT', amount: '77.00' }).expect(201)).body.data;
    expect((await ctx.api().patch(`${V1}/entries/${e.id}`).set(staff()).send({ mode: 'ACCOUNT_TRANSFER' }).expect(200)).body.data.mode).toBe('ACCOUNT_TRANSFER');
    expect(((await ctx.model('CashTxn').findOne({ entryId: e.id }).lean()) as any).mode).toBe('ACCOUNT_TRANSFER');
  });
});

describe('Customer credit payments', () => {
  const credit = (id: string, body: object) => ctx.api().post(`${V1}/customers/${id}/credit`).set(mgr()).send(body);

  it('nothing due, or more than due, is refused with the due in the message; racing payments cannot overpay', async () => {
    const stay = await checkIn('104');
    const id = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    const none = await credit(id, { kind: 'PAYMENT', amount: '10.00', mode: 'CASH' });
    expect([none.status, none.body.code, none.body.message]).toEqual([409, 'NO_CREDIT_DUE', 'No Credit Due currently. Receive payment only on the Due Credit.']);

    await credit(id, { kind: 'CHARGE', amount: '300.00' }).expect(201);
    const over = await credit(id, { kind: 'PAYMENT', amount: '300.01', mode: 'UPI' });
    expect([over.status, over.body.code]).toEqual([409, 'CREDIT_EXCEEDED']);
    expect(over.body.message).toContain('300.00');

    const results = await Promise.all([1, 2, 3].map(() => credit(id, { kind: 'PAYMENT', amount: '200.00', mode: 'CASH' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(Number(((await ctx.model('Customer').findById(id).lean()) as any).creditBalance.toString())).toBe(100);
  });
});

describe('Salary advances per staff member', () => {
  it('only that member, only that month, deleted ones left out', async () => {
    const make = async (name: string) => (await ctx.api().post(`${V1}/staff`).set(mgr()).send({ name, role: 'Waiter', shift: 'Morning', salary: '15000.00' }).expect(201)).body.data.id;
    const a = await make('Advance A');
    const b = await make('Advance B');
    const advance = async (staffId: string, amount: string) =>
      (await ctx.api().post(`${V1}/expenses`).set(mgr()).send({ head: 'Salary advance', staffId, amount, mode: 'CASH', time: '10:00' }).expect(201)).body.data;
    const one = await advance(a, '1500.00');
    const old = await advance(a, '700.00');
    const gone = await advance(a, '999.00');
    await advance(b, '400.00');
    const month = ctx.today.slice(0, 7);
    const prev = day(-40); // always in an earlier month
    await ctx.model('Expense').updateOne({ _id: old.id }, { $set: { businessDate: prev } });
    await ctx.api().delete(`${V1}/expenses/${gone.id}`).set(admin()).expect((r) => expect([200, 204]).toContain(r.status));

    const items = (await ctx.api().get(`${V1}/staff/${a}/advances`).query({ month }).set(mgr()).expect(200)).body.data.items;
    expect(items).toEqual([{ id: one.id, amount: '1500.00', businessDate: ctx.today }]);
    expect((await ctx.api().get(`${V1}/staff/${a}/advances`).query({ month: prev.slice(0, 7) }).set(mgr()).expect(200)).body.data.items).toEqual([{ id: old.id, amount: '700.00', businessDate: prev }]);
    expect((await ctx.api().get(`${V1}/staff/${b}/advances`).query({ month: '2020-01' }).set(mgr()).expect(200)).body.data.items).toEqual([]);
    await ctx.api().get(`${V1}/staff/${a}/advances`).query({ month: '2026-13' }).set(mgr()).expect(400);
  });
});

describe('Menu edit and delete', () => {
  it('old KOTs and bills keep what was ordered; deleted items leave the menu and are refused on new KOTs', async () => {
    const item = (await ctx.api().post(`${V1}/menu`).set(mgr()).send({ name: 'Paneer Roll', price: '120.00', category: 'Snacks', isVeg: true }).expect(201)).body.data;
    const stay = await checkIn('105');
    const kot = (await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId: stay.id, billTo: 'ROOM', items: [{ menuItemId: item.id, qty: 2 }] }).expect(201)).body.data.kot;
    const billBefore = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;

    expect((await ctx.api().patch(`${V1}/menu/${item.id}`).set(mgr()).send({ price: '0' }).expect(400)).body.code).toBe('VALIDATION_ERROR');
    const edited = (await ctx.api().patch(`${V1}/menu/${item.id}`).set(mgr()).send({ name: 'Paneer Kathi Roll', price: '150.00', category: 'Starters' }).expect(200)).body.data;
    expect(edited).toMatchObject({ name: 'Paneer Kathi Roll', price: 150, category: 'Starters', isVeg: true, photoUrl: null });
    await ctx.api().post(`${V1}/menu`).set(mgr()).send({ name: 'Veg Roll', price: '90.00', category: 'Starters' }).expect(201);
    expect((await ctx.api().patch(`${V1}/menu/${item.id}`).set(mgr()).send({ name: 'veg roll' }).expect(409)).body.code).toBe('MENU_ITEM_EXISTS');

    const rows = (await ctx.api().get(`${V1}/kots`).query({ stayId: stay.id }).set(mgr()).expect(200)).body.data;
    expect(rows.find((k: any) => k.id === kot.id).items).toEqual([expect.objectContaining({ menuItemId: item.id, name: 'Paneer Roll', qty: 2, price: 120, category: 'Snacks' })]);
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data).toEqual(billBefore);

    await ctx.api().delete(`${V1}/menu/${item.id}`).set(mgr()).expect(204);
    expect((await ctx.api().get(`${V1}/menu`).set(staff()).expect(200)).body.data.map((m: any) => m.id)).not.toContain(item.id);
    const refused = await ctx.api().post(`${V1}/kots`).set(staff()).send({ stayId: stay.id, billTo: 'ROOM', items: [{ menuItemId: item.id, qty: 1 }] });
    expect([refused.status, refused.body.code]).toEqual([409, 'ITEM_DELETED']);
    expect(refused.body.message).toContain('Paneer Kathi Roll');
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data).toEqual(billBefore);
    await ctx.api().post(`${V1}/menu`).set(mgr()).send({ name: 'Paneer Kathi Roll', price: '160.00', category: 'Starters' }).expect(201);

    const logs = (await ctx.model('AuditLog').find({ 'details.menuItemId': item.id }).sort({ createdAt: 1 }).lean()) as any[];
    expect(logs.map((l) => l.action)).toEqual(['MENU_UPDATE', 'MENU_DELETE']);
    expect(logs[0].details).toMatchObject({ old: { name: 'Paneer Roll', price: '120.00', category: 'Snacks' }, new: { name: 'Paneer Kathi Roll', price: '150.00', category: 'Starters' } });
    await ctx.api().patch(`${V1}/menu/${item.id}`).set(staff()).send({ price: '1.00' }).expect(403);
  });
});

describe('Account transfer at day close', () => {
  it('is left out of expected cash and counted in receipts', async () => {
    const stay = await checkIn('106');
    await pay(stay.id, 'PART_PAYMENT', '5000.00', 'ACCOUNT_TRANSFER').expect(200);
    await pay(stay.id, 'PART_PAYMENT', '250.00', 'CASH').expect(200);
    const book = (await ctx.api().get(`${V1}/daybook`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    const cash = (await ctx.model('CashTxn').find({ businessDate: ctx.today, mode: 'CASH' }).lean()) as any[];
    const netCash = cash.reduce((t, c) => t + (c.dc === 'CREDIT' ? 1 : -1) * Number(c.amount.toString()), 0);
    const closeRes = await ctx.api().post(`${V1}/business-day/close`).set(admin()).send({ businessDate: ctx.today, countedCash: '0', note: 'test close', time: '23:00' });
    if (closeRes.status !== 200) throw new Error(JSON.stringify(closeRes.body));
    const closed = closeRes.body.data;
    const expected = Number(closed.expectedCash ?? closed.day?.expectedCash);
    expect(expected).toBeCloseTo(book.openingBalance + netCash);
    const transfers = (await ctx.model('CashTxn').find({ businessDate: ctx.today, mode: 'ACCOUNT_TRANSFER' }).lean()) as any[];
    expect(transfers.reduce((t, c) => t + Number(c.amount.toString()), 0)).toBeGreaterThanOrEqual(5000);
    const summary = (await ctx.api().get(`${V1}/reports/summary`).query({ from: ctx.today, to: ctx.today }).set(admin()).expect(200)).body.data;
    expect(Number(summary.totalSales)).toBeGreaterThanOrEqual(5250);
  });
});
