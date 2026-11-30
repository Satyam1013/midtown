import { MAX_GUESTS } from '../../config/pricing';
import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { buildSchema, money, ref } from '../../database/build-schema';

// A guest added to a stay after check-in.
@Schema({ collection: 'stay_guests', timestamps: true })
export class StayGuest {
  @Prop(ref('Stay'))
  stayId: Types.ObjectId;

  @Prop({ type: String, trim: true, default: '' })
  name: string;

  @Prop({ type: String, default: '' })
  phone: string;

  @Prop(ref('Customer', { required: false }))
  customerId: Types.ObjectId | null;

  @Prop({ type: Date, required: true })
  addedAt: Date;

  /** The date the guest joined; nights from it on are repriced. */
  @Prop({ type: String, required: true })
  businessDate: string;

  @Prop({ required: true, min: 2, max: MAX_GUESTS })
  guestsAfter: number;

  @Prop(money())
  fromRate: Types.Decimal128;

  @Prop(money())
  toRate: Types.Decimal128;

  @Prop({ required: true, min: 0 })
  nightsLeft: number;

  /** (toRate − fromRate) × nightsLeft, before GST. */
  @Prop(money())
  adjustment: Types.Decimal128;

  @Prop(ref('User'))
  addedByUserId: Types.ObjectId;

  /** Set when the guest left before the stay ended (POST /stays/:id/guests/remove). The record is kept. */
  @Prop({ type: Date, default: null })
  removedAt: Date | null;

  @Prop(ref('User', { required: false }))
  removedByUserId: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  removedReason: string | null;

  /** The date the guest left (the removal's businessDate). */
  @Prop({ type: String, default: null })
  removedOn: string | null;
}

export type StayGuestDocument = HydratedDocument<StayGuest>;
export const StayGuestSchema = buildSchema(StayGuest);
StayGuestSchema.index({ stayId: 1, addedAt: 1 });
StayGuestSchema.index({ customerId: 1 });
