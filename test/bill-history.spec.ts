import { bearer, bootApp, Ctx } from './helpers';

// Phase 12: bill history. GET /bills lists issued bills by business date; PUT /bills/:stayId
// saves corrections as versions without touching the number, the original or any money record.
const V1 = '/api/v1';
let ctx: Ctx;
const rooms: Record<string, string> = {};

beforeAll(async () => {
  ctx = await bootApp();
  for (const n of ['971', '972', '973', '974', '975', '976', '977']) {
    rooms[n] = (await ctx.api().post(`${V1}/rooms`).set(bearer(ctx.token.ADMIN))
      .send({ number: n, floor: 9, category: 'AC', roomType: 'AC Deluxe', singleRate: '2000.00', doubleRate: '2500.00' }).expect(201)).body.data.id;
  }
});

afterAll(async () => {
  await ctx.app.close();
});

const staff = () => bearer(ctx.token.STAFF);
const mgr = () => bearer(ctx.token.MANAGER);
const day = (n: number) => {
  const d = new Date(`${ctx.today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const counter = async () => ((await ctx.model('Counter').findOne({ key: 'stay-invoice-no' }).lean()) as any)?.seq ?? 0;
let seq = 0;
const checkIn = async (room: string) =>
  (await ctx.api().post(`${V1}/stays`).set(staff())
    .send({ roomId: rooms[room], guestName: `Bill ${room}`, phone: `97880${String(++seq).padStart(5, '0')}`, nights: 1, guests: 2, guestAddress: 'Old address', checkInDate: ctx.today, checkInTime: '09:00' })
    .expect(201)).body.data.stay;
const checkout = async (id: string, invoice?: object) =>
  (await ctx.api().post(`${V1}/stays/${id}/checkout`).set(staff())
    .send({ payments: [{ mode: 'CASH', amount: '2500.00', time: '23:50' }], checkOutTime: '23:50', ...(invoice ? { invoice } : {}) }).expect(200)).body.data;
const GENERATED = { generate: true, type: 'GENERATED', documents: ['combined'], sections: [] };
const list = async (from: string, to: string) => (await ctx.api().get(`${V1}/bills`).query({ from, to }).set(staff()).expect(200)).body.data.bills;
const edit = (stayId: string, body: object) => ctx.api().put(`${V1}/bills/${stayId}`).set(mgr()).send(body);
const correction = (over: object = {}) => ({
  guest: { name: 'Ravi Shah & Co', phone: '9800000001', address: 'New address', gstin: '22ABCDE1234F1Z5' },
  persons: 2,
  checkInDate: ctx.today, checkInTime: '09:00', checkOutDate: ctx.today, checkOutTime: '23:50',
  documents: ['combined'],
  sections: [{ key: 'stay', gstRate: 5, lines: [{ description: 'Room tariff', qty: 1, rate: 2400, amount: 2400 }] }],
  ...over,
});

const ids: Record<string, string> = {};

describe('GET /bills', () => {
  it('lists bills issued in the range, newest first; NONE left out; food slip and pre-phase-11 bills included', async () => {
    for (const n of ['971', '972', '973', '974', '975']) ids[n] = (await checkIn(n)).id;
    await checkout(ids['971'], GENERATED);
    await checkout(ids['972'], GENERATED);
    await checkout(ids['973'], { generate: false, type: 'NONE', documents: [], sections: [] });
    await checkout(ids['974'], { generate: false, type: 'GENERATED', documents: ['food'], sections: [] });
    await checkout(ids['975']); // an older app: a number, no record
    // Spread them over days: 971 ten days ago, 972 yesterday, 975 yesterday too (as a pre-phase-11 check-out).
    await ctx.model('IssuedBill').updateOne({ stayId: ids['971'] }, { $set: { businessDate: day(-10) } });
    await ctx.model('IssuedBill').updateOne({ stayId: ids['972'] }, { $set: { businessDate: day(-1), issuedTime: '08:00' } });
    await ctx.model('Stay').updateOne({ _id: ids['975'] }, { $set: { billDate: day(-1) } });

    const c = await counter();
    const bills = await list(day(-1), ctx.today);
    expect(await counter()).toBe(c);
    expect(bills.map((b: any) => b.roomNumber).sort()).toEqual(['972', '974', '975']);
    expect(bills[0].roomNumber).toBe('974'); // today, newest first
    expect(bills.map((b: any) => b.issuedDate)).toEqual([ctx.today, day(-1), day(-1)]);

    const slip = bills.find((b: any) => b.roomNumber === '974');
    expect(slip).toMatchObject({ invoiceNo: '', type: 'GENERATED', documents: ['food'], edited: false });
    const old = bills.find((b: any) => b.roomNumber === '975');
    expect(old).toMatchObject({ type: 'GENERATED', documents: ['combined'], edited: false, invoiceNo: expect.stringMatching(/^MTH-/) });
    const real = bills.find((b: any) => b.roomNumber === '972');
    expect(real).toMatchObject({
      stayId: ids['972'],
      invoiceNo: expect.stringMatching(/^MTH-\d{6}$/),
      issuedTime: '08:00',
      roomType: 'AC Deluxe',
      persons: 2,
      guest: { name: 'Bill 972', address: 'Old address', gstin: '' },
      checkInDate: ctx.today, checkInTime: '09:00', checkOutTime: '23:50',
      sections: [{ key: 'stay', gstRate: 0, lines: [expect.objectContaining({ qty: 1, rate: 2500, amount: 2500 })] }],
    });

    // Both ends included; outside the range left out.
    expect((await list(day(-10), day(-10))).map((b: any) => b.roomNumber)).toEqual(['971']);
    expect(await list(day(-9), day(-2))).toEqual([]);
    expect((await ctx.api().get(`${V1}/bills`).query({ from: ctx.today, to: day(-1) }).set(staff()).expect(400)).body.code).toBe('INVALID_RANGE');
    await ctx.api().get(`${V1}/bills`).query({ from: 'x', to: ctx.today }).set(staff()).expect(400);
    await ctx.api().get(`${V1}/bills`).query({ from: ctx.today, to: ctx.today }).set(bearer(ctx.token.KITCHEN)).expect(403);
  });
});

describe('PUT /bills/:stayId', () => {
  it('saves versions: the number and the original stay; no money record changes; the counter does not move', async () => {
    const stayId = ids['972'];
    const snap = async () => {
      const stay = (await ctx.model('Stay').findById(stayId).lean()) as any;
      return JSON.stringify({
        stay,
        customer: await ctx.model('Customer').findById(stay.customerId).lean(),
        settlement: await ctx.model('Settlement').find({ stayId }).lean(),
        folio: await ctx.model('FolioLine').find({ stayId }).lean(),
        entries: await ctx.model('DayRegisterEntry').find({ stayId }).lean(),
        credit: await ctx.model('CustomerCreditEntry').find({ customerId: stay.customerId }).lean(),
        days: await ctx.model('DayBook').find().lean(),
      });
    };
    const before = await snap();
    const c = await counter();
    const original = (await ctx.model('IssuedBill').findOne({ stayId }).lean()) as any;

    const first = (await edit(stayId, correction()).expect(200)).body.data;
    expect(first).toMatchObject({ stayId, invoiceNo: original.invoiceNo, edited: true, version: 1, issuedDate: day(-1), guest: { name: 'Ravi Shah & Co', gstin: '22ABCDE1234F1Z5' } });
    const second = (await edit(stayId, correction({ persons: 3, guest: { name: 'Ravi Shah', phone: '9800000001', address: 'New address', gstin: '' } })).expect(200)).body.data;
    expect(second).toMatchObject({ invoiceNo: original.invoiceNo, version: 2, persons: 3, guest: { name: 'Ravi Shah', gstin: '' } });

    // The original is kept as first issued; each save is a version with who and when.
    const saved = (await ctx.model('IssuedBill').findOne({ stayId }).lean()) as any;
    expect(saved.sections).toEqual(original.sections);
    expect(saved.documents).toEqual(original.documents);
    expect(saved.header).toEqual(original.header);
    expect(saved.invoiceNo).toBe(original.invoiceNo);
    expect(saved.versions.map((v: any) => [v.version, !!v.userId, v.savedAt instanceof Date])).toEqual([[1, true, true], [2, true, true]]);
    expect(saved.versions[0].header.guest.name).toBe('Ravi Shah & Co');
    expect(await ctx.model('AuditLog').countDocuments({ action: 'BILL_EDITED', stayId })).toBe(2);

    // Nothing else moved.
    expect(await snap()).toBe(before);
    expect(await counter()).toBe(c);

    // Both places download the latest version.
    const listed = (await list(day(-1), day(-1))).find((b: any) => b.stayId === stayId);
    expect(listed).toMatchObject({ edited: true, persons: 3, guest: { name: 'Ravi Shah' }, sections: correction().sections });
    const inv = (await ctx.api().get(`${V1}/stays/${stayId}/invoice`).set(staff()).expect(200)).body.data;
    expect(inv).toMatchObject({ invoiceNo: original.invoiceNo, persons: 3, guest: { name: 'Ravi Shah' }, sections: correction().sections, edited: true, roomNumber: '972' });
  });

  it('a pre-phase-11 bill: the first correction keeps its frozen figures as the original', async () => {
    const stayId = ids['975'];
    const actual = (await ctx.api().get(`${V1}/stays/${stayId}/invoice`).set(staff()).expect(200)).body.data;
    const c = await counter();
    const out = (await edit(stayId, correction()).expect(200)).body.data;
    expect(out).toMatchObject({ invoiceNo: actual.invoiceNo, edited: true, version: 1, issuedDate: day(-1) });
    const saved = (await ctx.model('IssuedBill').findOne({ stayId }).lean()) as any;
    expect(saved).toMatchObject({ origin: 'LEGACY', type: 'GENERATED', documents: ['combined'], invoiceNo: actual.invoiceNo, sections: actual.sections });
    expect(saved.header.guest.name).toBe('Bill 975');
    expect(await counter()).toBe(c);
  });

  it('validates the bill and refuses the number; 404 for no bill; 403 for desk staff', async () => {
    const stayId = ids['971'];
    const code = async (body: object) => (await edit(stayId, body).expect(400)).body;
    expect(await code(correction({ sections: [{ key: 'stay', gstRate: 5, lines: [] }] }))).toMatchObject({ code: 'BILL_EMPTY', message: 'A bill needs at least one line' });
    expect((await code(correction({ sections: [{ key: 'stay', gstRate: 5, lines: [{ description: '  ', qty: 1, rate: 1, amount: 1 }] }] }))).code).toBe('VALIDATION_ERROR');
    expect((await code(correction({ sections: [{ key: 'stay', gstRate: 5, lines: [{ description: 'x', qty: -1, rate: 1, amount: 1 }] }] }))).code).toBe('VALIDATION_ERROR');
    expect((await code(correction({ sections: [{ key: 'stay', gstRate: -5, lines: [{ description: 'x', qty: 1, rate: 1, amount: 1 }] }] }))).code).toBe('VALIDATION_ERROR');
    expect((await code(correction({ guest: { name: 'X', phone: '', address: '', gstin: '12345' } }))).code).toBe('VALIDATION_ERROR');
    expect((await code(correction({ invoiceNo: 'MTH-999999' }))).code).toBe('VALIDATION_ERROR');
    expect((await code(correction({ checkOutDate: day(-2) }))).code).toBe('CHECKOUT_BEFORE_CHECKIN');
    expect(((await ctx.model('IssuedBill').findOne({ stayId }).lean()) as any).versions).toEqual([]);

    await edit(ids['973'], correction()).expect(404); // NONE: no bill
    await edit('64b000000000000000000000', correction()).expect(404);
    const inHouse = await checkIn('976');
    await edit(inHouse.id, correction()).expect(404);
    await ctx.api().put(`${V1}/bills/${stayId}`).set(staff()).send(correction()).expect(403);
  });
});
