import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { SeedModule } from './seed.module';

// One-off, idempotent: the nullable fields added for check-in/check-out stamps
// and guest removal are written as null on existing documents, so every
// record has the same shape. Values are never guessed or overwritten: reads
// fall back to the stay's own dates and times while a stamp is null.
const log = new Logger('Migrate');

const FIELDS: Record<string, string[]> = {
  stays: ['checkInDate', 'checkInTime', 'checkOutDate', 'checkOutTime'],
  day_register_entries: ['checkInDate', 'checkInTime', 'checkOutDate', 'checkOutTime'],
  stay_guests: ['removedAt', 'removedByUserId', 'removedReason', 'removedOn'],
};

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const db = app.get<Connection>(getConnectionToken());
    for (const [collection, fields] of Object.entries(FIELDS)) {
      for (const field of fields) {
        const res = await db.collection(collection).updateMany({ [field]: { $exists: false } }, { $set: { [field]: null } });
        log.log(`${collection}.${field}: ${res.modifiedCount} set to null`);
      }
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
