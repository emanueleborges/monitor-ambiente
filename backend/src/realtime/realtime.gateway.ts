import { Logger } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { config } from '../config';
import { MetricsService } from '../observability/metrics.service';

/**
 * Empurra dados em tempo real para o painel (Socket.IO).
 * Eventos: reading, score, alert, device, inference
 */
@WebSocketGateway({ cors: { origin: config.corsOrigin } })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger(RealtimeGateway.name);
  @WebSocketServer() server: Server;

  /** Último status do serviço de IA, enviado para quem conectar depois. */
  inferenceStatus: Record<string, unknown> | null = null;
  idsStatus: Record<string, unknown> | null = null;
  sentinelStatus: Record<string, unknown> | null = null;

  constructor(private readonly metrics: MetricsService) {}

  handleConnection(client: Socket) {
    this.log.debug(`painel conectado: ${client.id}`);
    this.metrics.wsClients.inc();
    if (this.inferenceStatus) client.emit('inference', this.inferenceStatus);
    if (this.idsStatus) client.emit('ids', this.idsStatus);
    if (this.sentinelStatus) client.emit('sentinel', this.sentinelStatus);
  }

  handleDisconnect() {
    this.metrics.wsClients.dec();
  }

  emit(event: 'reading' | 'score' | 'alert' | 'device' | 'inference' | 'security' | 'ids' | 'sentinel' | 'ops', payload: unknown) {
    this.server?.emit(event, payload);
  }
}
