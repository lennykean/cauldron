// Turns of the browser's event loop.
//
// Between two callbacks, Node lets all promises go on that can. Only the browser can do that, and it does whenever a
// listener returns and nothing else is on the stack. One message with many listeners makes many such moments, and
// costs far less than many messages: half a microsecond for each step.

import { Channel, listenTo } from './natives.ts';

const LISTENERS = 64;

const { port1, port2 } = new Channel();
let step: () => void;
/** The rest of the listeners of this message have nothing to do. */
let isOver = false;
/** No turns until somebody wants them again. */
let isResting = false;
/** Is a message on its way? */
let isPosted = false;

function post(): void {
  if (isPosted) return;
  isPosted = true;
  port1.postMessage(0);
}

/** Calls `act` again and again, with everything that promises have to do in between. */
export function begin(act: () => void): void {
  step = act;
  listenTo(port2, 'message', () => {
    isPosted = false;
    isOver = isResting;
    if (isResting) return;
    post();
    next();
  });
  for (let index = 1; index < LISTENERS; index++) listenTo(port2, 'message', () => next());
  port2.start();
  post();
}

function next(): void {
  if (!isOver) step();
}

/** Nothing more happens in this turn. Meanwhile, the browser can say what it has to say. */
export function endTurn(): void {
  isOver = true;
}

/** No more turns until `goOn` is called. */
export function rest(): void {
  isOver = true;
  isResting = true;
}

export function goOn(): void {
  isResting = false;
  post();
}
