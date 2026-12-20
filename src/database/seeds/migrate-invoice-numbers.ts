import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Stay, StayStatus } from '../../stays/schemas/stay.schema';
import { Counter } from '../schemas/counter.schema';
import { SeedModule } from './seed.module';

// Phase 6, invoice numbers (MTH-000001 …).
//
//   npm run migrate:invoice-numbers
//
// 1. Gives every stay invoiceNo / invoiceCancelledAt / invoiceCancelledByUserId = null
//    where missing. Past check-outs are NOT numbered; in-house stays get a number when
//    their bill is printed or they check out.
// 2. Builds the unique index on invoiceNo (the app also builds it on start).
// 3. Shows the counter: with none yet, the first number will be MTH-000001.
// Safe to run again; nothing else changes.
const log = new Logger('Migrate');

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const stays = app.get<Model<Stay>>(getModelToken(Stay.name));
    const counters = app.get<Model<Counter>>(getModelToken(Counter.name));
    let changed = 0;
    for (const field of ['invoiceNo', 'invoiceCancelledAt', 'invoiceCancelledByUserId']) {
      const res = await stays.updateMany({ [field]: { $exists: false } }, { $set: { [field]: null } }).setOptions({ withDeleted: true });
      changed += res.modifiedCount;
    }
    log.log(`Stays given the new fields: ${changed} updates`);
    await stays.collection.createIndex(
      { invoiceNo: 1 },
      { unique: true, name: 'one_invoice_number', partialFilterExpression: { invoiceNo: { $type: 'string' } } },
    );
    log.log('Unique index one_invoice_number is in place');
    const numbered = await stays.countDocuments({ invoiceNo: { $type: 'string' } }).setOptions({ withDeleted: true });
    const inHouse = await stays.countDocuments({ status: StayStatus.IN_HOUSE, invoiceNo: null });
    const counter = await counters.findOne({ key: 'stay-invoice-no' }).lean();
    log.log(`Stays with a number: ${numbered}. In-house stays waiting for one: ${inHouse}.`);
    log.log(`Next invoice number: MTH-${String((counter?.seq ?? 0) + 1).padStart(6, '0')}`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err);
  process.exit(1);
});
