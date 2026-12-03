import { Prop, Schema } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { businessDate, buildSchema, LIVE, ref } from '../../database/build-schema';

export enum AttendanceMark {
  P = 'P',
  A = 'A',
  L = 'L',
  /** Half day: 0.5 of a present day, paid half a day. Not leave or absent. */
  H = 'H',
}

/** Present days each mark counts as. */
export const PRESENT_DAYS: Record<AttendanceMark, number> = { P: 1, H: 0.5, A: 0, L: 0 };

@Schema({ collection: 'attendance', timestamps: true })
export class Attendance {
  @Prop(ref('Staff'))
  staffId: Types.ObjectId;

  @Prop(businessDate())
  businessDate: string;

  @Prop({ type: String, required: true, enum: Object.values(AttendanceMark) })
  mark: AttendanceMark;

  @Prop(ref('User', { required: false }))
  markedByUserId: Types.ObjectId | null;
}

export type AttendanceDocument = HydratedDocument<Attendance>;
export const AttendanceSchema = buildSchema(Attendance);

AttendanceSchema.index({ staffId: 1, businessDate: 1 }, { unique: true, partialFilterExpression: LIVE });
AttendanceSchema.index({ businessDate: 1 });
