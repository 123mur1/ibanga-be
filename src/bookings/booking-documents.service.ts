import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BookingStatus, UserRole } from '@prisma/client';
import { decodeDataUrl } from '../common/data-url';
import { activeAdminIds, notify, type Notice } from '../common/notify';
import { PrismaService } from '../prisma/prisma.service';
import { type Actor, drivesTruck, truckDriverUserIds } from './booking-access';
import { ReviewBookingDocumentDto } from './dto/review-booking-document.dto';
import { UploadBookingDocumentDto } from './dto/upload-booking-document.dto';

const ALLOWED_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);
const MAX_BYTES = 5 * 1024 * 1024;
const KIND_LABEL: Record<string, string> = {
  CARGO: 'cargo',
  TAX: 'tax',
  OTHER: 'supporting',
};

export const REQUIRED_DOCUMENT_KINDS = ['CARGO', 'TAX'] as const;
export type DocumentReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/**
 * Where a booking's required documents stand: kinds with no usable upload (none, or only
 * rejected ones) and kinds uploaded but not yet approved by an administrator.
 */
export async function documentReadiness(
  prisma: Pick<PrismaService, 'bookingDocument'>,
  bookingId: string,
) {
  const rows = await prisma.bookingDocument.findMany({
    where: { bookingId },
    select: { kind: true, status: true },
  });
  const missing = REQUIRED_DOCUMENT_KINDS.filter(
    (kind) =>
      !rows.some((row) => row.kind === kind && row.status !== 'REJECTED'),
  );
  const inReview = REQUIRED_DOCUMENT_KINDS.filter(
    (kind) =>
      !missing.includes(kind) &&
      !rows.some((row) => row.kind === kind && row.status === 'APPROVED'),
  );
  return { missing, inReview, ready: !missing.length && !inReview.length };
}

const kindList = (kinds: readonly string[]) =>
  kinds.map((kind) => KIND_LABEL[kind] ?? kind).join(' and ');

/**
 * Cargo and tax documents for a booking. The importer uploads them after paying the deposit; an
 * administrator checks each one; the trip starts only once a cargo and a tax document are
 * approved. The owner, the truck's driver and administrators can read them.
 */
@Injectable()
export class BookingDocumentsService {
  constructor(private readonly prisma: PrismaService) {}

  private async booking(actor: Actor, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        status: true,
        importerId: true,
        truckId: true,
        cargoType: true,
        truck: { select: { ownerId: true, plateNumber: true } },
        payment: { select: { status: true } },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found.');
    const allowed =
      actor.role === UserRole.ADMIN ||
      booking.importerId === actor.id ||
      booking.truck.ownerId === actor.id ||
      (await drivesTruck(this.prisma, actor, booking.truckId));
    if (!allowed)
      throw new ForbiddenException('You cannot access this booking.');
    return booking;
  }

  async list(actor: Actor, bookingId: string) {
    await this.booking(actor, bookingId);
    return this.prisma.bookingDocument.findMany({
      where: { bookingId },
      omit: { dataUrl: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async file(actor: Actor, bookingId: string, documentId: string) {
    await this.booking(actor, bookingId);
    const document = await this.prisma.bookingDocument.findFirst({
      where: { id: documentId, bookingId },
    });
    const decoded = decodeDataUrl(document?.dataUrl);
    if (!document || !decoded)
      throw new NotFoundException('Document not found.');
    return { ...decoded, name: document.name };
  }

  async upload(actor: Actor, bookingId: string, dto: UploadBookingDocumentDto) {
    const booking = await this.booking(actor, bookingId);
    if (booking.importerId !== actor.id) {
      throw new ForbiddenException(
        'Only the importer who made this booking can upload its documents.',
      );
    }
    if (booking.payment?.status !== 'FUNDED') {
      throw new BadRequestException(
        'Upload the cargo and tax documents after paying the 50% deposit.',
      );
    }
    if (booking.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestException(
        'Documents are added after the deposit and before the trip starts.',
      );
    }
    const decoded = decodeDataUrl(dto.dataUrl);
    if (!decoded || !ALLOWED_TYPES.has(decoded.contentType)) {
      throw new BadRequestException('Upload a PDF, JPG, PNG or WebP file.');
    }
    if (decoded.body.length > MAX_BYTES) {
      throw new BadRequestException('Each document must be 5 MB or smaller.');
    }
    const created = await this.prisma.bookingDocument.create({
      data: {
        bookingId,
        uploadedById: actor.id,
        kind: dto.kind,
        name: dto.name.trim(),
        mimeType: decoded.contentType,
        sizeBytes: decoded.body.length,
        dataUrl: dto.dataUrl,
        status: 'PENDING',
      },
      omit: { dataUrl: true },
    });

    const { missing } = await documentReadiness(this.prisma, bookingId);
    const label = `${KIND_LABEL[dto.kind]} document`;
    const admins = await activeAdminIds(this.prisma);
    await notify(this.prisma, [
      {
        userId: booking.importerId,
        category: 'BOOKING',
        title: 'Document received: iBanga is checking it',
        body: missing.length
          ? `"${created.name}" (${label}) was uploaded. Still needed: the ${kindList(missing)} documents. iBanga checks each document before the trip can start.`
          : `"${created.name}" (${label}) was uploaded. iBanga checks your documents before the trip can start; you are told as soon as they are approved.`,
        href: `/dashboard/importer/bookings/${bookingId}`,
        searchText: bookingId,
      },
      {
        userId: booking.truck.ownerId,
        category: 'BOOKING',
        title: `New ${label} for a booking`,
        body: `The importer uploaded "${created.name}" for booking ${bookingId}. iBanga checks it before the trip can start.`,
        href: `/dashboard/owner/bookings/${bookingId}`,
        searchText: bookingId,
      },
      ...admins.map((userId) => ({
        userId,
        category: 'BOOKING',
        title: 'Booking document to check',
        body: `"${created.name}" (${label}) for booking ${bookingId} (${booking.cargoType}, truck ${booking.truck.plateNumber}) needs your review.`,
        href: '/dashboard/admin/approvals',
        searchText: bookingId,
      })),
    ]);
    return created;
  }

  /** An administrator approves or rejects one document. */
  async review(
    actor: Actor,
    bookingId: string,
    documentId: string,
    dto: ReviewBookingDocumentDto,
  ) {
    if (actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException(
        'Only an administrator can approve booking documents.',
      );
    }
    const booking = await this.booking(actor, bookingId);
    if (booking.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestException(
        'Documents are reviewed while the booking waits to start.',
      );
    }
    const document = await this.prisma.bookingDocument.findFirst({
      where: { id: documentId, bookingId },
      select: { id: true, name: true, kind: true, status: true },
    });
    if (!document) throw new NotFoundException('Document not found.');
    if (document.status !== 'PENDING') {
      throw new ConflictException('This document has already been reviewed.');
    }
    const reason = dto.reason?.trim();
    if (!dto.approve && (!reason || reason.length < 5)) {
      throw new BadRequestException({
        message: 'Tell the importer why the document was rejected.',
        fieldErrors: { reason: 'Enter a reason of at least 5 characters.' },
      });
    }
    const status: DocumentReviewStatus = dto.approve ? 'APPROVED' : 'REJECTED';
    const updated = await this.prisma.bookingDocument.update({
      where: { id: documentId },
      data: {
        status,
        reviewedAt: new Date(),
        reviewedById: actor.id,
        rejectionReason: dto.approve ? null : reason,
      },
      omit: { dataUrl: true },
    });

    const label = `${KIND_LABEL[document.kind]} document`;
    const notices: Notice[] = [];
    if (!dto.approve) {
      notices.push(
        {
          userId: booking.importerId,
          category: 'BOOKING',
          title: 'A document was rejected: upload a new one',
          body: `"${document.name}" (${label}) was not accepted: ${reason}. Upload a corrected document so the trip can start.`,
          href: `/dashboard/importer/bookings/${bookingId}`,
          searchText: bookingId,
        },
        {
          userId: booking.truck.ownerId,
          category: 'BOOKING',
          title: 'Booking document rejected',
          body: `iBanga rejected "${document.name}" for booking ${bookingId}. The importer has been asked for a corrected document.`,
          href: `/dashboard/owner/bookings/${bookingId}`,
          searchText: bookingId,
        },
      );
    } else {
      const { ready, missing, inReview } = await documentReadiness(
        this.prisma,
        bookingId,
      );
      if (ready) {
        const drivers = await truckDriverUserIds(this.prisma, booking.truckId);
        notices.push(
          {
            userId: booking.importerId,
            category: 'BOOKING',
            title: 'Documents approved: your trip can start',
            body: `iBanga approved your cargo and tax documents for booking ${bookingId}. The owner or driver can now start the trip.`,
            href: `/dashboard/importer/bookings/${bookingId}`,
            searchText: bookingId,
          },
          {
            userId: booking.truck.ownerId,
            category: 'BOOKING',
            title: 'Documents approved: the trip can start',
            body: `The cargo and tax documents for booking ${bookingId} are approved. You or your driver can start the trip.`,
            href: `/dashboard/owner/bookings/${bookingId}`,
            searchText: bookingId,
          },
          ...drivers.map((userId) => ({
            userId,
            category: 'BOOKING',
            title: 'Documents approved for your trip',
            body: `The cargo and tax documents for booking ${bookingId} are approved. You can start the trip at pickup.`,
            href: '/dashboard/driver',
            searchText: bookingId,
          })),
        );
      } else {
        const waiting = [
          missing.length ? `still to upload: ${kindList(missing)}` : '',
          inReview.length ? `still being checked: ${kindList(inReview)}` : '',
        ]
          .filter(Boolean)
          .join('; ');
        notices.push({
          userId: booking.importerId,
          category: 'BOOKING',
          title: 'Document approved',
          body: `"${document.name}" (${label}) was approved. Before the trip can start: ${waiting}.`,
          href: `/dashboard/importer/bookings/${bookingId}`,
          searchText: bookingId,
        });
      }
    }
    await notify(this.prisma, notices);
    return updated;
  }

  async remove(actor: Actor, bookingId: string, documentId: string) {
    const booking = await this.booking(actor, bookingId);
    if (booking.importerId !== actor.id) {
      throw new ForbiddenException('Only the importer can remove documents.');
    }
    if (booking.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestException(
        'Documents can no longer be changed once the trip has started.',
      );
    }
    const document = await this.prisma.bookingDocument.findFirst({
      where: { id: documentId, bookingId },
      select: { name: true, kind: true, status: true },
    });
    if (!document) throw new NotFoundException('Document not found.');
    if (document.status === 'APPROVED') {
      throw new BadRequestException(
        'This document has been approved and is kept on the booking. Contact support to change it.',
      );
    }
    await this.prisma.bookingDocument.delete({ where: { id: documentId } });
    await notify(this.prisma, [
      {
        userId: booking.importerId,
        category: 'BOOKING',
        title: 'Booking document removed',
        body: `You removed "${document.name}" from booking ${bookingId}.`,
        href: `/dashboard/importer/bookings/${bookingId}`,
        searchText: bookingId,
      },
      {
        userId: booking.truck.ownerId,
        category: 'BOOKING',
        title: 'Booking document removed',
        body: `The importer removed "${document.name}" from booking ${bookingId}.`,
        href: `/dashboard/owner/bookings/${bookingId}`,
        searchText: bookingId,
      },
    ]);
    return { removed: true };
  }
}
