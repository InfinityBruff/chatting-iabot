const maxTimerMs = 2147483647;

// The transport must authenticate workers and supply signals only for their
// authorized models. Signals invalidate a head read; they never supply rows.
export function startEventModelPolling({
 ids,
 poll,
 visible = () => true,
 schedule = setTimeout,
 cancel = clearTimeout,
 interval = 20000,
 fallbackInterval = 120000,
 now = Date.now,
}) {
 const models = new Map(ids.map(id => [id, {
  ready: false,
  pending: false,
  running: false,
  startedAt: null,
  finishedAt: null,
  retryAt: 0,
  timer: null,
 }]));
 const fallbackDelay = Math.max(interval, fallbackInterval);
 let started = false;
 let stopped = false;

 function queue(id, model) {
  if (!started || stopped || model.running) return;
  cancel(model.timer);
  // The first visible read establishes the same authorized baseline as polling.
  const ordinaryAt = model.finishedAt === null
   ? now()
   : model.finishedAt + (model.ready ? fallbackDelay : interval);
  const signalAt = model.pending && model.startedAt !== null
   ? model.startedAt + interval
   : ordinaryAt;
  const dueAt = Math.max(model.retryAt, Math.min(ordinaryAt, signalAt));
  const delay = visible() ? Math.max(0, dueAt - now()) : interval;
  model.timer = schedule(() => tick(id, model), Math.min(delay, maxTimerMs));
 }

 async function tick(id, model) {
  if (stopped || model.running) return;
  if (!visible() || now() < model.retryAt) {
   queue(id, model);
   return;
  }
  model.running = true;
  model.pending = false;
  model.startedAt = now();
  try {
   const result = await poll(id);
   const retryAfter = result?.retryAfter;
   if (Number.isFinite(retryAfter) && retryAfter > 0) {
    model.retryAt = now() + retryAfter * 1000;
    model.pending = true;
   }
  } catch (error) {
   const retryAfter = error?.retryAfter;
   if (Number.isFinite(retryAfter) && retryAfter > 0) {
    model.retryAt = now() + retryAfter * 1000;
   }
   // The read owns user-visible errors. Reconcile again on the ordinary cadence
   // if it could not finish, even while the event channel reports it is ready.
   model.ready = false;
  } finally {
   model.running = false;
   model.finishedAt = now();
   queue(id, model);
  }
 }

 function requestRead(id, model) {
  model.pending = true;
  queue(id, model);
 }

 queueMicrotask(() => {
  if (stopped) return;
  started = true;
  for (const [id, model] of models) {
   if (visible()) void tick(id, model);
   else queue(id, model);
  }
 });

 return {
  setEventReady(id, ready) {
   const model = models.get(id);
   if (stopped || !model || model.ready === (ready === true)) return;
   model.ready = ready === true;
   requestRead(id, model);
  },
  signal(id) {
   const model = models.get(id);
   if (stopped || !model?.ready) return;
   requestRead(id, model);
  },
  refresh() {
   if (stopped) return;
   for (const [id, model] of models) requestRead(id, model);
  },
  stop() {
   stopped = true;
   for (const model of models.values()) cancel(model.timer);
  },
 };
}
