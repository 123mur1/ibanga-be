-- Administrators check booking cargo and tax documents before a trip can start.
-- Additive only. Same change as `npm run prisma:push` after the schema update; run one of the two.
--   npx prisma db execute --file prisma/add-booking-document-review.sql --schema prisma/schema.prisma

ALTER TABLE "BookingDocument"
ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN IF NOT EXISTS "reviewedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "reviewedById" TEXT,
ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT;

-- Trips that already started went ahead under the old rule: record their documents as approved
-- so history reads correctly. Bookings still waiting to start keep PENDING and need a review.
UPDATE "BookingDocument" AS d
SET "status" = 'APPROVED', "reviewedAt" = d."createdAt"
FROM "Booking" AS b
WHERE b."id" = d."bookingId"
  AND d."status" = 'PENDING'
  AND b."status" NOT IN ('PENDING', 'ACCEPTED');
