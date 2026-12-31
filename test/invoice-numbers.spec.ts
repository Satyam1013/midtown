import { bearer, bootApp, Ctx } from './helpers';

// Phase 6: every checked-out stay gets MTH-000001, MTH-000002, … once, never changed or reused.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  for (const n of ['951', '952', '953', '954', '955', '956', '957', '958', '959', '960', '961', '962', '963']) {
    rooms[n] = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number: n, floor: 9, category: 'AC', roomType: 'AC Standard', singleRate: '1000.00', doubleRate: '1300.00' }).expect(201)).body.data.id;
  }
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
let seq = 0;
const checkIn = async (room: string) =>
  (await ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: rooms[room], guestName: `Inv ${room}`, phone: `97770${String(++seq).padStart(5, '0')}`, nights: 1 }).expect(201)).body.data.stay;
const number = (id: string) => ctx.api().post(`${V1}/stays/${id}/invoice-number`).set(staff());
const checkout = (id: string, body: object = {}) =>
  ctx.api().post(`${V1}/stays/${id}/checkout`).set(staff()).send({ payments: [{ amount: '1000.00', mode: 'CASH', time: '11:00' }], ...body });
const counter = async () => ((await ctx.model('Counter').findOne({ key: 'stay-invoice-no' }).lean()) as any)?.seq ?? 0;
const fmt = (n: number) => `MTH-${String(n).padStart(6, '0')}`;

describe('Invoice numbers', () => {
  it('first number is MTH-000001; asking again returns the same; check-out after printing keeps it', async () => {
    const stay = await checkIn('951');
    expect((await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === '951').currentStay.invoiceNo).toBeNull();
    expect((await number(stay.id).send().expect(200)).body.data).toEqual({ invoiceNo: 'MTH-000001' });
    expect((await number(stay.id).expect(200)).body.data).toEqual({ invoiceNo: 'MTH-000001' });
    expect((await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === '951').currentStay.invoiceNo).toBe('MTH-000001');

    const out = (await checkout(stay.id).expect(200)).body.data;
    expect([out.invoiceNo, out.stay.invoiceNo]).toEqual(['MTH-000001', 'MTH-000001']);
    // Checked-out stays still answer with their number.
    expect((await number(stay.id).expect(200)).body.data).toEqual({ invoiceNo: 'MTH-000001' });
    expect(await counter()).toBe(1);

    const customerId = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    const history = (await ctx.api().get(`${V1}/customers/${customerId}`).set(bearer(ctx.token.MANAGER)).expect(200)).body.data.stays;
    expect(history.find((s: any) => s.id === stay.id).invoiceNo).toBe('MTH-000001');
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(bearer(ctx.token.MANAGER)).expect(200)).body.data.invoiceNo).toBe('MTH-000001');
  });

  it('check-out without printing assigns the next number', async () => {
    const stay = await checkIn('952');
    const before = await counter();
    expect((await checkout(stay.id).expect(200)).body.data.invoiceNo).toBe(fmt(before + 1));
  });

  it('parallel requests give distinct consecutive numbers; parallel requests for one stay give one number', async () => {
    const stays = await Promise.all(['953', '954', '955', '956'].map(checkIn));
    const before = await counter();
    const got = await Promise.all(stays.map((s) => number(s.id)));
    expect(got.every((r) => r.status === 200)).toBe(true);
    expect(got.map((r) => r.body.data.invoiceNo).sort()).toEqual([1, 2, 3, 4].map((i) => fmt(before + i)));

    const one = await checkIn('957');
    const same = await Promise.all([number(one.id), number(one.id), number(one.id)]);
    expect(new Set(same.map((r) => r.body.data.invoiceNo))).toEqual(new Set([fmt(before + 5)]));
    expect(await counter()).toBe(before + 5);
  });

  it('a failed check-out uses up no number', async () => {
    const stay = await checkIn('958');
    const other = await checkIn('961');
    const before = await counter();
    // Another stay already holds the next number, so the check-out fails after drawing it.
    await ctx.model('Stay').updateOne({ _id: other.id }, { $set: { invoiceNo: fmt(before + 1) } });
    const res = await checkout(stay.id);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await counter()).toBe(before);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any)).toMatchObject({ status: 'IN_HOUSE', invoiceNo: null });
    expect(await ctx.model('Settlement').exists({ stayId: stay.id })).toBeNull();

    await ctx.model('Stay').updateOne({ _id: other.id }, { $set: { invoiceNo: null } });
    expect((await checkout(stay.id).expect(200)).body.data.invoiceNo).toBe(fmt(before + 1));
  });

  it("a deleted stay's number is cancelled, with who and when, and never reused", async () => {
    const stay = await checkIn('959');
    const { invoiceNo } = (await number(stay.id).expect(200)).body.data;
    await ctx.api().delete(`${V1}/stays/${stay.id}`).set(bearer(ctx.token.ADMIN)).send({ reason: 'Wrong room' }).expect(204);
    const gone = (await ctx.model('Stay').findById(stay.id).setOptions({ withDeleted: true }).lean()) as any;
    expect(gone).toMatchObject({ invoiceNo, status: 'CANCELLED' });
    expect(gone.invoiceCancelledAt).toBeTruthy();
    expect(gone.invoiceCancelledByUserId).toBeTruthy();
    await number(stay.id).expect(404);

    const next = await checkIn('960');
    const n = (await number(next.id).expect(200)).body.data.invoiceNo;
    expect(n > invoiceNo).toBe(true);
    // The unique index refuses a second stay with the same number, deleted ones included.
    await expect(ctx.model('Stay').updateOne({ _id: next.id }, { $set: { invoiceNo } })).rejects.toThrow(/duplicate key/);
  });

  it('GET endpoints only read the number: summary and every other view leave the counter alone', async () => {
    const stay = await checkIn('962');
    const before = await counter();
    const mgr = bearer(ctx.token.MANAGER);
    const customerId = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/stays/${stay.id}`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/rooms`).set(mgr).expect(200)).body.data.find((r: any) => r.number === '962').currentStay.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/customers/${customerId}`).set(mgr).expect(200)).body.data.stays.find((s: any) => s.id === stay.id).invoiceNo).toBeNull();
    await ctx.api().get(`${V1}/stays/in-house`).set(mgr).expect(200);
    expect(await counter()).toBe(before);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any).invoiceNo).toBeNull();

    // Printing gives it, recorded with who and how.
    const { invoiceNo } = (await number(stay.id).expect(200)).body.data;
    expect(await counter()).toBe(before + 1);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any)).toMatchObject({ invoiceNo, invoiceNoSource: 'PRINT' });
    expect(await ctx.model('AuditLog').exists({ action: 'INVOICE_NUMBER', stayId: stay.id, 'details.source': 'PRINT' })).toBeTruthy();
  });

  it('unknown stay is 404', async () => {
    expect((await number('64b000000000000000000000').expect(404)).body.code).toBeTruthy();
  });
});
