// RabbitMQ wrapper: one topic exchange for events, plain queues for jobs.
//
// Every consumed queue Q gets the same safety net:
//   Q             main queue, with priorities (0 = bulk, 9 = urgent)
//   Q.retry.N     delay queues with a fixed TTL; expired messages go back to Q
//   Q.dlq         messages that failed permanently or ran out of attempts
//   Q.parked      messages in a newer shape than this build understands
//
// A message is acknowledged only after its handler finished (or after it was
// safely moved to a retry/DLQ queue), so a crashed worker loses nothing:
// RabbitMQ redelivers whatever was not acknowledged.
import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { PermanentError, UnsupportedVersionError } from './errors';
import { log } from './logger';
import type { Message } from './message';
import { withTrace } from './trace';

export const EVENTS_EXCHANGE = 'ph.events';
export const MAX_PRIORITY = 9;
/** Delay before retry attempt 2, 3, 4, ... (milliseconds). */
export const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000, 600_000];

export interface ConsumeOptions {
  prefetch: number;
  maxAttempts?: number;
  /** Called when a message is moved to the DLQ, for alerting. */
  onDeadLetter?: (message: Message | undefined, reason: string) => Promise<void>;
}

export interface HandlerContext {
  attempt: number;
  redelivered: boolean;
}

export type Handler = (message: Message, ctx: HandlerContext) => Promise<void>;

export class Broker {
  private constructor(
    private connection: ChannelModel,
    private publisher: ConfirmChannel,
  ) {}

  static async connect(url: string): Promise<Broker> {
    const connection = await amqp.connect(url);
    // Crash-only design: if the broker connection drops, the process exits and
    // the container restarts it. Unacknowledged messages are redelivered.
    connection.on('error', (err) => log.error({ err }, 'broker connection error'));
    connection.on('close', () => {
      log.error('broker connection closed, exiting so the supervisor restarts us');
      process.exit(1);
    });
    const publisher = await connection.createConfirmChannel();
    await publisher.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    return new Broker(connection, publisher);
  }

  async close(): Promise<void> {
    this.connection.removeAllListeners('close');
    await this.connection.close();
  }

  /** Declares Q, its retry tiers, DLQ and parked queue. Safe to call repeatedly. */
  async assertQueue(queue: string): Promise<void> {
    await this.publisher.assertQueue(queue, { durable: true, arguments: { 'x-max-priority': MAX_PRIORITY } });
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      await this.publisher.assertQueue(`${queue}.retry.${i + 1}`, {
        durable: true,
        arguments: {
          'x-message-ttl': RETRY_DELAYS_MS[i],
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': queue,
          'x-max-priority': MAX_PRIORITY,
        },
      });
    }
    await this.publisher.assertQueue(`${queue}.dlq`, { durable: true });
    await this.publisher.assertQueue(`${queue}.parked`, { durable: true });
  }

  /** Subscribes a service's event queue to some event types. */
  async bindEvents(queue: string, eventTypes: string[]): Promise<void> {
    await this.assertQueue(queue);
    for (const type of eventTypes) {
      await this.publisher.bindQueue(queue, EVENTS_EXCHANGE, type);
    }
  }

  /** Declares every queue and binding in the platform (see contracts/topology.ts). */
  async assertTopology(queues: string[], subscriptions: Record<string, string[]>): Promise<void> {
    for (const q of queues) await this.assertQueue(q);
    for (const [queue, types] of Object.entries(subscriptions)) await this.bindEvents(queue, types);
  }

  /** Publishes without waiting; call `confirm()` to wait for the broker to accept everything. */
  publishEvent(message: Message): void {
    this.publisher.publish(EVENTS_EXCHANGE, message.type, encode(message), properties(message, 0));
  }

  sendJob(queue: string, message: Message, priority = 0): void {
    this.publisher.sendToQueue(queue, encode(message), properties(message, priority));
  }

  async confirm(): Promise<void> {
    await this.publisher.waitForConfirms();
  }

  /** Number of messages waiting in a queue (used for back-pressure). */
  async depth(queue: string): Promise<number> {
    // assertQueue (not checkQueue): checking a missing queue would close the channel.
    // The arguments must match how the queue was declared: DLQ and parked queues have none.
    const sideQueue = queue.endsWith('.dlq') || queue.endsWith('.parked');
    const info = await this.publisher.assertQueue(queue, sideQueue ? { durable: true } : { durable: true, arguments: { 'x-max-priority': MAX_PRIORITY } });
    return info.messageCount;
  }

  /**
   * Moves up to `max` messages from a side queue (Q.dlq or Q.parked) back to Q,
   * with a fresh attempt count. Used after the bug that sent them there is fixed.
   * Safe because every handler is idempotent.
   */
  async replay(queue: string, from: 'dlq' | 'parked', max = 1000): Promise<number> {
    const side = `${queue}.${from}`;
    let moved = 0;
    while (moved < max) {
      const raw = await this.publisher.get(side, { noAck: false });
      if (!raw) break;
      const { 'x-error': _error, ...headers } = raw.properties.headers ?? {};
      this.publisher.sendToQueue(queue, raw.content, { ...raw.properties, headers: { ...headers, 'x-attempt': 1 } });
      await this.publisher.waitForConfirms();
      this.publisher.ack(raw);
      moved++;
    }
    return moved;
  }

  async purge(queue: string): Promise<void> {
    await this.publisher.purgeQueue(queue);
  }

  async consume(queue: string, handler: Handler, options: ConsumeOptions): Promise<void> {
    const maxAttempts = options.maxAttempts ?? RETRY_DELAYS_MS.length + 1;
    const channel = await this.connection.createChannel();
    await channel.prefetch(options.prefetch);
    await channel.consume(queue, (raw) => {
      if (!raw) return;
      void this.handle(channel, queue, raw, handler, maxAttempts, options).catch((err) => {
        log.error({ err, queue }, 'failed to route a failed message; leaving it unacked');
      });
    });
  }

  private async handle(
    channel: Channel,
    queue: string,
    raw: ConsumeMessage,
    handler: Handler,
    maxAttempts: number,
    options: ConsumeOptions,
  ): Promise<void> {
    const attempt = Number(raw.properties.headers?.['x-attempt'] ?? 1);
    let message: Message | undefined;
    try {
      message = JSON.parse(raw.content.toString('utf8')) as Message;
    } catch {
      await this.deadLetter(channel, queue, raw, undefined, 'message body is not valid JSON', options);
      return;
    }
    const current = message;
    try {
      await withTrace(current.traceId, async () => {
        const started = Date.now();
        await handler(current, { attempt, redelivered: raw.fields.redelivered });
        log.info({ queue, type: current.type, version: current.version, messageId: current.messageId, attempt, ms: Date.now() - started }, 'handled');
      });
      channel.ack(raw);
    } catch (err) {
      await withTrace(current.traceId, async () => {
        if (err instanceof UnsupportedVersionError) {
          log.warn({ queue, type: current.type, version: current.version }, 'parking message with newer shape');
          await this.forward(`${queue}.parked`, raw, attempt);
          channel.ack(raw);
        } else if (err instanceof PermanentError || attempt >= maxAttempts) {
          await this.deadLetter(channel, queue, raw, current, String((err as Error).message ?? err), options);
        } else {
          const tier = Math.min(attempt, RETRY_DELAYS_MS.length);
          log.warn({ queue, type: current.type, attempt, err: String(err) }, `retrying in ${RETRY_DELAYS_MS[tier - 1]} ms`);
          await this.forward(`${queue}.retry.${tier}`, raw, attempt + 1);
          channel.ack(raw);
        }
      });
    }
  }

  private async deadLetter(
    channel: Channel,
    queue: string,
    raw: ConsumeMessage,
    message: Message | undefined,
    reason: string,
    options: ConsumeOptions,
  ): Promise<void> {
    log.error({ queue, type: message?.type, reason }, 'moving message to DLQ');
    await this.forward(`${queue}.dlq`, raw, Number(raw.properties.headers?.['x-attempt'] ?? 1), reason);
    channel.ack(raw);
    if (options.onDeadLetter) {
      await options.onDeadLetter(message, reason).catch((err) => log.error({ err }, 'dead-letter alert failed'));
    }
  }

  /** Copies a message to another queue and waits until the broker has it. */
  private async forward(target: string, raw: ConsumeMessage, attempt: number, reason?: string): Promise<void> {
    this.publisher.sendToQueue(target, raw.content, {
      ...raw.properties,
      headers: { ...raw.properties.headers, 'x-attempt': attempt, ...(reason ? { 'x-error': reason.slice(0, 500) } : {}) },
    });
    await this.publisher.waitForConfirms();
  }
}

function encode(message: Message): Buffer {
  return Buffer.from(JSON.stringify(message));
}

function properties(message: Message, priority: number) {
  return {
    persistent: true,
    messageId: message.messageId,
    type: message.type,
    priority,
    headers: { 'x-trace-id': message.traceId, 'x-version': message.version, 'x-attempt': 1 },
  };
}
