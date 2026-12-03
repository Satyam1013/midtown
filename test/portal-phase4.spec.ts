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
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const GSTIN = '27ABCDE1234F1Z5';
let seq = 0;
const phone = () => `96660${String(++seq).padStart(5, '0')}`;
const checkIn = (number: string, extra: object = {}) =>
  ctx.api().post(`${V1}/stays`).set(staff()).send({ roomId: undefined, guestName: `Guest ${number}`, phone: phone(), nights: 2, ...extra });
const checkInOk = async (number: string, extra: object = {}) =>
  (await checkIn(number, { roomId: await ctx.roomId(number), ...extra }).expect(201)).body.data;
const checkout = async (stayId: string) => {
  await ctx.api().post(`${V1}/stays/${stayId}/checkout`).set(staff()).send({}).expect(200);
  // Ready for the next check-in into the same room.
  const s = (await ctx.model('Stay').findById(stayId).lean()) as any;
  await ctx.model('Room').updateOne({ _id: s.roomId }, { $set: { status: 'VACANT' } });
};
const customer = async (id: string) => (await ctx.api().get(`${V1}/customers/${id}`).set(staff()).expect(200)).body.data;
const roomStay = async (number: string) => (await ctx.api().get(`${V1}/rooms`).set(mgr()).expect(200)).body.data.find((r: any) => r.number === number).currentStay;
const upload = (customerId: string, fields: Record<string, string>, name = 'id.png') => {
  const req = ctx.api().post(`${V1}/customers/${customerId}/documents`).set(staff());
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  return req.attach('file', PNG, name);
};

describe('Guest address and GSTIN at check-in', () => {
  it('without them: stay and customer have null, nothing else changes', async () => {
    const { stay, customer: c } = await checkInOk('101');
    expect(stay).toMatchObject({ guestAddress: null, guestGstin: null });
    expect(await roomStay('101')).toMatchObject({ guestAddress: null, guestGstin: null });
    expect(await customer(c.id)).toMatchObject({ address: null, gstin: null });
    await checkout(stay.id);
  });

  it('with them: kept on the stay as a snapshot and copied to the profile; GSTIN uppercased; tax unchanged', async () => {
    const p = phone();
    const plain = await checkInOk('102', { phone: p });
    const plainBill = (await ctx.api().get(`${V1}/stays/${plain.stay.id}/bill`).set(staff()).expect(200)).body.data;
    await checkout(plain.stay.id);

    const { stay, customer: c } = await checkInOk('102', { phone: p, guestAddress: '  12 MG Road, Pune  ', guestGstin: GSTIN.toLowerCase() });
    expect(c.id).toBe(plain.customer.id);
    expect(stay).toMatchObject({ guestAddress: '12 MG Road, Pune', guestGstin: GSTIN });
    expect(await roomStay('102')).toMatchObject({ guestAddress: '12 MG Road, Pune', guestGstin: GSTIN });
    expect(await customer(c.id)).toMatchObject({ address: '12 MG Road, Pune', gstin: GSTIN });
    const bill = (await ctx.api().get(`${V1}/stays/${stay.id}/bill`).set(staff()).expect(200)).body.data;
    expect([bill.total, bill.sections.map((s: any) => [s.key, s.taxable, s.cgst, s.sgst])]).toEqual([plainBill.total, plainBill.sections.map((s: any) => [s.key, s.taxable, s.cgst, s.sgst])]);

    // A later profile edit doesn't touch the stay.
    await ctx.api().patch(`${V1}/customers/${c.id}`).set(staff()).send({ address: 'New address', gstin: '29ABCDE1234F1Z5' }).expect(200);
    expect((await ctx.api().get(`${V1}/stays/${stay.id}`).set(staff()).expect(200)).body.data).toMatchObject({ guestAddress: '12 MG Road, Pune', guestGstin: GSTIN });
    await checkout(stay.id);
  });

  it('an empty or missing value does not erase the saved profile', async () => {
    const p = phone();
    const first = await checkInOk('103', { phone: p, guestAddress: 'Old Lane 1', guestGstin: GSTIN });
    await checkout(first.stay.id);
    const second = await checkInOk('103', { phone: p, guestAddress: '   ', guestGstin: '' });
    expect(second.stay).toMatchObject({ guestAddress: null, guestGstin: null });
    expect(await customer(first.customer.id)).toMatchObject({ address: 'Old Lane 1', gstin: GSTIN });
    await checkout(second.stay.id);
    const third = await checkInOk('103', { phone: p });
    expect(await customer(third.customer.id)).toMatchObject({ address: 'Old Lane 1', gstin: GSTIN });
    await checkout(third.stay.id);
  });

  it('an invalid GSTIN or a too-long address is 400 with a readable message, and no stay is made', async () => {
    const roomId = await ctx.roomId('104');
    for (const bad of [{ guestGstin: '27ABCDE1234F1Y5' }, { guestGstin: 'ABC' }, { guestGstin: 123 }, { guestAddress: 'x'.repeat(501) }]) {
      const res = await checkIn('104', { roomId, ...bad }).expect(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(res.body.message).toMatch(/GSTIN|address/);
    }
    expect(await ctx.model('Stay').countDocuments({ roomId })).toBe(0);
  });
});

describe('Selecting an existing customer', () => {
  it('search by part of the name or phone, any case, across all customers; card fields', async () => {
    const p = phone();
    const { stay, customer: c } = await checkInOk('105', { guestName: 'Rohini Deshpande', phone: p, vehicle: 'MH12AB1234', guestAddress: 'Kothrud', guestGstin: GSTIN });
    await checkout(stay.id);
    // Push them off the first page of the plain list.
    for (let i = 0; i < 3; i++) await ctx.model('Customer').create({ name: `Filler ${i}`, phone: phone(), visits: 1, lastVisitAt: new Date(Date.now() + 60_000) });

    for (const q of ['rohini', 'DESHP', p.slice(-6), p.slice(-3)]) {
      const rows = (await ctx.api().get(`${V1}/customers`).query({ q, limit: 20 }).set(staff()).expect(200)).body.data;
      expect([q, rows.map((r: any) => r.id)]).toEqual([q, [c.id]]);
      expect(rows[0]).toMatchObject({ id: c.id, name: 'Rohini Deshpande', phone: p, address: 'Kothrud', gstin: GSTIN, lastVehicle: 'MH12AB1234', visits: 1, hasDocument: false });
    }
    // A guest-app-only customer (no stay yet) is found by search too.
    const appOnly = await ctx.model('Customer').create({ name: 'Rohini App', phone: phone(), visits: 0, lastVisitAt: null });
    const rows = (await ctx.api().get(`${V1}/customers`).query({ q: 'rohini', limit: 20 }).set(staff()).expect(200)).body.data;
    expect(rows.map((r: any) => r.id).sort()).toEqual([c.id, String(appOnly._id)].sort());

    const detail = await customer(c.id);
    expect(detail).toMatchObject({ id: c.id, name: 'Rohini Deshpande', phone: p, address: 'Kothrud', gstin: GSTIN, lastVehicle: 'MH12AB1234', visits: 1, hasDocument: false, documents: [] });
    const look = (await ctx.api().get(`${V1}/customers/lookup`).query({ phone: p }).set(staff()).expect(200)).body.data.customer;
    expect(look).toMatchObject({ id: c.id, address: 'Kothrud', gstin: GSTIN, lastVehicle: 'MH12AB1234', visits: 1, hasDocument: false, documents: [] });
  });

  it('check-in with customerId links that customer and creates no duplicate, even with an edited name and phone', async () => {
    const p = phone();
    const first = await checkInOk('106', { guestName: 'Anil Kumar', phone: p });
    await checkout(first.stay.id);
    const before = await ctx.model('Customer').countDocuments();

    const second = await checkInOk('106', { customerId: first.customer.id, guestName: 'Anil K.', phone: phone(), guestAddress: 'Nashik' });
    expect(second.customer.id).toBe(first.customer.id);
    expect(second.stay.customerId).toBe(first.customer.id);
    expect(await ctx.model('Customer').countDocuments()).toBe(before);
    expect(await customer(first.customer.id)).toMatchObject({ visits: 2, address: 'Nashik', phone: p });
    await checkout(second.stay.id);

    const res = await checkIn('106', { roomId: await ctx.roomId('106'), customerId: '64b000000000000000000000' }).expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(await ctx.model('Customer').countDocuments()).toBe(before);
  });

  it('POST /stays/:id/guests returns the new guest\'s customerId, also for a guest with no phone', async () => {
    const { stay } = await checkInOk('201');
    const added = (await ctx.api().post(`${V1}/stays/${stay.id}/guests`).set(staff()).send({ name: 'Second Guest', guests: 2 }).expect(201)).body.data;
    expect(added.guest.customerId).toEqual(expect.any(String));
    await upload(added.guest.customerId, { type: 'AADHAAR', label: 'Aadhaar front' }).expect(201);
    await checkout(stay.id);
  });
});

describe('Half day attendance', () => {
  it('H is stored, read back and counts 0.5 present day', async () => {
    const staffIds = (await ctx.api().get(`${V1}/staff`).set(staff()).expect(200)).body.data.map((s: any) => s.id);
    const put = (body: object) => ctx.api().put(`${V1}/attendance`).set(mgr()).send(body);
    expect((await put({ staffId: staffIds[0], businessDate: ctx.today, mark: 'H' }).expect(200)).body.data.mark).toBe('H');
    expect((await put({ staffId: staffIds[1], businessDate: ctx.today, mark: 'half_day' }).expect(200)).body.data.mark).toBe('H');
    const bad = await put({ staffId: staffIds[0], businessDate: ctx.today, mark: 'X' }).expect(400);
    expect(bad.body.message).toMatch(/half day/);

    const rows = (await ctx.api().get(`${V1}/attendance`).query({ date: ctx.today }).set(mgr()).expect(200)).body.data;
    expect(rows.find((r: any) => String(r.staffId) === staffIds[0]).mark).toBe('H');

    // An admin fills in earlier days: two present, one half, one leave, one absent.
    const d = (n: number) => {
      const x = new Date(`${ctx.today}T00:00:00Z`);
      x.setUTCDate(x.getUTCDate() - n);
      return x.toISOString().slice(0, 10);
    };
    const month = ctx.today.slice(0, 7);
    const marks: [number, string][] = [[1, 'P'], [2, 'P'], [3, 'H'], [4, 'L'], [5, 'A']];
    for (const [n, mark] of marks) {
      if (d(n).slice(0, 7) !== month) continue;
      await ctx.api().put(`${V1}/attendance`).set(admin()).send({ staffId: staffIds[0], businessDate: d(n), mark }).expect(200);
    }
    const counted = marks.filter(([n]) => d(n).slice(0, 7) === month).map(([, m]) => m);
    const expected = counted.reduce((t, m) => t + (m === 'P' ? 1 : m === 'H' ? 0.5 : 0), 0.5);
    const sum = (await ctx.api().get(`${V1}/attendance/summary`).query({ month, staffId: staffIds[0] }).set(mgr()).expect(200)).body.data;
    expect(sum).toEqual([
      expect.objectContaining({
        staffId: staffIds[0],
        presentDays: expected,
        halfDays: 1 + counted.filter((m) => m === 'H').length,
        leave: counted.filter((m) => m === 'L').length,
        absent: counted.filter((m) => m === 'A').length,
      }),
    ]);
    await ctx.api().get(`${V1}/attendance/summary`).query({ month: '2026-13' }).set(mgr()).expect(400);

    const report = (await ctx.api().get(`${V1}/reports/staff`).query({ date: ctx.today }).set(admin()).expect(200)).body.data;
    expect(JSON.stringify(report)).toContain('Half day');
  });
});

describe('Multiple ID documents', () => {
  it('several per type, same label replaces, a fourth label is 400, old clients get a label from the type', async () => {
    const { stay, customer: c } = await checkInOk('202');
    const front = (await upload(c.id, { type: 'AADHAAR', label: 'Aadhaar front', number: '1234 5678 9012' }, 'front.jpg').expect(201)).body.data;
    expect(front).toMatchObject({ type: 'AADHAAR', label: 'Aadhaar front', number: 'XXXX9012', fileName: 'front.jpg', replaced: false, hasDocument: true });
    expect(front.documents).toHaveLength(1);

    const back = (await upload(c.id, { type: 'AADHAAR', label: 'Aadhaar back' }).expect(201)).body.data;
    expect(back.documents.map((d: any) => d.label).sort()).toEqual(['Aadhaar back', 'Aadhaar front']);

    // Same label, other case: replaces, the count stays 2 and the old file is gone.
    const again = (await upload(c.id, { type: 'AADHAAR', label: 'AADHAAR  FRONT' }, 'front2.jpg').expect(201)).body.data;
    expect(again).toMatchObject({ replaced: true, fileName: 'front2.jpg' });
    expect(again.documents).toHaveLength(2);
    expect(again.documents.find((d: any) => d.id === front.id)).toBeUndefined();
    expect(((await ctx.model('Customer').findById(c.id).lean()) as any).documentCount).toBe(2);

    // No label (old client): the type's name.
    const pan = (await upload(c.id, { type: 'PAN' }).expect(201)).body.data;
    expect(pan.label).toBe('PAN card');

    const fourth = await upload(c.id, { type: 'PASSPORT', label: 'Passport' }).expect(400);
    expect(fourth.body).toMatchObject({ code: 'DOCUMENT_LIMIT', message: 'A customer can have only 3 documents' });
    // Replacing still works at the limit.
    await upload(c.id, { type: 'PAN', label: 'pan card' }).expect(201);

    const detail = await customer(c.id);
    expect(detail.hasDocument).toBe(true);
    expect(detail.documents).toHaveLength(3);
    for (const d of detail.documents) expect(Object.keys(d)).toEqual(expect.arrayContaining(['id', 'type', 'label', 'number', 'fileUrl', 'fileName', 'createdAt']));

    await upload(c.id, { type: 'OTHER', label: 'x'.repeat(61) }).expect(400);
    const viaUrl = await ctx.api().post(`${V1}/customers/${c.id}/documents`).set(staff()).send({ type: 'AADHAAR', label: 'Aadhaar card', fileUrl: 'https://example.com/a.jpg', fileName: 'a.jpg' }).expect(400);
    expect(viaUrl.body.message).toMatch(/file itself/);
    await checkout(stay.id);
  });

  it('parallel uploads of new labels never go past 3', async () => {
    const { stay, customer: c } = await checkInOk('203');
    const results = await Promise.all(['One', 'Two', 'Three', 'Four', 'Five'].map((label) => upload(c.id, { type: 'OTHER', label })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 400).every((r) => r.body.code === 'DOCUMENT_LIMIT')).toBe(true);
    expect(await ctx.model('CustomerDocument').countDocuments({ customerId: c.id })).toBe(3);
    expect(((await ctx.model('Customer').findById(c.id).lean()) as any).documentCount).toBe(3);
    await checkout(stay.id);
  });

  it('check-in is never blocked by having fewer than 2 documents', async () => {
    const { stay, customer: c } = await checkInOk('204');
    expect((await customer(c.id)).documents).toHaveLength(0);
    await upload(c.id, { type: 'AADHAAR', label: 'Aadhaar card' }).expect(201);
    await checkout(stay.id);
  });

  it('merging two customers renumbers clashing labels instead of failing', async () => {
    const a = await checkInOk('205');
    const b = await checkInOk('206');
    await upload(a.customer.id, { type: 'AADHAAR', label: 'Aadhaar front' }).expect(201);
    await upload(b.customer.id, { type: 'AADHAAR', label: 'Aadhaar front' }).expect(201);
    await ctx.api().post(`${V1}/customers/${b.customer.id}/merge`).set(mgr()).send({ intoCustomerId: a.customer.id }).expect(200);
    expect((await customer(a.customer.id)).documents.map((d: any) => d.label).sort()).toEqual(['Aadhaar front', 'Aadhaar front 2']);
    await checkout(a.stay.id);
    await checkout(b.stay.id);
  });
});
