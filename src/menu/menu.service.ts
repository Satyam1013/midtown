import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { conflict, notFound } from '../common/errors';
import { toD128 } from '../common/utils/money';
import { UploadedFileLike } from '../customers/customer-documents.service';
import { ImageStorageService } from '../files/image-storage.service';
import { CreateMenuItemDto, UpdateMenuItemDto } from './dto/menu.dto';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { MenuItem } from './schemas/menu-item.schema';

const COLLATION = { locale: 'en', strength: 2 };
const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const FIELDS = 'name description price category isVeg photoUrl available';

@Injectable()
export class MenuService {
  constructor(
    @InjectModel(MenuItem.name) private readonly items: Model<MenuItem>,
    private readonly storage: ImageStorageService,
    private readonly audit: AuditService,
  ) {}

  list(onlyAvailable = false) {
    return this.items.find(onlyAvailable ? { available: true } : {}).select(FIELDS).sort({ category: 1, name: 1 }).lean();
  }

  async create(dto: CreateMenuItemDto) {
    const name = dto.name.trim();
    const category = dto.category.trim();
    const taken = () => conflict('MENU_ITEM_EXISTS', `${name} is already on the menu under ${category}`);
    if (await this.items.exists({ name, category }).collation(COLLATION)) throw taken();
    try {
      return await this.items.create({
        name,
        category,
        description: dto.description?.trim() ?? '',
        price: toD128(dto.price),
        isVeg: dto.isVeg ?? true,
        available: dto.available ?? true,
        photoUrl: null,
      });
    } catch (err: any) {
      if (err?.code === 11000) throw taken();
      throw err;
    }
  }

  /**
   * PATCH /menu/:id. Same rules as create (price > 0, one name per category
   * ignoring case). Past KOTs keep their own name, price and category, so
   * nothing already ordered or billed changes. Audited with old and new values.
   */
  async update(id: Types.ObjectId, dto: UpdateMenuItemDto, user: Principal) {
    const item = await this.items.findById(id);
    if (!item) throw notFound('Menu item');
    const before = this.snapshot(item);
    if (dto.name !== undefined) item.name = dto.name.trim();
    if (dto.category !== undefined) item.category = dto.category.trim();
    if (dto.description !== undefined) item.description = dto.description.trim();
    if (dto.price !== undefined) item.price = toD128(dto.price);
    if (dto.isVeg !== undefined) item.isVeg = dto.isVeg;
    if (dto.available !== undefined) item.available = dto.available;
    const oldPhoto = item.photoUrl;
    if (dto.photoUrl !== undefined) item.photoUrl = dto.photoUrl?.trim() || null;
    const taken = () => conflict('MENU_ITEM_EXISTS', `${item.name} is already on the menu under ${item.category}`);
    if (await this.items.exists({ _id: { $ne: id }, name: item.name, category: item.category }).collation(COLLATION)) throw taken();
    try {
      await item.save();
    } catch (err: any) {
      if (err?.code === 11000) throw taken();
      throw err;
    }
    // A photo the manager took off is deleted from storage.
    const dropped = oldPhoto && oldPhoto !== item.photoUrl ? ImageStorageService.idOf(oldPhoto) : null;
    if (dropped) await this.storage.remove(new Types.ObjectId(dropped));
    const after = this.snapshot(item);
    const changed = Object.keys(after).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((after as any)[k]));
    if (changed.length) {
      await this.audit.record(AuditAction.MENU_UPDATE, null, userObjectId(user), { menuItemId: String(id), old: pick(before, changed), new: pick(after, changed) }, null);
    }
    return this.items.findById(id).select(FIELDS).lean();
  }

  /**
   * DELETE /menu/:id: soft delete. The item leaves the menu and new KOTs refuse it;
   * KOTs pointing at it are untouched, and the name can be used again.
   */
  async remove(id: Types.ObjectId, user: Principal) {
    const item = await this.items.findOneAndUpdate({ _id: id }, { $set: { deletedAt: new Date(), available: false } });
    if (!item) throw notFound('Menu item');
    await this.audit.record(AuditAction.MENU_DELETE, null, userObjectId(user), { menuItemId: String(id), old: this.snapshot(item) }, null);
  }

  private snapshot(i: { name: string; category: string; description: string; price: Types.Decimal128; isVeg: boolean; available: boolean; photoUrl: string | null }) {
    return { name: i.name, category: i.category, description: i.description, price: i.price.toString(), isVeg: i.isVeg, available: i.available, photoUrl: i.photoUrl };
  }

  /** Saves the photo and points the item at it; the old photo is removed. */
  async setPhoto(id: Types.ObjectId, file: UploadedFileLike | undefined) {
    const item = await this.items.findById(id);
    if (!item) throw notFound('Menu item');
    const saved = await this.storage.save(file, { menuItemId: id });
    const old = ImageStorageService.idOf(item.photoUrl);
    item.photoUrl = saved.url;
    await item.save();
    if (old) await this.storage.remove(new Types.ObjectId(old));
    return item;
  }
}
