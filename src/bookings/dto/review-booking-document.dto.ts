import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/** An administrator's decision on one booking document. */
export class ReviewBookingDocumentDto {
  @IsBoolean()
  approve: boolean;

  /** Required when rejecting: the importer sees it and uploads a corrected file. */
  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason?: string;
}
