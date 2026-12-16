import 'reflect-metadata';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Logs estruturados (uma linha JSON por evento): fáceis de filtrar com `docker compose logs | jq`
    logger: new ConsoleLogger({ json: config.logFormat === 'json', colors: config.logFormat !== 'json' }),
  });
  // Atrás do nginx: o IP real do cliente vem no X-Forwarded-For (para o rate limit e os logs).
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '16kb' });
  app.enableCors({ origin: config.corsOrigin });
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  new Logger('bootstrap').log(`API em http://0.0.0.0:${config.port}/api (logs: ${config.logFormat})`);
}
bootstrap();
