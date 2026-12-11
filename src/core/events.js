import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(100);

export function emit(event, payload) {
  bus.emit('event', { event, payload, ts: new Date().toISOString() });
  bus.emit(event, payload);
}
