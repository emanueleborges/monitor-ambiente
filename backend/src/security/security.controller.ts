import { Controller, Get, Query } from '@nestjs/common';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';
import { SecurityService } from './security.service';

@Controller('api/security')
export class SecurityController {
  constructor(
    private readonly security: SecurityService,
    private readonly storage: StorageService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Modo da assinatura, sensores com chave, resumo e últimos eventos. */
  @Get()
  overview(@Query('hours') hours?: string) {
    const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * 30);
    const since = Date.now() - h * 3_600_000;
    return {
      ...this.security.status(),
      ids: this.realtime.idsStatus ?? null,
      hours: h,
      summary: this.storage.securitySummary(since),
      events: this.storage.securityEvents(since, 100),
    };
  }
}
