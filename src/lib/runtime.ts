// Boots the pieces every service process needs, and shuts them down cleanly.
import type { Redis } from 'ioredis';
import { Broker } from './broker';
import { SharedClock, type Clock } from './clock';
import { config, env } from './config';
import { createDb, type Db } from './db';
import { log } from './logger';
import { newMessage } from './message';
import { Events, type OpsAlertV1 } from '../contracts/events';
import { OutboxRelay } from './outbox';
import { AllQueues, Subscriptions } from '../contracts/topology';
import { createRedis } from './redis';
import { ObjectStore } from './s3';

export interface Runtime {
  name: string;
  db: Db;
  redis: Redis;
  clock: Clock;
  broker: Broker;
  store: ObjectStore;
  /** Best-effort alert straight to the broker (used when a message is dead-lettered). */
  alert(alert: OpsAlertV1): Promise<void>;
}

export async function startRuntime(opts: { dbUrlEnv: string; relay?: boolean; poolSize?: number; withoutBroker?: boolean }): Promise<Runtime> {
  const name = env('SERVICE_NAME');
  const { db } = createDb(env(opts.dbUrlEnv), opts.poolSize ?? 10);
  const redis = createRedis();
  const clock = new SharedClock(redis);
  await clock.start();
  // Read-only APIs (lookup) start without the broker, so they stay up when it is down.
  const broker = opts.withoutBroker ? brokerUnavailable() : await Broker.connect(config.rabbitUrl());
  if (!opts.withoutBroker) await broker.assertTopology(AllQueues, Subscriptions);
  const store = new ObjectStore();
  await store.ensureBucket();

  if (opts.relay) {
    new OutboxRelay(db, broker, { highWatermark: Number(process.env.QUEUE_HIGH_WATERMARK ?? 20000) }).start();
  }

  const alert = async (a: OpsAlertV1) => {
    if (opts.withoutBroker) return;
    broker.publishEvent(newMessage(Events.OpsAlert, a));
    await broker.confirm();
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      log.info({ signal }, 'shutting down');
      process.exit(0);
    });
  }
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));

  log.info('runtime started');
  return { name, db, redis, clock, broker, store, alert };
}

function brokerUnavailable(): Broker {
  return new Proxy({} as Broker, {
    get() {
      throw new Error('This process was started without a broker connection');
    },
  });
}
