import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { defaultLabel, labelKey, MAX_DOCUMENTS, uniqueLabel } from '../../customers/customer-documents.service';
import { SeedModule } from './seed.module';

// One-off, idempotent; nothing is deleted.
//  1. stays.guestAddress / guestGstin and customers.address / gstin: null where missing.
//  2. customer_documents: every live document gets a label (its own, else from its
//     type), unique per customer ignoring case ("Aadhaar", "Aadhaar 2").
//  3. customers.documentCount is recounted from the live documents.
//  4. The one-label-per-customer unique index is built.
// Customers with more than 3 documents keep them all and are listed at the end.
const log = new Logger('Migrate');

const NULL_FIELDS: Record<string, string[]> = {
  stays: ['guestAddress', 'guestGstin'],
  customers: ['address', 'gstin'],
};

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const db = app.get<Connection>(getConnectionToken());
    for (const [collection, fields] of Object.entries(NULL_FIELDS)) {
      for (const field of fields) {
        const res = await db.collection(collection).updateMany({ [field]: { $exists: false } }, { $set: { [field]: null } });
        log.log(`${collection}.${field}: ${res.modifiedCount} set to null`);
      }
    }

    const docs = db.collection('customer_documents');
    const live = await docs.find({ deletedAt: null }).sort({ customerId: 1, createdAt: 1, _id: 1 }).toArray();
    const byCustomer = new Map<string, typeof live>();
    for (const d of live) {
      const key = String(d.customerId);
      byCustomer.set(key, [...(byCustomer.get(key) ?? []), d]);
    }
    let labelled = 0;
    const overLimit: { customerId: string; name: string; phone: string | null; documents: string[] }[] = [];
    for (const [customerId, list] of byCustomer) {
      const taken = new Set<string>();
      const labels: string[] = [];
      for (const d of list) {
        const label = uniqueLabel(d.label || defaultLabel(d.type), taken);
        taken.add(labelKey(label));
        labels.push(label);
        if (label !== d.label || labelKey(label) !== d.labelKey) {
          await docs.updateOne({ _id: d._id }, { $set: { label, labelKey: labelKey(label) } });
          labelled++;
        }
      }
      if (list.length > MAX_DOCUMENTS) {
        const c = await db.collection('customers').findOne({ _id: new Types.ObjectId(customerId) });
        overLimit.push({ customerId, name: c?.name ?? '', phone: c?.phone ?? null, documents: labels });
      }
    }
    log.log(`customer_documents: ${labelled} of ${live.length} live documents labelled`);

    // documentCount drives "has document" and the limit, so it must match the live rows.
    let recounted = 0;
    const counts = new Map([...byCustomer].map(([id, list]) => [id, list.length]));
    const customers = await db.collection('customers').find({}, { projection: { documentCount: 1 } }).toArray();
    for (const c of customers) {
      const actual = counts.get(String(c._id)) ?? 0;
      if ((c.documentCount ?? 0) !== actual) {
        await db.collection('customers').updateOne({ _id: c._id }, { $set: { documentCount: actual } });
        recounted++;
      }
    }
    log.log(`customers.documentCount: ${recounted} corrected`);

    await docs.createIndex(
      { customerId: 1, labelKey: 1 },
      { unique: true, name: 'one_document_per_label', partialFilterExpression: { deletedAt: { $type: 'null' }, labelKey: { $type: 'string' } } },
    );
    log.log('customer_documents: index one_document_per_label ready');

    if (overLimit.length) {
      log.warn(`${overLimit.length} customer(s) have more than ${MAX_DOCUMENTS} documents; all were kept. They can replace one by label but not add more:`);
      for (const o of overLimit) log.warn(`  ${o.customerId} ${o.name} ${o.phone ?? '-'}: ${o.documents.join(', ')}`);
    } else {
      log.log(`No customer has more than ${MAX_DOCUMENTS} documents`);
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
