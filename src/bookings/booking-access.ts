import { UserRole } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

export type Actor = { id: string; role: UserRole };

type DriverData = {
  userId?: unknown;
  assignedTruckId?: unknown;
  verification?: unknown;
  status?: unknown;
};

/** Assignments that still give a driver a truck: running now or booked for later. */
const OPEN_ASSIGNMENT = new Set(['ACTIVE', 'UPCOMING']);

/**
 * A driver works trips only after an administrator has approved them, and never while suspended.
 * Until then the account can sign in and upload documents but sees and runs no trips.
 */
export function driverCleared(data: DriverData) {
  return data.verification === 'APPROVED' && data.status !== 'SUSPENDED';
}

async function openAssignments(prisma: PrismaService) {
  const records = await prisma.operationsRecord.findMany({
    where: { domain: 'driver-assignments' },
    select: { data: true },
  });
  return records.flatMap((record) => {
    const data = record.data as {
      driverId?: unknown;
      truckId?: unknown;
      status?: unknown;
    };
    return typeof data.driverId === 'string' &&
      typeof data.truckId === 'string' &&
      typeof data.status === 'string' &&
      OPEN_ASSIGNMENT.has(data.status)
      ? [{ driverId: data.driverId, truckId: data.truckId }]
      : [];
  });
}

/**
 * The vehicles a driver account drives. The owner can put an approved driver on any of their
 * trucks: the driver's usual truck plus every truck of an active or upcoming assignment.
 */
export async function driverTruckIds(
  prisma: PrismaService,
  userId: string,
): Promise<string[]> {
  const records = await prisma.operationsRecord.findMany({
    where: { domain: 'drivers', data: { path: ['userId'], equals: userId } },
    select: { recordId: true, data: true },
  });
  const cleared = records.filter((record) =>
    driverCleared(record.data as DriverData),
  );
  if (!cleared.length) return [];
  const recordIds = new Set(cleared.map((record) => record.recordId));
  const usual = cleared
    .map((record) => (record.data as DriverData).assignedTruckId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const assigned = (await openAssignments(prisma))
    .filter((assignment) => recordIds.has(assignment.driverId))
    .map((assignment) => assignment.truckId);
  return [...new Set([...usual, ...assigned])];
}

/** Sign-in accounts of the approved drivers who drive a truck (usual truck or assignment). */
export async function truckDriverUserIds(
  prisma: PrismaService,
  truckId: string,
): Promise<string[]> {
  const assignedDriverIds = (await openAssignments(prisma))
    .filter((assignment) => assignment.truckId === truckId)
    .map((assignment) => assignment.driverId);
  const records = await prisma.operationsRecord.findMany({
    where: {
      domain: 'drivers',
      OR: [
        { data: { path: ['assignedTruckId'], equals: truckId } },
        ...(assignedDriverIds.length
          ? [{ recordId: { in: assignedDriverIds } }]
          : []),
      ],
    },
    select: { data: true },
  });
  const userIds = records.flatMap((record) => {
    const data = record.data as DriverData;
    return driverCleared(data) && typeof data.userId === 'string'
      ? [data.userId]
      : [];
  });
  return [...new Set(userIds)];
}

/** Whether the actor drives the booking's truck. */
export async function drivesTruck(
  prisma: PrismaService,
  actor: Actor,
  truckId: string,
) {
  if (actor.role !== UserRole.DRIVER) return false;
  return (await driverTruckIds(prisma, actor.id)).includes(truckId);
}
