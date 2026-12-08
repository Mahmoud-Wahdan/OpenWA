import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionErrorStore } from './session-error-store.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { Session, SessionStatus } from './entities/session.entity';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import {
  ACCOUNT_REJECTED_REASON,
  EVENT_BRIDGE_DEAD_REASON,
  isKnownTerminalEngineFailure,
} from '../../engine/terminal-engine-failure';

const ID = '55555555-5555-4555-8555-555555555555';
const BRIDGE_DEAD = `${EVENT_BRIDGE_DEAD_REASON} (failed at wait_helpers: string: ready timeout).`;

/**
 * whatsapp-web.js can leave a page CONNECTED with its event bridge never attached. The link and the saved
 * credentials are fine and only that browser is broken, so the adapter reports it as a disconnect: the
 * service-level reconnect relaunches the browser with the saved session under its existing backoff and attempt
 * limit, instead of the session landing FAILED until an operator restarts it by hand.
 */
describe('an event bridge that never attached', () => {
  const build = (config: Record<string, unknown> = {}) => {
    const stored = {
      id: ID,
      name: 'bridge-dead',
      phone: '628111',
      config,
      status: SessionStatus.DISCONNECTED,
      desiredState: null,
    } as unknown as Session;
    const repository = {
      findOne: jest.fn(() => Promise.resolve({ ...stored })),
      exists: jest.fn().mockResolvedValue(true),
      update: jest.fn((_where: unknown, patch: Partial<Session>) => {
        Object.assign(stored, patch);
        return Promise.resolve({ affected: 1 });
      }),
    };
    const callbacks: EngineEventCallbacks[] = [];
    const engines: Array<{ destroy: jest.Mock; forceDestroy: jest.Mock }> = [];
    const factory = {
      create: jest.fn(() => {
        const engine = {
          initialize: jest.fn((cb: EngineEventCallbacks) => {
            callbacks.push(cb);
            return Promise.resolve();
          }),
          getStatus: () => EngineStatus.AUTHENTICATING,
          destroy: jest.fn().mockResolvedValue(undefined),
          disconnect: jest.fn().mockResolvedValue(undefined),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
        };
        engines.push(engine);
        return engine;
      }),
      purgeSessionData: jest.fn(),
    };
    const errors = new SessionErrorStore();
    const state = { attachTo: <T>(value: T): T => value, clear: jest.fn(), set: jest.fn(), get: jest.fn() };
    const lifecycle = new SessionEngineLifecycle(
      repository as never,
      {} as never,
      factory as never,
      new EngineRegistry(),
      { clear: jest.fn() } as never,
      {} as never,
      errors,
      state as never,
      { clear: jest.fn() } as never,
      { emitSessionStatus: jest.fn(), emitSessionDisconnected: jest.fn() } as never,
      { dispatch: jest.fn().mockResolvedValue(undefined) } as never,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
    );
    const lastError = (): string => errors.attachTo({ ...stored }).lastError ?? '';
    return { stored, lifecycle, factory, callbacks, engines, errors, lastError };
  };

  afterEach(() => jest.useRealTimers());

  it('is not a failure only an operator can fix, unlike an account rejection', () => {
    expect(isKnownTerminalEngineFailure(BRIDGE_DEAD)).toBe(false);
    expect(isKnownTerminalEngineFailure(ACCOUNT_REJECTED_REASON)).toBe(true);
  });

  it('relaunches the browser through the service-level reconnect, keeping the saved session', async () => {
    jest.useFakeTimers();
    const { stored, lifecycle, factory, callbacks, engines, errors } = build();

    await lifecycle.start(ID, { explicit: true });
    callbacks[0].onDisconnected!(BRIDGE_DEAD);
    await jest.advanceTimersByTimeAsync(0);

    // Down, not failed, with the diagnosis held for the report an exhausted episode makes.
    expect(stored.status).toBe(SessionStatus.DISCONNECTED);
    expect(errors.get(ID)).toBe(BRIDGE_DEAD);
    expect(factory.purgeSessionData).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_000);

    // The broken browser was torn down and a fresh one launched on the same session.
    expect(factory.create).toHaveBeenCalledTimes(2);
    expect(engines[0].destroy.mock.calls.length + engines[0].forceDestroy.mock.calls.length).toBeGreaterThan(0);
    expect(factory.purgeSessionData).not.toHaveBeenCalled();
  });

  it('ends in FAILED with the bridge diagnosis once the reconnect budget is spent', async () => {
    const { stored, lifecycle, callbacks, lastError } = build({ maxReconnectAttempts: 0 });

    await lifecycle.start(ID, { explicit: true });
    callbacks[0].onDisconnected!(BRIDGE_DEAD);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(stored.status).toBe(SessionStatus.FAILED);
    expect(lastError()).toContain(BRIDGE_DEAD);
  });

  it('relaunches nothing once an operator stops the session', async () => {
    jest.useFakeTimers();
    const { lifecycle, factory, callbacks } = build();

    await lifecycle.start(ID, { explicit: true });
    callbacks[0].onDisconnected!(BRIDGE_DEAD);
    await jest.advanceTimersByTimeAsync(0);
    await lifecycle.stop(ID);
    await jest.advanceTimersByTimeAsync(10 * 60_000);

    expect(factory.create).toHaveBeenCalledTimes(1);
  });
});
