import type { PrismaService } from '../prisma/prisma.service';
import { driverTruckIds, truckDriverUserIds } from './booking-access';

function prismaWith(
  drivers: { recordId: string; data: Record<string, unknown> }[],
  assignments: Record<string, unknown>[],
) {
  return {
    operationsRecord: {
      findMany: jest.fn(({ where }: { where: { domain: string } }) =>
        Promise.resolve(
          where.domain === 'drivers'
            ? drivers
            : assignments.map((data) => ({ data })),
        ),
      ),
    },
  } as unknown as PrismaService;
}

describe('driver access', () => {
  it('gives an unapproved driver no trucks, so no trips', async () => {
    const prisma = prismaWith(
      [
        {
          recordId: 'd1',
          data: {
            userId: 'u1',
            assignedTruckId: 'T1',
            verification: 'PENDING',
          },
        },
      ],
      [{ driverId: 'd1', truckId: 'T2', status: 'ACTIVE' }],
    );
    await expect(driverTruckIds(prisma, 'u1')).resolves.toEqual([]);
  });

  it('gives an approved driver their usual truck and every open assignment', async () => {
    const prisma = prismaWith(
      [
        {
          recordId: 'd1',
          data: {
            userId: 'u1',
            assignedTruckId: 'T1',
            verification: 'APPROVED',
          },
        },
      ],
      [
        { driverId: 'd1', truckId: 'T2', status: 'UPCOMING' },
        { driverId: 'd1', truckId: 'T3', status: 'COMPLETED' },
        { driverId: 'd2', truckId: 'T4', status: 'ACTIVE' },
      ],
    );
    await expect(driverTruckIds(prisma, 'u1')).resolves.toEqual(['T1', 'T2']);
  });

  it('never gives a suspended driver trucks, even when approved', async () => {
    const prisma = prismaWith(
      [
        {
          recordId: 'd1',
          data: {
            userId: 'u1',
            assignedTruckId: 'T1',
            verification: 'APPROVED',
            status: 'SUSPENDED',
          },
        },
      ],
      [],
    );
    await expect(driverTruckIds(prisma, 'u1')).resolves.toEqual([]);
  });

  it('notifies only approved drivers of a truck', async () => {
    const prisma = prismaWith(
      [
        { recordId: 'd1', data: { userId: 'u1', verification: 'APPROVED' } },
        { recordId: 'd2', data: { userId: 'u2', verification: 'REJECTED' } },
      ],
      [{ driverId: 'd1', truckId: 'T9', status: 'ACTIVE' }],
    );
    await expect(truckDriverUserIds(prisma, 'T9')).resolves.toEqual(['u1']);
  });
});
