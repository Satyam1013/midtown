import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { SeedModule } from './seed.module';

// One-off, idempotent. Run before menu items are edited: KOT lines already keep
// their own name and price; this gives lines without a category the category of
// the menu item they point at (deleted items included), so a later edit or
// delete of that item never changes how an old KOT reads. Lines whose item no
// longer exists at all get ''.
const log = new Logger('Migrate');

async function main() {
  const app = await NestFactory.createApplicationContext(SeedModule, { logger: ['error', 'warn', 'log'] });
  try {
    const db = app.get<Connection>(getConnectionToken());
    const menu = await db.collection('menu_items').find({}, { projection: { category: 1 } }).toArray();
    const categoryOf = new Map(menu.map((m) => [String(m._id), String(m.category ?? '')]));
    const kots = db.collection('kots');
    let changed = 0;
    for await (const kot of kots.find({ items: { $elemMatch: { category: { $exists: false } } } })) {
      const items = (kot.items as any[]).map((it) => (it.category === undefined ? { ...it, category: categoryOf.get(String(it.menuItemId)) ?? '' } : it));
      await kots.updateOne({ _id: kot._id }, { $set: { items } });
      changed++;
    }
    log.log(`KOTs given item categories: ${changed}`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
