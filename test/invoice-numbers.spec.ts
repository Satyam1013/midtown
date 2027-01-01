import { bearer, bootApp, Ctx } from './helpers';

// Phase 6 and 11: MTH-000001, MTH-000002, … given only at check-out, once, never changed or reused.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  for (const n of ['951', '952', '953', '954', '955', '956', '957', '958', '959', '960', '961', '962', '963', '964', '965', '966', '967', '968', '969']) {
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
const GENERATED = { generate: true, type: 'GENERATED', documents: ['combined'], sections: [] };
const NONE = { generate: false, type: 'NONE', documents: [], sections: [] };
/** A number the old print button gave before check-out: on the stay, and drawn from the counter. */
const oldPrint = async (id: string) => {
  const seqNo = ((await ctx.model('Counter').findOneAndUpdate({ key: 'stay-invoice-no' }, { $inc: { seq: 1 } }, { upsert: true, new: true }).lean()) as any).seq;
  await ctx.model('Stay').updateOne({ _id: id }, { $set: { invoiceNo: fmt(seqNo), invoiceNoSource: 'PRINT', invoiceNoAt: new Date() } });
  return fmt(seqNo);
};
const checkout = (id: string, body: object = {}) =>
  ctx.api().post(`${V1}/stays/${id}/checkout`).set(staff()).send({ payments: [{ amount: '1000.00', mode: 'CASH', time: '11:00' }], ...body });
const counter = async () => ((await ctx.model('Counter').findOne({ key: 'stay-invoice-no' }).lean()) as any)?.seq ?? 0;
const fmt = (n: number) => `MTH-${String(n).padStart(6, '0')}`;

describe('Invoice numbers', () => {
  it('generate true: the first number is MTH-000001, given at check-out; shown after, never while checked in', async () => {
    const stay = await checkIn('951');
    expect((await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === '951').currentStay.invoiceNo).toBeNull();
    const out = (await checkout(stay.id, { invoice: GENERATED }).expect(200)).body.data;
    expect([out.invoiceNo, out.stay.invoiceNo]).toEqual(['MTH-000001', 'MTH-000001']);
    expect(await counter()).toBe(1);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any)).toMatchObject({ invoiceNoSource: 'CHECKOUT', cancelledInvoiceNos: [] });

    const customerId = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    const history = (await ctx.api().get(`${V1}/customers/${customerId}`).set(bearer(ctx.token.MANAGER)).expect(200)).body.data.stays;
    expect(history.find((s: any) => s.id === stay.id).invoiceNo).toBe('MTH-000001');
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(bearer(ctx.token.MANAGER)).expect(200)).body.data.invoiceNo).toBe('MTH-000001');
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/invoice`).set(staff()).expect(200)).body.data.invoiceNo).toBe('MTH-000001');
  });

  it('generate false (no bill, or only the food slip) leaves the counter alone', async () => {
    const before = await counter();
    const a = await checkIn('952');
    expect((await checkout(a.id, { invoice: NONE }).expect(200)).body.data.invoiceNo).toBeNull();
    const b = await checkIn('953');
    expect((await checkout(b.id, { invoice: { generate: false, type: 'GENERATED', documents: ['food'], sections: [] } }).expect(200)).body.data.invoiceNo).toBeNull();
    expect(await counter()).toBe(before);
    expect((await ctx.api().get(`${V1}/stays/${a.id}/invoice`).set(staff()).expect(200)).body.data.invoiceNo).toBe('');
    expect(await ctx.model('IssuedBill').countDocuments({ stayId: { $in: [a.id, b.id] }, invoiceNo: null })).toBe(2);
  });

  it('NONE with generate true, or a bad invoice object, is 400 and changes nothing', async () => {
    const stay = await checkIn('954');
    const before = await counter();
    expect((await checkout(stay.id, { invoice: { ...NONE, generate: true } }).expect(400)).body).toMatchObject({ code: 'INVOICE_INVALID', message: expect.any(String) });
    expect((await checkout(stay.id, { invoice: { ...GENERATED, type: 'OTHER' } }).expect(400)).body.code).toBe('VALIDATION_ERROR');
    expect((await checkout(stay.id, { invoice: { ...GENERATED, documents: ['poster'] } }).expect(400)).body.code).toBe('VALIDATION_ERROR');
    expect(await counter()).toBe(before);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any).status).toBe('IN_HOUSE');
  });

  it('a checked-in stay with an old printed number: cancelled at check-out (who, when), then a new one or none', async () => {
    const a = await checkIn('955');
    const oldA = await oldPrint(a.id);
    expect((await ctx.api().get(`${V1}/rooms`).set(staff()).expect(200)).body.data.find((r: any) => r.number === '955').currentStay.invoiceNo).toBeNull();
    const before = await counter();
    const out = (await checkout(a.id, { invoice: GENERATED }).expect(200)).body.data;
    expect(out.invoiceNo).toBe(fmt(before + 1));
    const saved = (await ctx.model('Stay').findById(a.id).lean()) as any;
    expect(saved.invoiceNo).toBe(fmt(before + 1));
    expect(saved.cancelledInvoiceNos).toEqual([expect.objectContaining({ invoiceNo: oldA, cancelledAt: expect.any(Date), cancelledByUserId: expect.anything() })]);
    expect(await ctx.model('AuditLog').exists({ action: 'INVOICE_NUMBER_CANCELLED', stayId: a.id, 'details.invoiceNo': oldA })).toBeTruthy();

    const b = await checkIn('956');
    const oldB = await oldPrint(b.id);
    const mid = await counter();
    expect((await checkout(b.id, { invoice: NONE }).expect(200)).body.data.invoiceNo).toBeNull();
    expect(await counter()).toBe(mid);
    expect(((await ctx.model('Stay').findById(b.id).lean()) as any).cancelledInvoiceNos.map((c: any) => c.invoiceNo)).toEqual([oldB]);
    // Never given to another stay: the counter is past them.
    const c = await checkIn('957');
    const n = (await checkout(c.id, { invoice: GENERATED }).expect(200)).body.data.invoiceNo;
    expect([oldA, oldB]).not.toContain(n);
  });

  it('a request without `invoice` (older apps) works as before: keeps a printed number, else the next', async () => {
    const a = await checkIn('958');
    const old = await oldPrint(a.id);
    expect((await checkout(a.id).expect(200)).body.data.invoiceNo).toBe(old);
    const b = await checkIn('959');
    const before = await counter();
    expect((await checkout(b.id).expect(200)).body.data.invoiceNo).toBe(fmt(before + 1));
    expect(await ctx.model('IssuedBill').exists({ stayId: { $in: [a.id, b.id] } })).toBeNull();
  });

  it('a failed check-out uses up no number', async () => {
    const stay = await checkIn('960');
    const other = await checkIn('961');
    const before = await counter();
    // Another stay already holds the next number, so the check-out fails after drawing it.
    await ctx.model('Stay').updateOne({ _id: other.id }, { $set: { invoiceNo: fmt(before + 1) } });
    const res = await checkout(stay.id, { invoice: GENERATED });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await counter()).toBe(before);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any)).toMatchObject({ status: 'IN_HOUSE', invoiceNo: null });
    expect(await ctx.model('Settlement').exists({ stayId: stay.id })).toBeNull();
    expect(await ctx.model('IssuedBill').exists({ stayId: stay.id })).toBeNull();

    await ctx.model('Stay').updateOne({ _id: other.id }, { $set: { invoiceNo: null } });
    expect((await checkout(stay.id, { invoice: GENERATED }).expect(200)).body.data.invoiceNo).toBe(fmt(before + 1));
  });

  it('parallel check-outs get distinct consecutive numbers', async () => {
    const stays = await Promise.all(['962', '963', '964'].map(checkIn));
    const before = await counter();
    const got = await Promise.all(stays.map((s) => checkout(s.id, { invoice: GENERATED })));
    expect(got.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(got.map((r) => r.body.data.invoiceNo).sort()).toEqual([1, 2, 3].map((i) => fmt(before + i)));
    expect(await counter()).toBe(before + 3);
  });

  it('a second check-out of the same stay gives no second number: 409, or the first result with the same Idempotency-Key', async () => {
    const stay = await checkIn('965');
    const first = (await checkout(stay.id, { invoice: GENERATED }).set('Idempotency-Key', 'co-965-abcdef').expect(200)).body.data;
    const after = await counter();
    const replay = (await checkout(stay.id, { invoice: GENERATED }).set('Idempotency-Key', 'co-965-abcdef').expect(200)).body.data;
    expect(replay.invoiceNo).toBe(first.invoiceNo);
    expect((await checkout(stay.id, { invoice: GENERATED }).expect(409)).body).toMatchObject({ code: 'STAY_NOT_IN_HOUSE', message: 'This stay has already checked out' });
    expect(await counter()).toBe(after);
    expect(await ctx.model('IssuedBill').countDocuments({ stayId: stay.id })).toBe(1);
  });

  it('POST /stays/:id/invoice-number no longer gives a number', async () => {
    const stay = await checkIn('966');
    const before = await counter();
    expect((await number(stay.id).expect(200)).body.data).toEqual({ invoiceNo: null });
    expect(await counter()).toBe(before);
    const out = (await checkout(stay.id, { invoice: GENERATED }).expect(200)).body.data;
    expect((await number(stay.id).expect(200)).body.data).toEqual({ invoiceNo: out.invoiceNo });
    expect((await number('64b000000000000000000000').expect(404)).body.code).toBeTruthy();
  });

  it("a deleted stay's number is cancelled, with who and when, and never reused", async () => {
    const stay = await checkIn('967');
    const invoiceNo = await oldPrint(stay.id);
    await ctx.api().delete(`${V1}/stays/${stay.id}`).set(bearer(ctx.token.ADMIN)).send({ reason: 'Wrong room' }).expect(204);
    const gone = (await ctx.model('Stay').findById(stay.id).setOptions({ withDeleted: true }).lean()) as any;
    expect(gone).toMatchObject({ invoiceNo, status: 'CANCELLED' });
    expect(gone.invoiceCancelledAt).toBeTruthy();
    expect(gone.invoiceCancelledByUserId).toBeTruthy();

    const next = await checkIn('968');
    const n = (await checkout(next.id, { invoice: GENERATED }).expect(200)).body.data.invoiceNo;
    expect(n > invoiceNo).toBe(true);
    // The unique index refuses a second stay with the same number, deleted ones included.
    await expect(ctx.model('Stay').updateOne({ _id: next.id }, { $set: { invoiceNo } })).rejects.toThrow(/duplicate key/);
  });

  it('GET endpoints only read the number: summary and every other view leave the counter alone', async () => {
    const stay = await checkIn('969');
    const before = await counter();
    const mgr = bearer(ctx.token.MANAGER);
    const customerId = String(((await ctx.model('Stay').findById(stay.id).lean()) as any).customerId);
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/summary`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/stays/${stay.id}`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(mgr).expect(200)).body.data.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/stays/${stay.id}/invoice`).set(mgr).expect(200)).body.data.invoiceNo).toBe('');
    expect((await ctx.api().get(`${V1}/rooms`).set(mgr).expect(200)).body.data.find((r: any) => r.number === '969').currentStay.invoiceNo).toBeNull();
    expect((await ctx.api().get(`${V1}/customers/${customerId}`).set(mgr).expect(200)).body.data.stays.find((s: any) => s.id === stay.id).invoiceNo).toBeNull();
    await ctx.api().get(`${V1}/stays/in-house`).set(mgr).expect(200);
    await ctx.api().post(`${V1}/stays/${stay.id}/bill-prints`).set(staff())
      .send({ type: 'MANUAL', which: 'combined', amounts: { stay: '1000.00' }, actualAmounts: { stay: '1000.00' } }).expect(201);
    expect(await counter()).toBe(before);
    expect(((await ctx.model('Stay').findById(stay.id).lean()) as any).invoiceNo).toBeNull();
  });
});
