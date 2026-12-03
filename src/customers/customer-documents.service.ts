import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHmac, timingSafeEqual } from 'crypto';
import { ClientSession, Model, Types } from 'mongoose';
import { BlobStoreService } from '../files/blob-store.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/schemas/audit-log.schema';
import { badRequest, forbidden, notFound } from '../common/errors';
import { Principal, userObjectId } from '../common/interfaces/principal';
import { TransactionService } from '../database/transaction.service';
import { CustomerDocument, DocumentType } from './schemas/customer-document.schema';
import { Customer } from './schemas/customer.schema';

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const LINK_TTL_SECONDS = 5 * 60;

export interface UploadedFileLike {
  buffer: Buffer;
  originalname: string;
  size: number;
}

/** The real type from the file's first bytes; the name and declared type are not trusted. */
export function sniffMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(buf.toString('ascii', 8, 12))) {
    return 'image/heic';
  }
  return null;
}

const last4 = (n: string | null) => (n ? n.replace(/\s/g, '').slice(-4) : null);

export const MAX_DOCUMENTS = 3;

const TYPE_LABELS: Record<DocumentType, string> = {
  [DocumentType.AADHAAR]: 'Aadhaar',
  [DocumentType.DRIVING_LICENCE]: 'Driving licence',
  [DocumentType.PASSPORT]: 'Passport',
  [DocumentType.VOTER_ID]: 'Voter ID',
  [DocumentType.PAN]: 'PAN card',
  [DocumentType.OTHER]: 'Other document',
};
/** The label for a document sent without one: a readable form of its type. */
export const defaultLabel = (type: DocumentType | string) => TYPE_LABELS[type as DocumentType] ?? 'Document';
/** Labels compare ignoring case and repeated spaces. */
export const labelKey = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();
/** `label`, or "label 2", "label 3"… if its key is taken. */
export const uniqueLabel = (label: string, taken: Set<string>) => {
  const base = label.trim().replace(/\s+/g, ' ');
  if (!taken.has(labelKey(base))) return base;
  for (let n = 2; ; n++) {
    const next = `${base.slice(0, 60 - String(n).length - 1)} ${n}`;
    if (!taken.has(labelKey(next))) return next;
  }
};

export interface UploadDocumentInput {
  type: DocumentType;
  label?: string;
  number?: string;
  fileName?: string;
  fileUrl?: string;
}

@Injectable()
export class CustomerDocumentsService {
  private readonly key: Buffer;

  constructor(
    private readonly blobs: BlobStoreService,
    @InjectModel(CustomerDocument.name) private readonly documents: Model<CustomerDocument>,
    @InjectModel(Customer.name) private readonly customers: Model<Customer>,
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.key = createHmac('sha256', config.getOrThrow<string>('JWT_ACCESS_SECRET')).update('customer-document-links').digest();
  }

  /**
   * Adds a document, or replaces the customer's document with the same label
   * (ignoring case). At most MAX_DOCUMENTS distinct labels per customer.
   */
  async upload(customerId: Types.ObjectId, dto: UploadDocumentInput, file: UploadedFileLike | undefined, user: Principal) {
    if (!file?.buffer?.length) {
      if (dto.fileUrl) {
        throw badRequest('FILE_REQUIRED', 'Upload the document file itself (field "file"). ID documents are kept private, so a link to an uploaded file is not accepted.');
      }
      throw badRequest('FILE_REQUIRED', 'Attach the document file');
    }
    if (file.size > MAX_DOCUMENT_BYTES) throw badRequest('FILE_TOO_LARGE', 'The file is larger than 5 MB');
    const mimeType = sniffMime(file.buffer);
    if (!mimeType) throw badRequest('UNSUPPORTED_FILE', 'Upload a JPG, PNG, WEBP, HEIC image or a PDF');
    const label = dto.label?.trim() || defaultLabel(dto.type);
    if (label.length > 60) throw badRequest('VALIDATION_ERROR', 'The label can be at most 60 characters');
    const key = labelKey(label);
    const fileName = (dto.fileName?.trim() || file.originalname || 'document').slice(0, 200);
    if (!(await this.customers.exists({ _id: customerId }))) throw notFound('Customer');

    // The store can't join the transaction: write the file first, remove it if the record fails.
    const fileId = new Types.ObjectId();
    await this.blobs.put('documents', fileId, file.buffer, { mimeType, fileName, metadata: { customerId } });
    try {
      const write = () =>
        this.tx.run(async ({ session }) => {
          const old = await this.documents.findOne({ customerId, labelKey: key }).session(session);
          // Every upload writes the customer row, so two uploads for one customer can't both
          // pass the limit: the second hits a write conflict, is retried and sees the first.
          const counted = await this.customers.updateOne(
            old ? { _id: customerId } : { _id: customerId, documentCount: { $lt: MAX_DOCUMENTS } },
            old ? { $set: { documentType: dto.type } } : { $inc: { documentCount: 1 }, $set: { documentType: dto.type } },
            { session },
          );
          if (!counted.matchedCount) {
            if (!(await this.customers.exists({ _id: customerId }).session(session))) throw notFound('Customer');
            throw badRequest('DOCUMENT_LIMIT', `A customer can have only ${MAX_DOCUMENTS} documents`);
          }
          if (old) await this.documents.updateOne({ _id: old._id }, { $set: { deletedAt: new Date() } }, { session });
          const [created] = await this.documents.create(
            [
              {
                customerId,
                type: dto.type,
                label,
                labelKey: key,
                number: dto.number?.trim() || null,
                fileId,
                fileName,
                mimeType,
                size: file.size,
                uploadedByUserId: userObjectId(user),
              },
            ],
            { session },
          );
          await this.audit.record(
            AuditAction.DOCUMENT_UPLOAD,
            null,
            userObjectId(user),
            { customerId, documentId: created._id, type: dto.type, label, fileName, mimeType, size: file.size, replacedDocumentId: old?._id ?? null },
            session,
          );
          return { created, old };
        });
      let result;
      try {
        result = await write();
      } catch (err: any) {
        // Two uploads of a new label at once: the loser of the unique index replaces the winner's.
        if (err?.code !== 11000) throw err;
        result = await write();
      }
      // The replaced ID image is not kept.
      if (result.old) await this.blobs.delete('documents', result.old.fileId).catch(() => undefined);
      const documents = await this.list(customerId, user);
      return { ...this.view(result.created, user), replaced: !!result.old, documents, hasDocument: documents.length > 0 };
    } catch (err) {
      await this.blobs.delete('documents', fileId);
      throw err;
    }
  }

  async list(customerId: Types.ObjectId, user: Principal) {
    const docs = await this.documents.find({ customerId }).sort({ createdAt: -1 }).lean();
    return docs.map((d) => this.view(d, user));
  }

  /**
   * Before a merge moves `fromId`'s documents onto `intoId`: any whose label
   * `intoId` already uses gets the next free number ("Aadhaar front 2").
   */
  async relabelForMerge(fromId: Types.ObjectId, intoId: Types.ObjectId, session: ClientSession) {
    const [moving, staying] = await Promise.all([
      this.documents.find({ customerId: fromId }).sort({ createdAt: 1 }).session(session).lean(),
      this.documents.find({ customerId: intoId }).select('label labelKey type').session(session).lean(),
    ]);
    const taken = new Set(staying.map((d) => d.labelKey ?? labelKey(d.label || defaultLabel(d.type))));
    for (const d of moving) {
      const label = uniqueLabel(d.label || defaultLabel(d.type), taken);
      taken.add(labelKey(label));
      if (label !== d.label || labelKey(label) !== d.labelKey) {
        await this.documents.updateOne({ _id: d._id }, { $set: { label, labelKey: labelKey(label) } }, { session });
      }
    }
  }

  async remove(customerId: Types.ObjectId, docId: Types.ObjectId, user: Principal) {
    const doc = await this.tx.run(async ({ session }) => {
      const d = await this.documents.findOneAndUpdate({ _id: docId, customerId }, { $set: { deletedAt: new Date() } }, { session });
      if (!d) throw notFound('Document');
      const latest = await this.documents.findOne({ customerId, _id: { $ne: docId } }).sort({ createdAt: -1 }).session(session).lean();
      await this.customers.updateOne(
        { _id: customerId },
        { $inc: { documentCount: -1 }, $set: { documentType: latest?.type ?? null } },
        { session },
      );
      await this.audit.record(AuditAction.DOCUMENT_DELETE, null, userObjectId(user), { customerId, documentId: docId, type: d.type, label: d.label, fileName: d.fileName }, session);
      return d;
    });
    // The ID image itself is not kept once the record is removed.
    await this.blobs.delete('documents', doc.fileId);
    return { deleted: true };
  }

  /** Checks a signed link and returns the file stream; every view is audited. */
  async open(docId: string, exp: string, uid: string, sig: string) {
    if (!Types.ObjectId.isValid(docId) || !Types.ObjectId.isValid(uid) || !/^\d+$/.test(exp ?? '')) throw forbidden('INVALID_LINK', 'This link is not valid');
    const expected = this.sign(docId, Number(exp), uid);
    const given = Buffer.from(sig ?? '', 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw forbidden('INVALID_LINK', 'This link is not valid');
    if (Number(exp) < Math.floor(Date.now() / 1000)) throw forbidden('LINK_EXPIRED', 'This link has expired; reload the page');
    const doc = await this.documents.findById(docId).lean();
    if (!doc) throw notFound('Document');
    await this.audit.record(AuditAction.DOCUMENT_VIEW, null, new Types.ObjectId(uid), { customerId: doc.customerId, documentId: doc._id, type: doc.type }, null);
    const file = await this.blobs.open('documents', doc.fileId);
    if (!file) throw notFound('Document file');
    return { stream: file.stream, mimeType: doc.mimeType, fileName: doc.fileName, size: doc.size };
  }

  private view(
    d: { _id: unknown; type: DocumentType; label?: string | null; number: string | null; fileName: string; mimeType: string; size: number; createdAt?: Date },
    user: Principal,
  ) {
    const tail = last4(d.number);
    return {
      id: d._id,
      type: d.type,
      label: d.label || defaultLabel(d.type),
      // The full ID number is never sent back: only its last 4 characters.
      number: tail ? `XXXX${tail}` : null,
      numberLast4: tail,
      fileName: d.fileName,
      mimeType: d.mimeType,
      size: d.size,
      fileUrl: this.signedUrl(String(d._id), String(userObjectId(user))),
      fileUrlExpiresIn: LINK_TTL_SECONDS,
      createdAt: (d as any).createdAt,
    };
  }

  private signedUrl(docId: string, uid: string) {
    const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
    const sig = this.sign(docId, exp, uid).toString('base64url');
    return `/api/v1/files/customer-documents/${docId}?exp=${exp}&u=${uid}&sig=${sig}`;
  }

  private sign(docId: string, exp: number, uid: string) {
    return createHmac('sha256', this.key).update(`${docId}.${exp}.${uid}`).digest();
  }
}
