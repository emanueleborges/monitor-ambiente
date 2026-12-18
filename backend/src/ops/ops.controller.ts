import { Controller, Get, Query } from '@nestjs/common';
import { StorageService } from '../storage/storage.service';
import { OpsService } from './ops.service';

@Controller('api/system')
export class OpsController {
  constructor(
    private readonly ops: OpsService,
    private readonly storage: StorageService,
  ) {}

  /** Saúde do sistema vista pela sentinela + alertas recentes. */
  @Get()
  overview(@Query('hours') hours?: string) {
    const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * 30);
    return { sentinel: this.ops.status, hours: h, events: this.storage.opsEvents(Date.now() - h * 3_600_000, 50) };
  }
}
