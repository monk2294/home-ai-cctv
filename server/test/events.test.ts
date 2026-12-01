import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { cameras } from '../src/db/schema.js';
import { EventService } from '../src/events/service.js';
import { SseHub } from '../src/events/sse.js';
import type { RawCameraEvent } from '../src/cameras/adapter.js';

function motionRaw(state: string, utcTime = '2026-11-21T12:00:00.000Z'): RawCameraEvent {
  return {
    topic: 'tns1:RuleEngine/CellMotionDetector/Motion',
    utcTime,
    messageId: null,
    stateName: 'IsMotion',
    stateValue: state,
  };
}

function peopleRaw(state: string, utcTime = '2026-11-21T12:30:00.000Z'): RawCameraEvent {
  return {
    topic: 'tns1:RuleEngine/PeopleDetector/People',
    utcTime,
    messageId: null,
    stateName: 'IsPeople',
    stateValue: state,
  };
}

describe('EventService', () => {
  let handle: DbHandle;
  let events: EventService;
  let cameraId: string;

  before(() => {
    handle = createDb(':memory:');
    runMigrations(handle.db);
    events = new EventService(handle.db);
    cameraId = randomUUID();
    handle.db.insert(cameras).values({
      id: cameraId,
      name: 'test-cam',
      host: '192.0.2.10',
      onvifPort: 80,
      enabled: 1,
      username: 'u',
      passwordEnc: 'enc',
      profileToken: 'p1',
      state: 'online',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
  });

  after(() => {
    handle.close();
  });

  test('сохраняет active/inactive с occurred_at от камеры', () => {
    const stored = events.handleRawEvent(cameraId, motionRaw('true'));
    assert.equal(stored.inserted, true);
    assert.equal(stored.event?.state, 'active');
    assert.equal(stored.event?.occurred_at, '2026-11-21T12:00:00.000Z');
    assert.equal(stored.event?.source, 'onvif');
    assert.match(stored.event?.id ?? '', /^[1-9][0-9]*$/);
  });

  test('неизвестный топик не создаёт событие', () => {
    const stored = events.handleRawEvent(cameraId, {
      topic: 'tns1:RuleEngine/LineDetector/Crossed',
      utcTime: null,
      messageId: null,
      stateName: null,
      stateValue: 'true',
    });
    assert.equal(stored.inserted, false);
  });

  test('событие People сохраняется с типом people', () => {
    const stored = events.handleRawEvent(cameraId, peopleRaw('true', '2026-11-21T12:30:00.000Z'));
    assert.equal(stored.inserted, true);
    assert.equal(stored.event?.type, 'people');
    assert.equal(stored.event?.state, 'active');
  });

  test('повтор того же состояния троттлируется, переходы сохраняются', () => {
    const repeat = events.handleRawEvent(cameraId, peopleRaw('true', '2026-11-21T12:31:00.000Z'));
    assert.equal(repeat.inserted, false);
    const gone = events.handleRawEvent(cameraId, peopleRaw('false', '2026-11-21T12:31:10.000Z'));
    assert.equal(gone.inserted, true);
    const back = events.handleRawEvent(cameraId, peopleRaw('true', '2026-11-21T12:31:20.000Z'));
    assert.equal(back.inserted, true);
    const flood = events.handleRawEvent(cameraId, peopleRaw('true', '2026-11-21T12:31:20.500Z'));
    assert.equal(flood.inserted, false);
  });

  test('типы событий не троттлируют друг друга', () => {
    const tamper = events.handleRawEvent(cameraId, {
      topic: 'tns1:RuleEngine/TamperDetector/Tamper',
      utcTime: '2026-11-21T12:32:00.000Z',
      messageId: null,
      stateName: 'IsTamper',
      stateValue: 'true',
    });
    assert.equal(tamper.inserted, true);
    const tamperRepeat = events.handleRawEvent(cameraId, {
      topic: 'tns1:RuleEngine/TamperDetector/Tamper',
      utcTime: '2026-11-21T12:32:00.100Z',
      messageId: null,
      stateName: 'IsTamper',
      stateValue: 'true',
    });
    assert.equal(tamperRepeat.inserted, false);
    const intrusion = events.handleRawEvent(cameraId, {
      topic: 'tns1:RuleEngine/IntrusionDetector/Intrusion',
      utcTime: '2026-11-21T12:32:00.200Z',
      messageId: null,
      stateName: 'IsIntrusion',
      stateValue: 'true',
    });
    assert.equal(intrusion.inserted, true);
  });

  test('keepalive после окна записывается снова', () => {
    const old = new Date(Date.now() - 60_000).toISOString();
    const first = events.insert(cameraId, 'people', 'active', old, old, 'tns1:RuleEngine/PeopleDetector/People', 'keepalive-old');
    assert.equal(first.inserted, true);
    const second = events.handleRawEvent(cameraId, peopleRaw('true', new Date().toISOString()));
    assert.equal(second.inserted, true);
  });

  test('повторная доставка PullMessages не создаёт дубликат', () => {
    events.handleRawEvent(cameraId, motionRaw('false', '2026-11-21T12:00:30.000Z'));
    const first = events.handleRawEvent(cameraId, motionRaw('true', '2026-11-21T12:01:00.000Z'));
    const second = events.handleRawEvent(cameraId, motionRaw('true', '2026-11-21T12:01:00.000Z'));
    assert.equal(first.inserted, true);
    assert.equal(second.inserted, false);
    const list = events.list(cameraId, 10).filter((e) => e.occurred_at === '2026-11-21T12:01:00.000Z');
    assert.equal(list.length, 1);
  });

  test('SHA-256 hash старого события предотвращает дубликат после обновления', () => {
    const raw = motionRaw('false', '2026-11-21T12:05:00.000Z');
    const legacyHash = createHash('sha256')
      .update(JSON.stringify([cameraId, raw.topic, 'inactive', raw.utcTime, raw.messageId]))
      .digest('hex');
    events.insert(cameraId, 'motion', 'inactive', raw.utcTime!, new Date(Date.now() - 60_000).toISOString(), raw.topic, legacyHash);

    const duplicate = events.handleRawEvent(cameraId, raw);
    assert.equal(duplicate.inserted, false);
    const list = events.list(cameraId, 100).filter((event) => event.occurred_at === raw.utcTime);
    assert.equal(list.length, 1);
  });

  test('одинаковый dedupHash не создаёт вторую запись', () => {
    const stamp = '2026-11-21T12:10:00.000Z';
    const first = events.insert(cameraId, 'motion', 'inactive', stamp, stamp, 'tns1:RuleEngine/CellMotionDetector/Motion', 'dup-hash');
    const second = events.insert(cameraId, 'motion', 'inactive', stamp, stamp, 'tns1:RuleEngine/CellMotionDetector/Motion', 'dup-hash');
    assert.equal(first.inserted, true);
    assert.equal(second.inserted, false);
  });

  test('retention оставляет не более 1000 событий на камеру', () => {
    events.handleRawEvent(cameraId, motionRaw('false', '2026-11-21T12:59:59.000Z'));
    for (let i = 0; i < 1005; i += 1) {
      const stored = events.handleRawEvent(cameraId, motionRaw(i % 2 === 0 ? 'true' : 'false', `2026-11-21T13:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`));
      assert.equal(stored.inserted, true);
    }
    const rows = handle.sqlite.prepare(`SELECT count(*) AS n FROM camera_events WHERE camera_id = ?`).all(cameraId) as { n: number }[];
    assert.ok((rows[0]?.n ?? 0) <= 1000, `ожидалось <= 1000, получено ${rows[0]?.n}`);
  });

  test('retention принимает конфигурацию', () => {
    const limitedCameraId = randomUUID();
    handle.db.insert(cameras).values({
      id: limitedCameraId,
      name: 'limited-cam',
      host: '192.0.2.11',
      onvifPort: 80,
      enabled: 1,
      username: 'u',
      passwordEnc: 'enc',
      profileToken: 'p1',
      state: 'online',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const limited = new EventService(handle.db, 2);
    for (let i = 0; i < 3; i += 1) {
      const result = limited.insert(limitedCameraId, 'motion', 'active', `2026-11-21T14:00:0${i}Z`, `2026-11-21T14:00:0${i}Z`, 'topic', `hash-${i}`);
      assert.equal(result.inserted, true);
    }
    assert.equal(limited.list(limitedCameraId, 10).length, 2);
  });

  test('list возвращает события в порядке убывания ID', () => {
    const items = events.list(cameraId, 5);
    assert.equal(items.length, 5);
    for (let i = 1; i < items.length; i += 1) {
      assert.ok(BigInt(items[i - 1]!.id) > BigInt(items[i]!.id));
    }
  });
});

describe('SseHub', () => {
  test('broadcast фильтрует по camera_id и пишет SSE-формат', () => {
    const hub = new SseHub();
    const written: string[] = [];
    const fakeRes = {
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
      end: () => undefined,
    } as never;
    hub.add(fakeRes, 'cam-a');
    hub.broadcast({
      id: '42',
      camera_id: 'cam-b',
      type: 'motion',
      state: 'active',
      occurred_at: '2026-11-21T12:00:00.000Z',
      received_at: '2026-11-21T12:00:01Z',
      source: 'onvif',
      topic: 'tns1:RuleEngine/CellMotionDetector/Motion',
    });
    assert.equal(written.length, 0);
    hub.broadcast({
      id: '43',
      camera_id: 'cam-a',
      type: 'motion',
      state: 'inactive',
      occurred_at: '2026-11-21T12:00:10Z',
      received_at: '2026-11-21T12:00:11Z',
      source: 'onvif',
      topic: 'tns1:RuleEngine/CellMotionDetector/Motion',
    });
    assert.equal(written.length, 1);
    assert.match(written[0] ?? '', /^id: 43\nevent: camera-event\ndata: \{.*"state":"inactive"/s);
    hub.closeAll();
    assert.equal(hub.clientCount(), 0);
  });
});
