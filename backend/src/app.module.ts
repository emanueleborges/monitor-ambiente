import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ApiController } from './api/api.controller';
import { AssistantController } from './assistant/assistant.controller';
import { AssistantService } from './assistant/assistant.service';
import { config } from './config';
import { MqttIngestService } from './ingest/mqtt-ingest.service';
import { AlertmanagerController } from './notify/alertmanager.controller';
import { TelegramService } from './notify/telegram.service';
import { HttpObservabilityMiddleware } from './observability/http-observability.middleware';
import { MetricsController } from './observability/metrics.controller';
import { MetricsService } from './observability/metrics.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { OpsController } from './ops/ops.controller';
import { OpsService } from './ops/ops.service';
import { SecurityController } from './security/security.controller';
import { SecurityService } from './security/security.service';
import { StorageService } from './storage/storage.service';

@Module({
  imports: [
    // Limite por IP na API (segunda barreira; o nginx também limita). Excedeu -> HTTP 429, contado nas métricas.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: config.rateLimitPerMinute }]),
  ],
  controllers: [ApiController, MetricsController, AssistantController, AlertmanagerController, SecurityController, OpsController],
  providers: [
    MetricsService,
    StorageService,
    RealtimeGateway,
    MqttIngestService,
    AssistantService,
    TelegramService,
    SecurityService,
    OpsService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpObservabilityMiddleware).forRoutes('*');
  }
}
