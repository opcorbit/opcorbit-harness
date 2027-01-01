import {
  MessageChannel,
  markAsUntransferable,
  receiveMessageOnPort,
  type MessagePort,
} from 'node:worker_threads';
import type { ControlRevocationSignal } from './control-worker';

export interface ControlSender {
  readonly port: MessagePort;
  readonly closed: Int32Array<SharedArrayBuffer>;
}

// A bare port cannot tell whether its peer has begun closing. Bind the flag
// to this pair so a replacement on retry always carries its own close state.
export function createControlChannel() {
  const channel = createTransferableControlChannel();
  guardSenderClose(channel.sender);
  return channel;
}

// The worker installs its sender hook *after* transfer, since transfer
// creates a new JS port instance and closes the original one.
export function createTransferableControlChannel(onReceiverClose?: () => void) {
  const { port1: port, port2: receiver } = new MessageChannel();
  const closed = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const sender = { port, closed };
  // Transferring the receiver would strip its synchronous close hook.
  markAsUntransferable(receiver);
  const close = receiver.close.bind(receiver);
  let closing = false;
  Object.defineProperty(receiver, 'close', {
    value() {
      if (closing) return;
      closing = true;
      Atomics.store(closed, 0, 1);
      try {
        onReceiverClose?.();
        // A send that passed its final check before the store is already
        // queued. Deliver it before native close can discard the queue.
        let entry;
        while ((entry = receiveMessageOnPort(receiver))) {
          receiver.emit('message', entry.message);
        }
      } finally {
        close();
      }
    },
  });
  return { sender, receiver };
}

export function guardSenderClose({ port, closed }: ControlSender): void {
  markAsUntransferable(port);
  port.once('close', () => Atomics.store(closed, 0, 1));
  const close = port.close.bind(port);
  Object.defineProperty(port, 'close', {
    value() {
      Atomics.store(closed, 0, 1);
      close();
    },
  });
}

export function postControlSignal({ port, closed }: ControlSender, signal: ControlRevocationSignal): void {
  if (Atomics.load(closed, 0)) throw new Error('Control plane port closed');
  const posted: unknown = port.postMessage(signal);
  // A closing port may return either true or undefined. Check after enqueue
  // too, without waiting for the controller's potentially stalled event loop.
  if ((posted !== true && posted !== undefined) || Atomics.load(closed, 0)) {
    throw new Error('Control plane broadcast failed');
  }
}
