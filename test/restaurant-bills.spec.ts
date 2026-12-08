import { bearer, bootApp, Ctx } from './helpers';

const V1 = '/api/v1';
let ctx: Ctx;
let thali: string;
let price: number;
let waiter: any;

beforeAll(async () => {
  ctx = await bootApp();
  thali = await ctx.menuId('Veg Thali');
  price = Number(((await ctx.model('MenuItem').findById(thali).lean()) as any).price.toString());
  waiter = (await ctx.api().get(`${V1}/staff`).set(bearer(ctx.token.STAFF)).expect(200)).body.data[0];
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
const order = async (table: string, extra: object = {}) =>
  (await ctx.api().post(`${V1}/kots`).set(staff()).send({ tableLabel: table, billTo: 'PAY_NOW', items: [{ menuItemId: thali, qty: 2 }], ...extra }).expect(201)).body.data.kot;
const settle = (body: object) => ctx.api().post(`${V1}/bills/settle`).set(staff()).send({ mode: 'CASH', time: '13:05', ...body });
const linesFor = (number: number) => ctx.model('DayRegisterEntry').find({ narration: new RegExp(`#${number}\\b`) }).lean();
const uid = () => `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const bill = (body: object) =>
  ctx.api().post(`${V1}/bills`).set(staff()).send({ tableLabel: 'T9', items: [{ menuItemId: thali, qty: 1 }], mode: 'UPI', time: '20:10', ...body });

describe('POST /bills/settle', () => {
  it('without amount: the register gets the menu total, one line, labelled a restaurant sale', async () => {
    const k = await order('T1');
    const res = (await settle({ kotIds: [k.id] }).expect(200)).body.data;
    expect(res).toMatchObject({ total: (price * 2).toFixed(2), menuTotal: (price * 2).toFixed(2), amount: (price * 2).toFixed(2), difference: '0.00', adjustment: 'NONE' });
    const lines: any[] = await linesFor(k.number);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ businessDate: ctx.today, time: '13:05', mode: 'CASH', type: 'Restaurant', source: 'RESTAURANT', guestName: 'T1' });
    expect(Number(lines[0].amount.toString())).toBe(price * 2);
    expect(lines[0].narration).toBe(`Restaurant sale: KOT #${k.number}`);
  });

  it('amount below the menu total: register gets the amount, difference kept as a discount; reprint shows it', async () => {
    const k = await order('T2');
    const amount = (price * 2 - 40).toFixed(2);
    const res = (await settle({ kotIds: [k.id], amount, customerName: 'Mr Rao', mode: 'UPI' }).expect(200)).body.data;
    expect(res).toMatchObject({ amount, total: (price * 2).toFixed(2), difference: '-40.00', adjustment: 'DISCOUNT', mode: 'UPI' });
    const [line]: any[] = await linesFor(k.number);
    expect(Number(line.amount.toString())).toBe(price * 2 - 40);
    expect(line.guestName).toBe('Mr Rao');
    expect(line.narration).toContain(`KOT #${k.number}`);
    expect(line.narration).toContain('discount 40.00');

    const row = (await ctx.api().get(`${V1}/kots`).set(mgr()).expect(200)).body.data.find((r: any) => r.id === k.id);
    expect(Number(row.amountReceived)).toBe(price * 2 - 40);
    expect(row.settlement).toMatchObject({ adjustment: 'DISCOUNT', name: 'Mr Rao', kotNumbers: [k.number], mode: 'UPI', time: '13:05' });
    expect(await ctx.model('AuditLog').exists({ action: 'KOT_BILL_ADJUSTMENT', 'details.numbers': k.number })).toBeTruthy();
  });

  it('amount above the menu total is an extra charge; two KOTs make one line', async () => {
    const a = await order('T3');
    const b = await order('T3');
    const res = (await settle({ kotIds: [a.id, b.id], amount: price * 4 + 25 }).expect(200)).body.data;
    expect(res).toMatchObject({ adjustment: 'EXTRA_CHARGE', difference: '25.00', menuTotal: (price * 4).toFixed(2) });
    expect(await linesFor(a.number)).toHaveLength(1);
    expect((await linesFor(b.number))[0]._id).toEqual((await linesFor(a.number))[0]._id);
  });

  it('rejects zero, negative or malformed amounts and settles nothing', async () => {
    const k = await order('T4');
    for (const amount of ['0', '0.00', '-10', 'abc', '1.234']) {
      expect((await settle({ kotIds: [k.id], amount }).expect(400)).body.code).toBe('VALIDATION_ERROR');
    }
    expect(await linesFor(k.number)).toHaveLength(0);
    await settle({ kotIds: [k.id] }).expect(200);
    expect((await settle({ kotIds: [k.id] }).expect(409)).body.code).toBe('KOT_ALREADY_SETTLED');
  });
});

describe('POST /kots waiter', () => {
  it('keeps waiterId on pay-now orders; unknown waiter is 404', async () => {
    const k = await order('T5', { waiterId: waiter.id });
    expect(k.waiterId).toBe(waiter.id);
    await ctx.api().post(`${V1}/kots`).set(staff()).send({ tableLabel: 'T5', billTo: 'PAY_NOW', waiterId: '64b000000000000000000000', items: [{ menuItemId: thali, qty: 1 }] }).expect(404);
  });
});

describe('POST /bills', () => {
  it('places and settles together; the same requestId again returns the first bill and posts nothing', async () => {
    const requestId = uid();
    const first = (await bill({ requestId, amount: price - 10, waiterId: waiter.id }).expect(200)).body.data;
    expect(first).toMatchObject({ replayed: false, amount: (price - 10).toFixed(2), adjustment: 'DISCOUNT', kot: { billTo: 'PAY_NOW', waiterId: waiter.id, tableLabel: 'T9' } });
    expect(first.kot.settledAt).toBeTruthy();
    const again = (await bill({ requestId, amount: price - 10 }).expect(200)).body.data;
    expect(again).toMatchObject({ replayed: true, amount: first.amount, kot: { id: first.kot.id } });
    expect(again.entry.id).toBe(first.entry.id);
    expect(await ctx.model('Kot').countDocuments({ requestId })).toBe(1);
    expect(await linesFor(first.kot.number)).toHaveLength(1);
  });

  it('accepts an Idempotency-Key header; parallel duplicates make one bill', async () => {
    const key = uid();
    const send = () =>
      ctx.api().post(`${V1}/bills`).set(staff()).set('Idempotency-Key', key).send({ tableLabel: 'T10', items: [{ menuItemId: thali, qty: 1 }], mode: 'CASH', time: '20:30' });
    const results = await Promise.all([send(), send(), send()]);
    for (const r of results) expect(r.status).toBe(200);
    expect(new Set(results.map((r) => r.body.data.kot.id)).size).toBe(1);
    expect(await ctx.model('Kot').countDocuments({ requestId: key })).toBe(1);
    expect(await linesFor(results[0].body.data.kot.number)).toHaveLength(1);
  });

  it('nothing is saved when it fails; requestId is required', async () => {
    const requestId = uid();
    const before = await ctx.model('Kot').countDocuments();
    expect((await bill({ requestId, amount: '0' }).expect(400)).body.code).toBe('VALIDATION_ERROR');
    expect((await bill({ requestId, items: [{ menuItemId: '64b000000000000000000000', qty: 1 }] }).expect(404)).body.code).toBeTruthy();
    expect(await ctx.model('Kot').countDocuments()).toBe(before);
    expect((await bill({}).expect(400)).body.code).toBe('REQUEST_ID_REQUIRED');
    expect((await bill({ requestId: 'short' }).expect(400)).body.code).toBe('VALIDATION_ERROR');
  });
});
